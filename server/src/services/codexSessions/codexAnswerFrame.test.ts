import { describe, expect, it, vi } from 'vitest';
import { answerCodexAsk } from './codexAnswerFrame.js';

function manager() {
  return { answerAsk: vi.fn(() => true), answerApproval: vi.fn(() => true) };
}

describe('answerCodexAsk — the `claude:answer` frame for a Codex session', () => {
  it('a decision answers the approval it names', () => {
    const m = manager();
    expect(answerCodexAsk(m, 'codex-1', { toolUseId: 'exec-1', decision: 'acceptForSession' })).toBe(true);
    expect(m.answerApproval).toHaveBeenCalledWith('codex-1', 'exec-1', 'acceptForSession');
    expect(m.answerAsk).not.toHaveBeenCalled();
  });

  it('a decision that names no ask, or is not one, answers nothing', () => {
    const m = manager();
    expect(answerCodexAsk(m, 'codex-1', { decision: 'accept' })).toBe(false);
    expect(answerCodexAsk(m, 'codex-1', { toolUseId: 'exec-1', decision: 'approve' })).toBe(false);
    expect(answerCodexAsk(m, 'codex-1', { toolUseId: 'exec-1', decision: { acceptWithExecpolicyAmendment: {} } })).toBe(false);
    // Never falls through to "answer it as a question".
    expect(m.answerApproval).not.toHaveBeenCalled();
    expect(m.answerAsk).not.toHaveBeenCalled();
  });

  it('answers and typed text answer a question, cleaned as Claude\'s are', () => {
    const m = manager();
    answerCodexAsk(m, 'codex-1', { toolUseId: 'call_9', answers: { 'Which stack?': 'Go', bad: 7 }, response: 'and tests' });
    expect(m.answerAsk).toHaveBeenCalledWith('codex-1', 'call_9', { answers: { 'Which stack?': 'Go' }, response: 'and tests' });
    answerCodexAsk(m, 'codex-1', { answers: 'nonsense', response: 3 });
    expect(m.answerAsk).toHaveBeenLastCalledWith('codex-1', null, { answers: {}, response: undefined });
  });

  it('dismiss wins over anything else in the frame', () => {
    const m = manager();
    answerCodexAsk(m, 'codex-1', { toolUseId: 'exec-1', dismiss: true, decision: 'accept' });
    expect(m.answerAsk).toHaveBeenCalledWith('codex-1', 'exec-1', 'dismiss');
    expect(m.answerApproval).not.toHaveBeenCalled();
  });

  it('reports what the session says: nothing open is false', () => {
    const m = manager();
    m.answerAsk.mockReturnValue(false);
    expect(answerCodexAsk(m, 'codex-1', { toolUseId: 'gone', answers: {} })).toBe(false);
  });
});
