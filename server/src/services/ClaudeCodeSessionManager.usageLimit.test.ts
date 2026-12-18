/**
 * A turn the CLI refuses because the account hit a usage limit: its prompt is
 * held (not lost, not re-sent into the same wall) and sent again once the
 * workspace's Claude account has room — `retryUsageLimited`, which the account
 * pool calls after switching to an account with headroom or when the limit
 * resets. The refusal's shape is the CLI's own (seen on file from 2.1.30x).
 */
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import { USAGE_LIMIT_CONTINUATION } from './claudeSessions/transcriptRecords.js';
import { ClaudeCodeSessionManager, USAGE_AUTO_RETRY_MIN_MS, type ClaudeChild, type ClaudeStreamEvent, type ClaudeUsageLimitedNotice } from './ClaudeCodeSessionManager.js';

class FakeChild extends EventEmitter implements ClaudeChild {
  pid = 4242;
  writes: string[] = [];
  stdoutEmitter = new EventEmitter();
  stdin = { write: (chunk: string) => { this.writes.push(chunk); return true; } };
  get stdout() { return { on: (e: 'data', cb: (c: Buffer | string) => void) => this.stdoutEmitter.on(e, cb) }; }
  get stderr() { return { on: () => undefined }; }
  kill(): boolean { return true; }
  emitEvent(evt: object) { this.stdoutEmitter.emit('data', Buffer.from(JSON.stringify(evt) + '\n', 'utf8')); }
}

function makeManager() {
  const child = new FakeChild();
  let nextMessageId = 0;
  const mgr = new ClaudeCodeSessionManager({
    spawnFn: vi.fn(() => child as ClaudeChild),
    defaultCwd: '/work',
    newSessionId: () => '11111111-2222-3333-4444-000000000001',
    newMessageId: () => `msg-${nextMessageId++}`,
  });
  const events: ClaudeStreamEvent[] = [];
  const notices: ClaudeUsageLimitedNotice[] = [];
  mgr.on('event', (_id: string, e: ClaudeStreamEvent) => events.push(e));
  mgr.on('usage-limited', (_id: string, n: ClaudeUsageLimitedNotice) => notices.push(n));
  return { mgr, child, events, notices };
}

const userTurns = (child: FakeChild) => child.writes.map((w) => JSON.parse(w)).filter((m) => m.type === 'user').map((m) => m.message.content);

