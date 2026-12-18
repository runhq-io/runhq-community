import { describe, it, expect } from 'vitest';
import {
  claudeAnswersFromResult,
  claudeQuestionCard,
  claudeQuestionHeading,
  claudeQuestionSummary,
  claudeQuestionsFromTool,
} from './questions';
import type { ClaudeToolCall } from './reducer';

/** The tool_use input claude 2.1.267 emitted for a two-question call. */
const TWO_QUESTIONS = {
  questions: [
    {
      question: 'Which programming languages do you like?',
      header: 'Languages',
      multiSelect: true,
      options: [
        { label: 'TypeScript', description: 'Typed JavaScript' },
        { label: 'Python', description: 'Scripting and backend' },
        { label: 'Go', description: 'Compiled services' },
      ],
    },
    {
      question: 'What is your preferred deployment target?',
      header: 'Deploy',
      multiSelect: false,
      options: [
        { label: 'Kubernetes', description: 'A cluster' },
        { label: 'PaaS', description: 'Fly.io, Heroku' },
      ],
    },
  ],
};

function questionTool(result?: { content: string; isError: boolean }): ClaudeToolCall {
  return { id: 'toolu_1', name: 'AskUserQuestion', input: TWO_QUESTIONS, result };
}

describe('claudeQuestionsFromTool', () => {
  it('reads questions, headers, options and multiSelect', () => {
    const questions = claudeQuestionsFromTool(questionTool())!;
    expect(questions).toHaveLength(2);
    expect(questions[0]).toMatchObject({ header: 'Languages', multiSelect: true });
    expect(questions[0].options.map((o) => o.label)).toEqual(['TypeScript', 'Python', 'Go']);
    expect(questions[1].multiSelect).toBe(false);
  });

  it('is null for any other tool', () => {
    expect(claudeQuestionsFromTool({ id: 't', name: 'Bash', input: { command: 'ls' } })).toBeNull();
  });

  it('is null while the input is still streaming in', () => {
    expect(claudeQuestionsFromTool({ id: 't', name: 'AskUserQuestion', input: {} })).toBeNull();
    expect(claudeQuestionsFromTool({ id: 't', name: 'AskUserQuestion', input: undefined })).toBeNull();
  });
});

describe('claudeAnswersFromResult', () => {
  const questions = claudeQuestionsFromTool(questionTool())!;

  it('reads the CLI wording for answered questions', () => {
    const parsed = claudeAnswersFromResult(
      'Your questions have been answered: "Which programming languages do you like?"="TypeScript,Python", "What is your preferred deployment target?"="Kubernetes". You can now continue with these answers in mind.',
      questions,
    )!;
    expect(parsed.answers).toEqual({
      'Which programming languages do you like?': ['TypeScript', 'Python'],
      'What is your preferred deployment target?': ['Kubernetes'],
    });
    expect(parsed.response).toBeNull();
  });

  it('reads the looser "The user answered" wording too', () => {
    const parsed = claudeAnswersFromResult(
      'The user answered: "What is your preferred deployment target?"="PaaS". Read the answers carefully — they may request clarification.',
      questions,
    )!;
    expect(parsed.answers).toEqual({ 'What is your preferred deployment target?': ['PaaS'] });
  });

  it('reads free text the person typed instead of picking', () => {
    const parsed = claudeAnswersFromResult('The user responded: Actually, just pick whatever you think is best.', questions)!;
    expect(parsed.response).toBe('Actually, just pick whatever you think is best.');
    expect(parsed.answers).toEqual({});
  });

  it('does not count a question the person skipped as answered', () => {
    const parsed = claudeAnswersFromResult(
      'The user answered: "Which programming languages do you like?"=(no option selected), "What is your preferred deployment target?"="PaaS".',
      questions,
    )!;
    expect(parsed.answers).toEqual({ 'What is your preferred deployment target?': ['PaaS'] });
  });

  it('splits a multi-select answer against the question own options, not on every comma', () => {
    const withComma = [
      {
        question: 'Pick one',
        header: null,
        multiSelect: true,
        options: [{ label: 'Yes, please', description: null }, { label: 'No', description: null }],
      },
    ];
    const parsed = claudeAnswersFromResult('Your questions have been answered: "Pick one"="Yes, please".', withComma)!;
    expect(parsed.answers).toEqual({ 'Pick one': ['Yes, please'] });
  });

  it('is null when nothing was answered', () => {
    expect(claudeAnswersFromResult('The user did not answer the questions.', questions)).toBeNull();
    expect(claudeAnswersFromResult('', questions)).toBeNull();
  });
});

describe('claudeQuestionCard', () => {
  it('is open only while a live process is blocked on it', () => {
    expect(claudeQuestionCard(questionTool(), true)!.status).toBe('open');
    // The same call replayed out of an old transcript: nothing to answer.
    expect(claudeQuestionCard(questionTool(), false)!.status).toBe('unanswered');
  });

  it('a result settles it even if this surface still thinks it is open', () => {
    const tool = questionTool({ content: 'Your questions have been answered: "What is your preferred deployment target?"="PaaS".', isError: false });
    const card = claudeQuestionCard(tool, true)!;
    expect(card.status).toBe('answered');
    expect(card.answers).toEqual({ 'What is your preferred deployment target?': ['PaaS'] });
  });

  it('an interrupted question reads as not answered, not as an error', () => {
    const tool = questionTool({
      content: "The user doesn't want to proceed with this tool use. The tool use was rejected.",
      isError: true,
    });
    const card = claudeQuestionCard(tool, false)!;
    expect(card.status).toBe('unanswered');
    expect(card.note).toBe('not answered');
  });

  it('says when the person saw it and skipped', () => {
    const card = claudeQuestionCard(questionTool({ content: 'The user did not answer the questions.', isError: false }), false)!;
    expect(card.status).toBe('unanswered');
    expect(card.note).toBe('skipped');
  });

  it('is null for any other tool', () => {
    expect(claudeQuestionCard({ id: 't', name: 'Read', input: { file_path: '/x' } }, false)).toBeNull();
  });
});

describe('summary line', () => {
  it('names the answers by their headers', () => {
    const tool = questionTool({
      content: 'Your questions have been answered: "Which programming languages do you like?"="TypeScript,Go", "What is your preferred deployment target?"="PaaS".',
      isError: false,
    });
    const card = claudeQuestionCard(tool, false)!;
    expect(claudeQuestionSummary(card)).toBe('Languages: TypeScript, Go · Deploy: PaaS');
    expect(claudeQuestionHeading(card)).toBe('Asked 2 questions');
  });

  it('quotes free text', () => {
    const card = claudeQuestionCard(questionTool({ content: 'The user responded: you choose', isError: false }), false)!;
    expect(claudeQuestionSummary(card)).toBe('you replied “you choose”');
  });

  it('has nothing to say about an unanswered question', () => {
    expect(claudeQuestionSummary(claudeQuestionCard(questionTool(), true)!)).toBeNull();
  });
});
