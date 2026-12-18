import { describe, it, expect } from 'vitest';
import { reduceClaudeEvent, reduceClaudeEvents, waitingBackgroundTasks } from './reducer';

/** As the server announces a held Bash call (the approval half from claude 2.1.337's can_use_tool). */
const ASK = {
  type: 'runhq:ask',
  toolUseId: 'toolu_bash',
  toolName: 'Bash',
  approval: {
    toolName: 'Bash',
    input: { command: 'echo hi > b.txt' },
    inputTruncated: false,
    description: 'Write hi into b.txt',
    title: null,
    reason: null,
    reasonType: null,
    blockedPath: '/w/b.txt',
    alwaysAllow: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'echo hi *' }], behavior: 'allow', destination: 'localSettings' }],
    oneTap: true,
    defaultToNo: false,
    agentId: null,
  },
};

describe('approvals', () => {
  it('an approval is an open ask (the composer gate) that carries its card', () => {
    const state = reduceClaudeEvents([ASK]);
    expect(state.openAsks).toEqual(['toolu_bash']);
    expect(state.thinking).toBe(true);
    expect(state.approvals.toolu_bash).toMatchObject({
      toolName: 'Bash',
      input: { command: 'echo hi > b.txt' },
      blockedPath: '/w/b.txt',
      oneTap: true,
      defaultToNo: false,
      alwaysAllow: ASK.approval.alwaysAllow,
    });
  });

  it('a question stays a question: no card', () => {
    const state = reduceClaudeEvents([{ type: 'runhq:ask', toolUseId: 'q1', toolName: 'AskUserQuestion' }]);
    expect(state.openAsks).toEqual(['q1']);
    expect(state.approvals).toEqual({});
  });

  it.each([
    ['another viewer answered it', { type: 'runhq:ask_resolved', toolUseId: 'toolu_bash', decision: 'allow' }],
    ['the call ran', { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_bash', content: 'ok' }] } }],
    ['the turn ended', { type: 'result', subtype: 'error_during_execution', is_error: true }],
    ['the process exited', { type: 'runhq:exited', code: 0 }],
  ])('the card goes when %s', (_why, event) => {
    const state = reduceClaudeEvent(reduceClaudeEvents([ASK]), event);
    expect(state.openAsks).toEqual([]);
    expect(state.approvals).toEqual({});
  });

  it('a re-announcement (a reconnect) adds nothing twice', () => {
    const once = reduceClaudeEvents([ASK]);
    expect(reduceClaudeEvent(once, ASK)).toBe(once);
  });

  it('missing flags read as the cautious choice', () => {
    const state = reduceClaudeEvents([{ type: 'runhq:ask', toolUseId: 't', toolName: 'Bash', approval: { input: { command: 'ls' } } }]);
    expect(state.approvals.t).toMatchObject({ toolName: 'Bash', oneTap: false, defaultToNo: true, alwaysAllow: null });
  });
});

describe('a background subagent’s approval', () => {
  // As the server announces claude 2.1.347's ask from a background Agent.
  // Regression: the subagent waited on it for over an hour while
  // the main thread finished turn after turn — and the card had gone with the
  // first of those turns.
  const RUNNING = { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'a5', task_type: 'local_agent', description: 'F5: pricing page' }] };
  const SUB_ASK = { ...ASK, toolUseId: 'toolu_sub', agentId: 'a5', approval: { ...ASK.approval, agentId: 'a5' } };
  const RESULT = { type: 'result', subtype: 'success', is_error: false };

  it('stays on screen after the main thread’s turn ends', () => {
    const state = reduceClaudeEvents([RUNNING, SUB_ASK, RESULT]);
    expect(state.openAsks).toEqual(['toolu_sub']);
    expect(state.approvals.toolu_sub).toMatchObject({ agentId: 'a5' });
    // The main thread is idle: nothing reads as working.
    expect(state.thinking).toBe(false);
  });

  it('marks its subagent as waiting on the person', () => {
    expect([...waitingBackgroundTasks(reduceClaudeEvents([RUNNING, SUB_ASK, RESULT]))]).toEqual(['a5']);
    expect(waitingBackgroundTasks(reduceClaudeEvents([RUNNING, ASK])).size).toBe(0);
  });

  it('asked while the main thread is idle, it does not set the main thread working', () => {
    expect(reduceClaudeEvents([RUNNING, RESULT, SUB_ASK]).thinking).toBe(false);
  });

  it.each([
    ['it was answered', { type: 'runhq:ask_resolved', toolUseId: 'toolu_sub', decision: 'allow' }],
    ['the subagent stopped', { type: 'system', subtype: 'background_tasks_changed', tasks: [] }],
    ['the process exited', { type: 'runhq:exited', code: 0 }],
  ])('goes when %s', (_why, event) => {
    const state = reduceClaudeEvent(reduceClaudeEvents([RUNNING, SUB_ASK, RESULT]), event);
    expect(state.openAsks).toEqual([]);
    expect(state.approvals).toEqual({});
    expect(waitingBackgroundTasks(state).size).toBe(0);
  });

  it('a foreground subagent’s ask still ends with the turn', () => {
    const state = reduceClaudeEvents([SUB_ASK, RESULT]);
    expect(state.openAsks).toEqual([]);
  });
});

describe('the conversation’s past', () => {
  it('a person’s message keeps the uuid it was filed under — what a rewind or fork names', () => {
    const state = reduceClaudeEvents([
      { type: 'user', uuid: 'u-1', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
      { type: 'runhq:queued', uuid: 'u-2', message: { role: 'user', content: 'next' } },
    ]);
    expect(state.turns.find((t) => t.role === 'user')?.uuid).toBe('u-1');
  });

  it('capabilities come with the session announcement', () => {
    const state = reduceClaudeEvents([{ type: 'runhq:session', claudeSessionId: 's', capabilities: { branches: true, rewindCode: false, sideQuestions: true } }]);
    expect(state.capabilities).toEqual({ branches: true, rewindCode: false, sideQuestions: true });
    expect(reduceClaudeEvents([{ type: 'runhq:session', claudeSessionId: 's' }]).capabilities).toBeNull();
  });
});