/** The CLI takes the message up (its echo), and refuses the turn for the session limit. */
function refuseLatest(child: FakeChild, uuid: string) {
  child.emitEvent({ type: 'user', isReplay: true, uuid, message: { role: 'user', content: [{ type: 'text', text: 'Build a todo app' }] } });
  child.emitEvent({
    type: 'assistant',
    error: 'rate_limit',
    api_error: 'usage_limit_reached',
    api_error_params: { rate_limit_info: { status: 'rejected', resetsAt: 1792057800, rateLimitType: 'five_hour' } },
    message: { id: 'syn', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: "You've hit your session limit · resets 9:50am (UTC)" }] },
  });
  child.emitEvent({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your session limit · resets 9:50am (UTC)" });
}

/** A turn the CLI starts with no message of ours (a background task's notification), refused for the session limit. */
function refuseCliTurn(child: FakeChild, options: { echo?: boolean } = {}) {
  if (options.echo !== false) {
    child.emitEvent({ type: 'user', isReplay: true, uuid: 'cli-1', message: { role: 'user', content: '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>' } });
  }
  child.emitEvent({
    type: 'assistant',
    error: 'rate_limit',
    api_error: 'usage_limit_reached',
    api_error_params: { rate_limit_info: { status: 'rejected', resetsAt: 1792057800, rateLimitType: 'five_hour' } },
    message: { id: 'syn', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: "You've hit your session limit · resets 9:50am (UTC)" }] },
  });
  child.emitEvent({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your session limit · resets 9:50am (UTC)" });
}

describe('ClaudeCodeSessionManager — turns refused for a usage limit', () => {
  it('holds the refused prompt and says so — on the stream and to the account pool', () => {
    const { mgr, child, events, notices } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });
    mgr.write(id, 'Build a todo app');
    refuseLatest(child, 'msg-0');

    const held = events.find((e) => e.type === 'runhq:usage_held');
    expect(held).toMatchObject({ held: 1, limit: { rateLimitType: 'five_hour', label: 'Session', resetsAt: '2026-10-15T09:50:00.000Z' } });
    // After the result, so a viewer's error from the result is superseded by the hold.
    expect(events.findIndex((e) => e.type === 'runhq:usage_held')).toBeGreaterThan(events.findIndex((e) => e.type === 'result'));
    expect(notices).toEqual([{ agentId: 'agent-1', model: null, hit: { rateLimitType: 'five_hour', label: 'Session', resetsAt: '2026-10-15T09:50:00.000Z' } }]);
    expect(mgr.usageLimitedCount()).toBe(1);
    // Nothing was sent again into the limit.
    expect(userTurns(child)).toEqual([[{ type: 'text', text: 'Build a todo app' }]]);
  });

  it('sends it again when the account has room, once — not again and again while still refused', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });
    mgr.write(id, 'Build a todo app');
    refuseLatest(child, 'msg-0');

    const t0 = Date.now();
    expect(mgr.retryUsageLimited(t0)).toBe(1);
    expect(userTurns(child)).toHaveLength(2);
    expect(userTurns(child)[1]).toEqual([{ type: 'text', text: 'Build a todo app' }]);
    expect(mgr.usageLimitedCount()).toBe(0);

    // Refused again: held again, and the next "room" within the window waits.
    refuseLatest(child, 'msg-1');
    expect(mgr.usageLimitedCount()).toBe(1);
    expect(mgr.retryUsageLimited(Date.now() + 1_000)).toBe(0);
    expect(mgr.retryUsageLimited(Date.now() + USAGE_AUTO_RETRY_MIN_MS + 1)).toBe(1);
    expect(userTurns(child)).toHaveLength(3);
  });

  it('says which model was refused, and room for another model does not send it', () => {
    const { mgr, child, notices } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });
    child.emitEvent({ type: 'system', subtype: 'init', session_id: '11111111-2222-3333-4444-000000000001', model: 'claude-fable-5-2' });
    mgr.write(id, 'Build a todo app');
    refuseLatest(child, 'msg-0');
    expect(notices[0].model).toBe('claude-fable-5-2');

    expect(mgr.retryUsageLimited(Date.now(), 'claude-opus-5-5')).toBe(0);
    expect(mgr.usageLimitedCount()).toBe(1);
    expect(mgr.retryUsageLimited(Date.now(), 'claude-fable-5-2')).toBe(1);
    expect(userTurns(child)).toHaveLength(2);
  });

  it('"Retry now" sends it at once', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });
    mgr.write(id, [{ type: 'text', text: 'Fix the login page' }]);
    refuseLatest(child, 'msg-0');
    expect(mgr.retryHeld(id)).toBe(true);
    expect(userTurns(child)[1]).toEqual([{ type: 'text', text: 'Fix the login page' }]);
    expect(mgr.retryHeld(id)).toBe(false); // nothing left to send
  });

  it('a new message supersedes what was held', () => {
    const { mgr, child, events } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });
    mgr.write(id, 'Build a todo app');
    refuseLatest(child, 'msg-0');
    mgr.write(id, 'continue');
    expect(events.some((e) => e.type === 'runhq:usage_released')).toBe(true);
    expect(mgr.usageLimitedCount()).toBe(0);
    expect(mgr.retryUsageLimited()).toBe(0);
    expect(userTurns(child).map((c) => c[0].text)).toEqual(['Build a todo app', 'continue']);
  });

  it('a turn that fails for another reason holds nothing', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });
    mgr.write(id, 'Build a todo app');
    child.emitEvent({ type: 'user', isReplay: true, uuid: 'msg-0', message: { role: 'user', content: [{ type: 'text', text: 'Build a todo app' }] } });
    child.emitEvent({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Something else broke' });
    expect(mgr.usageLimitedCount()).toBe(0);
  });

  // As seen on 10-26 (ticket-e0000003): a background task finished, the CLI
  // started a turn with its notification by itself, and that turn was refused.
  // No message of ours started it, so nothing was held and the job sat idle
  // after the limit reset.
  it('a turn the CLI started by itself is carried on when the account has room', () => {
    const { mgr, child, events } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });
    refuseCliTurn(child);
    expect(events.find((e) => e.type === 'runhq:usage_held')).toMatchObject({ held: 1 });
    expect(userTurns(child)).toEqual([]);
    expect(mgr.retryUsageLimited()).toBe(1);
    expect(userTurns(child)).toEqual([[{ type: 'text', text: USAGE_LIMIT_CONTINUATION }]]);
    expect(mgr.retryHeld(id)).toBe(false);
  });

  // As seen on 10-26 (ticket-e0000009): refused partway through its work,
  // after a tool ran. Sending the turn's prompt again would restart the task.
  it('a turn refused partway through is carried on, not started over', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });
    mgr.write(id, 'Build a todo app');
    child.emitEvent({ type: 'user', isReplay: true, uuid: 'msg-0', message: { role: 'user', content: [{ type: 'text', text: 'Build a todo app' }] } });
    child.emitEvent({ type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }] } });
    child.emitEvent({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] } });
    refuseCliTurn(child, { echo: false });
    expect(mgr.retryUsageLimited()).toBe(1);
    expect(userTurns(child).slice(1)).toEqual([[{ type: 'text', text: USAGE_LIMIT_CONTINUATION }]]);
  });

  it('a resumed conversation that ended refused holds its prompt rather than sending it', () => {
    const { mgr, child, events, notices } = makeManager();
    mgr.createSession('agent-1', {
      callSource: 'chat',
      cwd: '/proj',
      resumeSessionId: '11111111-2222-3333-4444-000000000009',
      seedEvents: [],
      heldForUsageLimit: [[{ type: 'text', text: 'Build a todo app' }]],
    });
    expect(userTurns(child)).toEqual([]);
    expect(events.find((e) => e.type === 'runhq:usage_held')).toMatchObject({ held: 1 });
    expect(notices).toEqual([{ agentId: 'agent-1', model: null, hit: null }]);
    expect(mgr.retryUsageLimited()).toBe(1);
    expect(userTurns(child)).toEqual([[{ type: 'text', text: 'Build a todo app' }]]);
  });
});

