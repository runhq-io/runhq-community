import { describe, it, expect } from 'vitest';
import {
  buildAnswerResponse,
  buildRefusalResponse,
  isQuestionAsk,
  noApprovalSurfaceMessage,
  parseToolAsk,
  sanitizeQuestionAnswers,
  type ClaudeToolAsk,
  questionTexts,
} from './questionAsk.js';

/** A `can_use_tool` request for the question tool, exactly as claude 2.1.267 sends it. */
const QUESTION_REQUEST = {
  type: 'control_request',
  request_id: '0e00001c-0000-4000-8000-000000000000',
  request: {
    subtype: 'can_use_tool',
    tool_name: 'AskUserQuestion',
    display_name: 'AskUserQuestion',
    input: {
      questions: [
        {
          question: 'What is your favourite colour?',
          header: 'Colour',
          options: [
            { label: 'Blue', description: 'Cool and calm' },
            { label: 'Red', description: 'Bold and warm' },
          ],
          multiSelect: false,
        },
      ],
    },
    tool_use_id: 'toolu_example01',
    requires_user_interaction: true,
  },
};

/** The same wire, for a tool this surface cannot approve — note: no requires_user_interaction. */
const BASH_REQUEST = {
  type: 'control_request',
  request_id: '0e000022-0000-4000-8000-000000000000',
  request: {
    subtype: 'can_use_tool',
    tool_name: 'Bash',
    input: { command: 'curl -sS https://example.com' },
    permission_suggestions: [{ type: 'addRules', rules: [], behavior: 'allow', destination: 'localSettings' }],
    tool_use_id: 'toolu_example02',
  },
};

describe('parseToolAsk', () => {
  it('reads the CLI can_use_tool wire', () => {
    const ask = parseToolAsk(QUESTION_REQUEST);
    expect(ask).toMatchObject({
      requestId: '0e00001c-0000-4000-8000-000000000000',
      toolName: 'AskUserQuestion',
      toolUseId: 'toolu_example01',
      requiresUserInteraction: true,
    });
    expect(isQuestionAsk(ask!)).toBe(true);
  });

  it('reads an ordinary permission ask, which is not a question', () => {
    const ask = parseToolAsk(BASH_REQUEST);
    expect(ask).toMatchObject({ toolName: 'Bash', requiresUserInteraction: false });
    expect(isQuestionAsk(ask!)).toBe(false);
  });

  it('is null for anything that is not a can_use_tool request', () => {
    expect(parseToolAsk({ type: 'assistant', message: {} })).toBeNull();
    expect(parseToolAsk({ type: 'control_request', request_id: 'x', request: { subtype: 'initialize' } })).toBeNull();
    // A request with no tool_use_id could never be tied to a rendered block.
    expect(parseToolAsk({ type: 'control_request', request_id: 'x', request: { subtype: 'can_use_tool', tool_name: 'Bash' } })).toBeNull();
  });

  it('does not treat the question tool as answerable without questions', () => {
    const ask = parseToolAsk({
      ...QUESTION_REQUEST,
      request: { ...QUESTION_REQUEST.request, input: {} },
    });
    expect(isQuestionAsk(ask!)).toBe(false);
  });
});

describe('buildAnswerResponse', () => {
  const ask = parseToolAsk(QUESTION_REQUEST) as ClaudeToolAsk;

  it('merges the answers into the tool input the CLI will run with', () => {
    const message = buildAnswerResponse(ask, { answers: { 'What is your favourite colour?': 'Blue' } });
    expect(message).toEqual({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: ask.requestId,
        response: {
          behavior: 'allow',
          updatedInput: {
            questions: ask.input.questions,
            answers: { 'What is your favourite colour?': 'Blue' },
          },
        },
      },
    });
  });

  it('carries free text as `response`, which the CLI reports verbatim', () => {
    const message = buildAnswerResponse(ask, { response: '  just pick one  ' }) as any;
    expect(message.response.response.updatedInput.response).toBe('just pick one');
    expect(message.response.response.updatedInput.answers).toEqual({});
  });

  it('omits `response` when nothing was typed, rather than sending an empty string', () => {
    const message = buildAnswerResponse(ask, { answers: {}, response: '   ' }) as any;
    expect('response' in message.response.response.updatedInput).toBe(false);
  });
});

describe('buildRefusalResponse', () => {
  it('denies with a message the model reads as the tool error', () => {
    const ask = parseToolAsk(BASH_REQUEST) as ClaudeToolAsk;
    const message = buildRefusalResponse(ask, noApprovalSurfaceMessage(ask.toolName)) as any;
    expect(message.response.request_id).toBe(ask.requestId);
    expect(message.response.response.behavior).toBe('deny');
    expect(message.response.response.message).toContain('Bash');
  });
});

describe('sanitizeQuestionAnswers', () => {
  it('keeps a label and a list of labels', () => {
    expect(sanitizeQuestionAnswers({ a: 'One', b: ['One', 'Two'] })).toEqual({ a: 'One', b: ['One', 'Two'] });
  });

  it('drops anything that is not a label or a list of them', () => {
    expect(sanitizeQuestionAnswers({ a: 1, b: null, c: { nested: true }, d: [1, 2] })).toEqual({});
  });

  it('is an empty answer for a non-object, never a throw', () => {
    expect(sanitizeQuestionAnswers(null)).toEqual({});
    expect(sanitizeQuestionAnswers('Blue')).toEqual({});
    expect(sanitizeQuestionAnswers(['Blue'])).toEqual({});
  });

  it('bounds how much a client can post', () => {
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`q${i}`, 'a']));
    expect(Object.keys(sanitizeQuestionAnswers(many))).toHaveLength(8);
    expect(sanitizeQuestionAnswers({ q: 'x'.repeat(5000) })).toEqual({});
  });
});

describe('questionTexts', () => {
  it('reads the questions a held ask is blocked on', () => {
    const ask = parseToolAsk({
      type: 'control_request',
      request_id: 'req-1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        input: { questions: [{ question: 'Which colour scheme?', header: 'Colour', options: [], multiSelect: false }, { question: 'Dark mode too?', header: 'Mode', options: [], multiSelect: false }] },
        tool_use_id: 'toolu_q1',
        requires_user_interaction: true,
      },
    })!;
    expect(questionTexts(ask)).toEqual(['Which colour scheme?', 'Dark mode too?']);
  });

  it('has nothing to say for an ask that is not a question', () => {
    const ask = parseToolAsk({
      type: 'control_request',
      request_id: 'req-1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf /' }, tool_use_id: 'toolu_b1' },
    })!;
    expect(questionTexts(ask)).toEqual([]);
  });
});
