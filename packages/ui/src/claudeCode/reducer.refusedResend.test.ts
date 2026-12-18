/**
 * A message the CLI refused to run — no working sign-in, or the account at a
 * usage limit — reached no model, and the server sends it again once it can
 * run (the sign-in panel's restart, the account pool's switch, the limit
 * resetting). The conversation must show it once: the copy that runs takes
 * the refused one's place. Seen on file (claude 2.1.3xx, a job's chat): the
 * prompt, "Failed to authenticate: this login reached its time limit…", then
 * after "Use RunHQ pool instead" the same prompt again under a new uuid — and
 * the chat drew the person's message twice.
 */
import { describe, it, expect } from 'vitest';
import { reduceClaudeEvents, type ClaudeStreamEvent } from './reducer';

const TEXT = "aren't we stripping the cookie though at worker level?";
const prompt = (uuid: string, text = TEXT): ClaudeStreamEvent => ({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'text', text }] } });
const queued = (uuid: string, text = TEXT): ClaudeStreamEvent => ({ type: 'runhq:queued', uuid, message: { content: [{ type: 'text', text }] } });
const answer = (id: string): ClaudeStreamEvent => ({ type: 'assistant', message: { id, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Yes.' }] } });
const authText = 'Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again';
const signInRefusal: ClaudeStreamEvent = {
  type: 'assistant',
  error: 'authentication_failed',
  isApiErrorMessage: true,
  message: { id: 'syn', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: authText }] },
};
const signInResult: ClaudeStreamEvent = { type: 'result', subtype: 'success', is_error: true, api_error_status: null, result: authText };
const limitRefusal: ClaudeStreamEvent = {
  type: 'assistant',
  error: 'rate_limit',
  api_error: 'usage_limit_reached',
  message: { id: 'syn', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: "You've hit your session limit · resets 9:50am (UTC)" }] },
};
const limitResult: ClaudeStreamEvent = { type: 'result', subtype: 'success', is_error: true, result: "You've hit your session limit · resets 9:50am (UTC)" };

const userTurns = (events: ClaudeStreamEvent[]) => reduceClaudeEvents(events).turns.filter((t) => t.role === 'user');

describe('claude reducer — a refused message sent again', () => {
  it('shows a message refused for want of a sign-in once after the restart sends it again', () => {
    // The restarted process replays the transcript, then the server re-sends the refused prompt.
    const turns = userTurns([prompt('u1'), signInRefusal, { type: 'runhq:history', trimmed: false }, { type: 'runhq:auth_ok' }, queued('u2'), prompt('u2')]);
    expect(turns.map((t) => t.id)).toEqual(['user-u2']);
  });

  it('shows it once live too: refused, the gate, then the pool switch re-sends it on the same process', () => {
    const turns = userTurns([prompt('u1'), signInRefusal, signInResult, { type: 'runhq:auth_ok' }, queued('u2'), prompt('u2'), answer('m1')]);
    expect(turns.map((t) => t.id)).toEqual(['user-u2']);
  });

  it('shows it once when the conversation is read back from the transcript later', () => {
    const turns = userTurns([prompt('u1'), signInRefusal, prompt('u2'), answer('m1'), { type: 'runhq:history', trimmed: false }]);
    expect(turns.map((t) => t.id)).toEqual(['user-u2']);
  });

  it('shows it once however many times it was refused before it ran', () => {
    const turns = userTurns([prompt('u1'), signInRefusal, prompt('u2'), signInRefusal, prompt('u3'), answer('m1')]);
    expect(turns.map((t) => t.id)).toEqual(['user-u3']);
  });

  it('shows a message held for a usage limit once when it goes out again', () => {
    const turns = userTurns([prompt('u1'), limitRefusal, limitResult, queued('u2'), prompt('u2')]);
    expect(turns.map((t) => t.id)).toEqual(['user-u2']);
  });

  it('keeps the refused message when the person sends something else instead', () => {
    const turns = userTurns([prompt('u1'), signInRefusal, signInResult, { type: 'runhq:auth_ok' }, queued('u2', 'something else'), prompt('u2', 'something else')]);
    expect(turns.map((t) => t.id)).toEqual(['user-u1', 'user-u2']);
  });

  it('keeps both when the person sends the same words twice and both ran', () => {
    const turns = userTurns([prompt('u1'), answer('m1'), queued('u2'), prompt('u2')]);
    expect(turns.map((t) => t.id)).toEqual(['user-u1', 'user-u2']);
  });

  it('keeps the earlier message when a limit stopped the turn partway (what goes out is a continuation)', () => {
    const turns = userTurns([prompt('u1'), answer('m1'), limitRefusal, limitResult, queued('u2'), prompt('u2')]);
    expect(turns.map((t) => t.id)).toEqual(['user-u1', 'user-u2']);
  });
});