describe('ClaudeCodeSessionManager — the account\'s usage as its coders see it', () => {
  it('passes on each rate_limit_event\'s windows (captured from Claude Code 2.1.308)', () => {
    const { mgr, child } = makeManager();
    const reports: unknown[] = [];
    mgr.on('usage-reported', (_id: string, windows: unknown) => reports.push(windows));
    mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });
    child.emitEvent({
      type: 'rate_limit_event',
      rate_limit_info: {
        status: 'allowed_warning', resetsAt: 1793055600, rateLimitType: 'seven_day', utilization: 0.98,
        unifiedWindows: { five_hour: { utilization: 0.03, resetsAt: 1792906800 }, seven_day: { utilization: 0.98, resetsAt: 1793055600 } },
      },
      uuid: '0e000013-0000-4000-8000-000000000000',
      session_id: '0e000024-0000-4000-8000-000000000000',
    });
    expect(reports).toEqual([[
      { kind: 'session', label: 'Session', percent: 3, resetsAt: '2026-10-25T05:40:00.000Z' },
      { kind: 'weekly', label: 'Weekly', percent: 98, resetsAt: '2026-10-26T23:00:00.000Z' },
    ]]);
  });
});

/** The CLI's refusal when Anthropic rejected its refresh token and it blanked the sign-in (2.1.308, from a job's transcript). */
function refuseSignIn(child: FakeChild, uuid: string, text = 'Build a todo app') {
  child.emitEvent({ type: 'user', isReplay: true, uuid, message: { role: 'user', content: [{ type: 'text', text }] } });
  child.emitEvent({
    type: 'assistant',
    error: 'authentication_failed',
    message: { id: 'syn', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'Failed to authenticate: OAuth session expired and could not be refreshed' }] },
  });
  child.emitEvent({ type: 'result', subtype: 'success', is_error: true, result: 'Failed to authenticate: OAuth session expired and could not be refreshed' });
}

describe('ClaudeCodeSessionManager — turns refused for want of a sign-in', () => {
  it('tells the account pool', () => {
    const { mgr, child } = makeManager();
    const refused: string[] = [];
    mgr.on('sign-in-refused', (instanceId: string) => refused.push(instanceId));
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });
    mgr.write(id, 'Build a todo app');
    refuseSignIn(child, 'msg-0');
    expect(refused).toEqual([id]);
  });

  it('once the pool has moved the sign-in, opens the gate and sends the refused prompt again — paced', () => {
    const { mgr, child, events } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });
    mgr.write(id, 'Build a todo app');
    refuseSignIn(child, 'msg-0');

    const t0 = Date.now();
    expect(mgr.retrySignInRefused(t0)).toBe(1);
    expect(events.at(-2)).toMatchObject({ type: 'runhq:auth_ok' });
    expect(userTurns(child)).toEqual([[{ type: 'text', text: 'Build a todo app' }], [{ type: 'text', text: 'Build a todo app' }]]);
    expect(mgr.retrySignInRefused(t0 + 1)).toBe(0); // nothing left

    // The new account refuses too: not asked again in a loop.
    refuseSignIn(child, 'msg-1');
    expect(mgr.retrySignInRefused(t0 + 1_000)).toBe(0);
    expect(mgr.retrySignInRefused(t0 + USAGE_AUTO_RETRY_MIN_MS + 1)).toBe(1);
    expect(userTurns(child)).toHaveLength(3);
  });

  it('a turn refused for something else is not sent again', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });
    mgr.write(id, 'Build a todo app');
    child.emitEvent({ type: 'user', isReplay: true, uuid: 'msg-0', message: { role: 'user', content: [{ type: 'text', text: 'Build a todo app' }] } });
    child.emitEvent({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Something else broke' });
    expect(mgr.retrySignInRefused()).toBe(0);
    expect(userTurns(child)).toHaveLength(1);
  });
});
