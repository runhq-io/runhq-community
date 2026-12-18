/**
 * A turn refused because the Claude account hit a usage limit is the chat's
 * usage card — which limit, when it resets, whether the server holds the
 * message to send again — never a red banner nobody can act on. The refusal
 * is the CLI's own tagged message (seen on file: a job's kickoff refused at
 * the session limit).
 */
import { describe, it, expect } from 'vitest';
import { reduceClaudeEvents } from './reducer';

const refusal = {
  type: 'assistant',
  error: 'rate_limit',
  api_error: 'usage_limit_reached',
  api_error_params: { rate_limit_info: { status: 'rejected', resetsAt: 1792057800, rateLimitType: 'five_hour' } },
  message: { id: 'syn', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: "You've hit your session limit · resets 9:50am (UTC)" }] },
};
const result = { type: 'result', subtype: 'success', is_error: true, result: "You've hit your session limit · resets 9:50am (UTC)" };
const prompt = (uuid: string, text: string) => ({ type: 'user', isReplay: true, uuid, message: { role: 'user', content: [{ type: 'text', text }] } });
const SESSION = { rateLimitType: 'five_hour', label: 'Session', resetsAt: '2026-10-15T09:50:00.000Z' };

describe('claude reducer — refused for a usage limit', () => {
  it('is the usage card, with the limit and the held message — no banner', () => {
    const s = reduceClaudeEvents([prompt('u1', 'Build a todo app'), refusal, result, { type: 'runhq:usage_held', held: 1, limit: SESSION }]);
    expect(s.usageLimit).toEqual({ hit: SESSION, held: 1 });
    expect(s.error).toBeNull();
    expect(s.thinking).toBe(false);
    expect(s.authRequired).toBe(false);
  });

  it('is the card on a replay too, from the refusal alone', () => {
    const s = reduceClaudeEvents([prompt('u1', 'Build a todo app'), refusal]);
    expect(s.usageLimit).toEqual({ hit: SESSION, held: 0 });
    expect(s.error).toBeNull();
  });

  it('goes away when the message goes out again, or a new one does', () => {
    const held = [prompt('u1', 'Build a todo app'), refusal, result, { type: 'runhq:usage_held', held: 1, limit: SESSION }];
    expect(reduceClaudeEvents([...held, { type: 'runhq:queued', uuid: 'u2', message: { content: [{ type: 'text', text: 'Build a todo app' }] } }]).usageLimit).toBeNull();
    expect(reduceClaudeEvents([...held, { type: 'runhq:usage_released' }]).usageLimit).toBeNull();
    expect(reduceClaudeEvents([...held, prompt('u3', 'continue')]).usageLimit).toBeNull();
  });

  it('leaves every other failure a banner', () => {
    const s = reduceClaudeEvents([prompt('u1', 'x'), { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Something else broke' }]);
    expect(s.usageLimit).toBeNull();
    expect(s.error).toBe('Something else broke');
  });
});

describe('claude reducer — a Codex turn held for the RunHQ pool\'s capacity', () => {
  const CAPACITY = 'RunHQ pool’s ChatGPT accounts are at capacity.';
  const queued = (uuid: string, text: string) => ({ type: 'runhq:queued', uuid, message: { content: [{ type: 'text', text }] } });
  const held = [
    queued('u1', 'Build a todo app'),
    { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'You’ve hit your usage limit. Try again at 2:51 PM.' },
    { type: 'runhq:usage_held', held: 1, message: CAPACITY },
  ];

  it('is the card with the server\'s sentence — no banner', () => {
    const s = reduceClaudeEvents(held);
    expect(s.usageLimit).toEqual({ hit: null, held: 1, message: CAPACITY });
    expect(s.error).toBeNull();
    expect(s.thinking).toBe(false);
  });

  it('keeps the card while another message waits behind the held one', () => {
    const s = reduceClaudeEvents([...held, queued('u2', 'and dark mode')]);
    expect(s.usageLimit?.message).toBe(CAPACITY);
    expect(s.queued.map((t) => t.uuid)).toEqual(['u2']);
    expect(s.thinking).toBe(false);
  });

  it('goes away when the server sends the held turn', () => {
    expect(reduceClaudeEvents([...held, { type: 'runhq:usage_released' }]).usageLimit).toBeNull();
  });
});
