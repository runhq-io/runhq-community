/**
 * CodexChatSessionManager — Codex behind the Formatted view.
 *
 * The contract under test is the one the Claude backend already keeps with
 * the client: the same synthetic events, the same replay, the same
 * "send / interrupt / close" surface — so the one Formatted view renders
 * either coder. Underneath, a session is one `codex app-server` process that
 * runs every turn of its thread; here that process is a scripted fake speaking
 * the real wire format (appServer/fakeAppServer.ts), with notifications shaped
 * like codex 0.174.0's.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodexChatSessionManager, CODEX_INTERRUPT_MARKER, type CodexChatSessionManagerConfig } from './CodexChatSessionManager.js';
import { FakeAppServer, FakeRpcFailure, fakeAppServerSpawn } from './appServer/fakeAppServer.js';
import { coderLaunchSafety } from '../agentSafety/coderLaunchSafety.js';

const THREAD = '0e000004-0000-7000-8000-000000000000';
/** The RunHQ pool's 429 `usage_limit_reached`, as codex 0.174.0 reports it (captured from a custom provider). */
const AT_CAPACITY = { message: 'You’ve hit your usage limit. Try again at 2:51 PM.', codexErrorInfo: 'usageLimitExceeded', additionalDetails: null };
const UNAUTHORIZED = {
  message: 'unexpected status 401 Unauthorized: Missing bearer or basic authentication in header, url: https://api.openai.com/v1/responses',
  codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } },
  additionalDetails: null,
};

/** One turn, as the fake narrates it. */
interface FakeTurn {
  id: string;
  threadId: string;
  /** What the person said. */
  text: string;
  /** The `turn/start` request. */
  params: any;
  fake: FakeAppServer;
  notify(method: string, params: Record<string, unknown>): void;
  say(text: string): void;
  end(status?: 'completed' | 'interrupted' | 'failed', error?: unknown): void;
}

/** What codex does with a turn once it has taken the message up. Default: reply PONG and complete. */
type TurnScript = (turn: FakeTurn) => void;

/**
 * A scripted codex. Every process it spawns answers the thread requests, and
 * runs each `turn/start` the way the real one does: the turn is acknowledged,
 * then narrated — started, the message taken up, whatever the script does.
 */
function fakeCodex() {
  let script: TurnScript = (turn) => { turn.say('PONG'); turn.end(); };
  let threads = 0;
  let turns = 0;
  const running = new Map<string, FakeTurn>();
  const configure = (fake: FakeAppServer): void => {
    fake.respond('thread/start', () => ({ thread: { id: threads++ === 0 ? THREAD : `0e000004-0000-7000-8000-00000000000${threads}`, path: null } }));
    fake.respond('thread/resume', (params) => ({ thread: { id: params.threadId, path: null } }));
    fake.respond('thread/unsubscribe', () => ({ status: 'unsubscribed' }));
    fake.respond('thread/inject_items', () => ({}));
    fake.respond('turn/start', (params) => {
      const id = `turn-${++turns}`;
      const text = (params.input as Array<{ type: string; text?: string }>).filter((i) => i.type === 'text').map((i) => i.text).join('\n');
      const notify = (method: string, more: Record<string, unknown>): void => fake.notify(method, { threadId: params.threadId, turnId: id, ...more });
      const turn: FakeTurn = {
        id, threadId: params.threadId, text, params, fake, notify,
        say: (reply) => notify('item/completed', { item: { type: 'agentMessage', id: `msg_${id}_${reply}`, text: reply } }),
        end: (status = 'completed', error = null) => {
          running.delete(id);
          fake.notify('turn/completed', { threadId: params.threadId, turn: { id, status, error } });
        },
      };
      running.set(id, turn);
      // After the acknowledgement, as on the wire.
      setTimeout(() => {
        fake.notify('turn/started', { threadId: params.threadId, turn: { id, status: 'inProgress' } });
        notify('item/completed', { item: { type: 'userMessage', id: `user_${id}`, clientId: params.clientUserMessageId, content: [{ type: 'text', text }] } });
        script(turn);
      }, 0);
      return { turn: { id, status: 'inProgress' } };
    });
    fake.respond('turn/interrupt', (params) => {
      const turn = running.get(params.turnId);
      if (!turn) throw new FakeRpcFailure(-32600, 'no active turn to interrupt');
      setTimeout(() => turn.end('interrupted'), 0);
      return {};
    });
  };
  const spawned = fakeAppServerSpawn(configure);
  return {
    ...spawned,
    configure,
    setScript: (s: TurnScript) => { script = s; },
    /** The turn in flight (the newest, when a test let several run). */
    turn: () => [...running.values()].pop()!,
    /** Every `turn/start` across every process, in order. */
    turnStarts: () => spawned.servers.flatMap((s) => s.callsTo('turn/start')),
    said: () => spawned.servers.flatMap((s) => s.callsTo('turn/start')).map((p) => p.input.find((i: any) => i.type === 'text')?.text),
  };
}

/** A turn that waits for the test to end it. */
const HANG: TurnScript = () => undefined;

const CATALOG = {
  models: [
    { value: 'default', resolvedModel: 'gpt-6-astra', displayName: 'Default', description: 'GPT-6-Astra · Most capable', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'medium' as const },
    { value: 'gpt-6-astra', resolvedModel: 'gpt-6-astra', displayName: 'GPT-6-Astra', description: 'Most capable', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'medium' as const },
    { value: 'gpt-5.6-sol', resolvedModel: 'gpt-5.6-sol', displayName: 'GPT-5.6-Sol', description: 'Balanced', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'low' as const },
    { value: 'gpt-5.5', resolvedModel: 'gpt-5.5', displayName: 'GPT-5.5', description: 'Everyday', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' as const },
  ],
};

function harness(opts: { loggedIn?: boolean | (() => boolean); rolloutRoots?: () => string[]; catalog?: typeof CATALOG | null; config?: Partial<CodexChatSessionManagerConfig> } = {}) {
  const codex = fakeCodex();
  const loggedIn = opts.loggedIn;
  const manager = new CodexChatSessionManager({
    spawn: codex.spawn,
    loggedIn: typeof loggedIn === 'function' ? loggedIn : () => loggedIn ?? true,
    rolloutRoots: opts.rolloutRoots ?? (() => []),
    catalog: () => (opts.catalog === null ? { models: [] } : (opts.catalog ?? CATALOG)),
    newMessageId: (() => { let n = 0; return () => `msg-${++n}`; })(),
    tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'codex-chat-test-')),
    idleShutdownMs: 0,
    ...opts.config,
  });
  const events: Array<{ instanceId: string; event: Record<string, any> }> = [];
  manager.on('event', (instanceId: string, event: Record<string, any>) => events.push({ instanceId, event }));
  const exits: string[] = [];
  manager.on('exit', (instanceId: string) => exits.push(instanceId));
  const types = () => events.map((e) => e.event.type);
  const count = (type: string) => types().filter((t) => t === type).length;
  return {
    manager, codex, events, exits, types, count,
    /** Resolves once `n` turns have ended on screen. */
    turnsEnded: (n: number) => vi.waitFor(() => expect(count('result')).toBeGreaterThanOrEqual(n)),
    /** Resolves once codex has taken `n` messages up. */
    turnsTaken: (n: number) => vi.waitFor(() => expect(events.filter((e) => e.event.type === 'user' && e.event.codexTurnId).length).toBeGreaterThanOrEqual(n)),
    /** Lets everything already in motion land. */
    settled: () => new Promise<void>((r) => setTimeout(r, 15)),
    last: () => events[events.length - 1].event,
  };
}

function rolloutRoot(lines: unknown[], thread = THREAD): { root: string; file: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-rollouts-'));
  const dir = path.join(root, '2026', '09', '22');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-09-22T12-20-37-${thread}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return { root, file };
}
const filed = (role: 'user' | 'assistant', text: string, id?: string) =>
  ({ type: 'response_item', payload: { type: 'message', role, ...(id ? { id } : {}), content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });

describe('CodexChatSessionManager', () => {
  let h: ReturnType<typeof harness>;
  beforeEach(() => { h = harness(); });

  it('announces itself as a Codex process session with no thread yet, and the settings frame the view expects', () => {
    const id = h.manager.createSession('agent_1', { cwd: '/w', terminalId: 'term-1' });
    expect(id).toBe('codex-1');
    const replay = h.manager.getReplay(id)!;
    expect(replay).toMatchObject({ coder: 'codex', kind: 'process', claudeSessionId: '', cwd: '/w', resumed: false, terminalId: 'term-1', authRequired: false, exited: false });
    expect(replay.events.map((e) => e.type)).toEqual(['runhq:session', 'runhq:settings']);
    expect(replay.events[0]).toMatchObject({ coder: 'codex', kind: 'process', terminalId: 'term-1' });
    // Not resumed: no history marker — there is no history.
    expect(replay.events.some((e) => e.type === 'runhq:history')).toBe(false);
    // Nothing runs until there is something to say.
    expect(h.codex.servers).toHaveLength(0);
  });

  it("starts `codex app-server` with the session's config overrides (a project's coder gateway)", async () => {
    const overrides = ['-c', 'model_provider="runhq_gateway"', '-c', 'model="qwen3"'];
    const id = h.manager.createSession('agent_1', { cwd: '/w', configOverrides: overrides, env: { RUNHQ_CODEX_GATEWAY_KEY: 'k' } });
    expect(h.manager.write(id, 'ping')).toBe(true);
    await h.turnsEnded(1);
    expect(h.codex.last().spawnedWith).toMatchObject({ command: 'codex', args: ['app-server', ...overrides], cwd: '/w' });
    expect(h.codex.last().spawnedWith.env).toMatchObject({ RUNHQ_CODEX_GATEWAY_KEY: 'k' });
  });

  it('runs a sent message as a turn of a thread in `codex app-server`, drawn as the user turn first, then in the stream-json vocabulary', async () => {
    const onThread = vi.fn();
    const id = h.manager.createSession('agent_1', { cwd: '/w', env: { RUNHQ_JOB_ID: 'job_1' }, onThread });
    expect(h.manager.write(id, 'ping')).toBe(true);
    await h.turnsEnded(1);

    expect(h.codex.servers).toHaveLength(1);
    const server = h.codex.last();
    expect(server.spawnedWith).toMatchObject({ command: 'codex', args: ['app-server'], cwd: '/w' });
    // The job's env reaches codex, so the `runhq` CLI resolves the job from the chat coder.
    expect(server.spawnedWith.env).toMatchObject({ RUNHQ_JOB_ID: 'job_1' });
    expect(server.calls.map((c) => c.method)).toEqual(['initialize', 'initialized', 'thread/start', 'turn/start']);
    expect(server.callsTo('thread/start')[0]).toEqual({ cwd: '/w', sandbox: 'danger-full-access', approvalPolicy: 'never', model: 'gpt-6-astra' });
    expect(server.callsTo('turn/start')[0]).toEqual({
      threadId: THREAD,
      clientUserMessageId: 'msg-1',
      input: [{ type: 'text', text: 'ping', text_elements: [] }],
      approvalPolicy: 'never',
      model: 'gpt-6-astra',
      effort: 'medium',
    });

    // The send is drawn at once (the view's own user turn), then codex's thread is announced, then the
    // message as codex took it up — under the id it was sent with — the reply, and the turn's end.
    expect(h.types()).toEqual(['runhq:session', 'runhq:settings', 'runhq:queued', 'runhq:session', 'user', 'assistant', 'result']);
    expect(h.events[2].event).toMatchObject({ uuid: 'msg-1', message: { role: 'user', content: [{ type: 'text', text: 'ping' }] } });
    expect(h.events[3].event).toMatchObject({ claudeSessionId: THREAD, coder: 'codex' });
    expect(h.events[4].event).toMatchObject({ uuid: 'msg-1', codexTurnId: 'turn-1', message: { role: 'user', content: [{ type: 'text', text: 'ping' }] } });
    expect(h.events[5].event).toMatchObject({ message: { content: [{ type: 'text', text: 'PONG' }] } });
    expect(h.events[6].event).toMatchObject({ subtype: 'success', is_error: false });
    expect(onThread).toHaveBeenCalledWith(THREAD);
    expect(h.manager.getSession(id)).toMatchObject({ threadId: THREAD, claudeSessionId: THREAD, coder: 'codex' });
    await vi.waitFor(() => expect(h.manager.activity(id)).toMatchObject({ inFlight: false, openQuestions: [] }));
  });

  it('runs every later turn on the same thread in the same process', async () => {
    const id = h.manager.createSession('agent_1', { cwd: '/w' });
    h.manager.write(id, 'first');
    await h.turnsEnded(1);
    h.manager.write(id, 'second');
    await h.turnsEnded(2);
    expect(h.codex.servers).toHaveLength(1);
    expect(h.codex.last().callsTo('thread/start')).toHaveLength(1);
    expect(h.codex.turnStarts().map((p) => [p.threadId, p.input[0].text])).toEqual([[THREAD, 'first'], [THREAD, 'second']]);
  });

  it('a session opened on an existing thread resumes it for its first turn', async () => {
    const id = h.manager.createSession('agent_1', { cwd: '/w', resumeThreadId: THREAD, sandbox: 'workspace-write' });
    h.manager.write(id, 'carry on');
    await h.turnsEnded(1);
    expect(h.codex.last().callsTo('thread/start')).toHaveLength(0);
    expect(h.codex.last().callsTo('thread/resume')[0]).toEqual({ threadId: THREAD, cwd: '/w', sandbox: 'workspace-write', approvalPolicy: 'never', model: 'gpt-6-astra', excludeTurns: true });
    expect(h.codex.turnStarts()[0].threadId).toBe(THREAD);
  });

  it('states the job owner\'s browser note as the thread\'s developer instructions', async () => {
    const id = h.manager.createSession('agent_1', { cwd: '/w', env: { RUNHQ_BROWSER_NOTE: 'Use the team browser.' } });
    h.manager.write(id, 'go');
    await h.turnsEnded(1);
    expect(h.codex.last().callsTo('thread/start')[0]).toMatchObject({ developerInstructions: 'Use the team browser.' });
  });

  it('queues a message sent mid-turn and runs it after — a thread runs one turn at a time', async () => {
    h.codex.setScript((turn) => { if (turn.text !== 'slow') { turn.say('PONG'); turn.end(); } });
    const id = h.manager.createSession('agent_1', { cwd: '/w' });
    h.manager.write(id, 'slow');
    h.manager.write(id, 'next');
    await h.turnsTaken(1);
    expect(h.manager.activity(id)?.inFlight).toBe(true);
    expect(h.codex.said()).toEqual(['slow']);
    h.codex.turn().end();
    await h.turnsEnded(2);
    expect(h.codex.said()).toEqual(['slow', 'next']);
    await vi.waitFor(() => expect(h.manager.activity(id)?.inFlight).toBe(false));
  });

  it('withdraws a message still waiting behind the turn in flight — it never runs — and announces it', async () => {
    h.codex.setScript((turn) => { if (turn.text !== 'slow') turn.end(); });
    const id = h.manager.createSession('agent_1', { cwd: '/w' });
    h.manager.write(id, 'slow');
    h.manager.write(id, 'take me back');
    h.manager.write(id, 'keep me');
    await h.turnsTaken(1);
    // msg-1 is in flight: already codex's, not the queue's.
    expect(h.manager.withdraw(id, 'msg-1')).toBe(false);
    expect(h.manager.withdraw(id, 'msg-2')).toBe(true);
    expect(h.manager.withdraw(id, 'msg-2')).toBe(false);
    expect(h.last()).toMatchObject({ type: 'runhq:withdrawn', uuid: 'msg-2' });
    h.manager.interrupt(id);
    await h.turnsEnded(2);
    expect(h.codex.said()).toEqual(['slow', 'keep me']);
  });

  it('interrupt asks codex to end the turn (`turn/interrupt`); it ends the way the view reads an interrupt, and the process stays', async () => {
    h.codex.setScript(HANG);
    const id = h.manager.createSession('agent_1', { cwd: '/w' });
    h.manager.write(id, 'go');
    await h.turnsTaken(1);
    expect(h.manager.interrupt(id)).toBe(true);
    await h.turnsEnded(1);
    expect(h.codex.last().callsTo('turn/interrupt')).toEqual([{ threadId: THREAD, turnId: 'turn-1' }]);
    expect(h.types().slice(-2)).toEqual(['user', 'result']);
    expect(h.events[h.events.length - 2].event).toMatchObject({ message: { content: [{ type: 'text', text: CODEX_INTERRUPT_MARKER }] } });
    expect(h.types()).not.toContain('runhq:error');
    await vi.waitFor(() => expect(h.manager.activity(id)?.inFlight).toBe(false));
    // Nothing in flight: nothing to interrupt.
    expect(h.manager.interrupt(id)).toBe(false);

    // The same process takes the next message on the same thread.
    h.codex.setScript((turn) => turn.end());
    h.manager.write(id, 'again');
    await h.turnsEnded(2);
    expect(h.codex.servers).toHaveLength(1);
    expect(h.codex.last().exited).toBe(false);
  });

  describe('a reply interrupted while codex was writing it', () => {
    // codex 0.174.0 on Esc mid-reply: the reply's deltas, then `turn/completed`
    // interrupted — no `item/completed` for the message, and none of it in the rollout.
    const MSG = 'msg_088eb10ce2d131bf016b16cd3c631487d0aa170f7a9e490595';
    const WRITTEN = 'A lighthouse stands at the meeting place\nof two worlds: the solid ground';
    const writeHalf: TurnScript = (turn) => {
      turn.notify('item/started', { item: { type: 'agentMessage', id: MSG, text: '', phase: 'final_answer' } });
      for (let i = 0; i < WRITTEN.length; i += 9) turn.notify('item/agentMessage/delta', { itemId: MSG, delta: WRITTEN.slice(i, i + 9) });
    };
    const reply = { type: 'assistant', uuid: MSG, message: { id: MSG, role: 'assistant', content: [{ type: 'text', text: WRITTEN }] } };
    const filed = { type: 'message', role: 'assistant', id: MSG, content: [{ type: 'output_text', text: WRITTEN }] };

    it('stays on screen, ends with the interrupt, and is filed into the thread before the next turn', async () => {
      h.codex.setScript(writeHalf);
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'write an essay');
      await vi.waitFor(() => expect(h.count('stream_event')).toBeGreaterThan(0));
      h.manager.write(id, 'shorter please');
      h.codex.setScript((turn) => turn.end());
      h.manager.interrupt(id);
      await h.turnsEnded(2);
      const firstEnd = h.events.findIndex((e) => e.event.type === 'result');
      expect(h.events.slice(firstEnd - 2, firstEnd + 1).map((e) => e.event)).toMatchObject([
        reply,
        { type: 'user', message: { role: 'user', content: [{ type: 'text', text: CODEX_INTERRUPT_MARKER }] } },
        { type: 'result', subtype: 'error_during_execution', is_error: true },
      ]);
      // Codex keeps none of it: it is filed into the thread, so the model and a reload both have it —
      // and before the next message, so it stays where it was said.
      const calls = h.codex.last().calls.map((c) => c.method);
      expect(h.codex.last().callsTo('thread/inject_items')).toEqual([{ threadId: THREAD, items: [filed] }]);
      expect(calls.indexOf('thread/inject_items')).toBeLessThan(calls.lastIndexOf('turn/start'));
      expect(h.codex.said()).toEqual(['write an essay', 'shorter please']);
    });

    it('a process that dies mid-reply leaves the reply too; it is filed once the thread is loaded again', async () => {
      h = harness({ config: { interruptGraceMs: 20 } });
      h.codex.setScript(writeHalf);
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'write an essay');
      await vi.waitFor(() => expect(h.count('stream_event')).toBeGreaterThan(0));
      // Acknowledged, never honoured: the process is stopped instead.
      h.codex.last().respond('turn/interrupt', () => ({}));
      h.manager.interrupt(id);
      await h.turnsEnded(1);
      expect(h.events.slice(-3).map((e) => e.event)).toMatchObject([
        reply,
        { type: 'user', message: { role: 'user', content: [{ type: 'text', text: CODEX_INTERRUPT_MARKER }] } },
        { type: 'result', subtype: 'error_during_execution', is_error: true },
      ]);
      await vi.waitFor(() => expect(h.manager.activity(id)?.inFlight).toBe(false));

      h.codex.setScript((turn) => turn.end());
      h.manager.write(id, 'again');
      await h.turnsEnded(2);
      expect(h.codex.servers).toHaveLength(2);
      expect(h.codex.last().calls.map((c) => c.method).filter((m) => m.startsWith('thread/') || m === 'turn/start')).toEqual(['thread/resume', 'thread/inject_items', 'turn/start']);
      expect(h.codex.last().callsTo('thread/inject_items')).toEqual([{ threadId: THREAD, items: [filed] }]);
    });
  });

  it('an interrupt sent before codex has the turn stops it before it gets there', async () => {
    const id = h.manager.createSession('agent_1', { cwd: '/w' });
    h.manager.write(id, 'go');
    // The process is still starting.
    expect(h.manager.interrupt(id)).toBe(true);
    await h.turnsEnded(1);
    expect(h.codex.turnStarts()).toHaveLength(0);
    expect(h.events[h.events.length - 2].event).toMatchObject({ message: { content: [{ type: 'text', text: CODEX_INTERRUPT_MARKER }] } });
  });

  it('stops the process of a turn codex will not end when interrupted — the turn ends either way', async () => {
    h = harness({ config: { interruptGraceMs: 20 } });
    h.codex.setScript(HANG);
    const id = h.manager.createSession('agent_1', { cwd: '/w' });
    h.manager.write(id, 'go');
    await h.turnsTaken(1);
    // Acknowledged, never honoured.
    h.codex.last().respond('turn/interrupt', () => ({}));
    h.manager.interrupt(id);
    await h.turnsEnded(1);
    expect(h.codex.last().stdinEnded).toBe(true);
    expect(h.events[h.events.length - 2].event).toMatchObject({ message: { content: [{ type: 'text', text: CODEX_INTERRUPT_MARKER }] } });
    expect(h.manager.getSession(id)).toMatchObject({ exited: false, threadId: THREAD });
  });

  it('a resume of a thread this machine no longer has starts the conversation over, once, and says so', async () => {
    const gone = 'deadbeef-0000-4000-8000-000000000000';
    const codex = fakeCodex();
    // codex 0.174.0's refusal, verbatim.
    h = harness({ config: { spawn: (c, a, o) => { const fake = codex.spawn(c, a, o) as FakeAppServer; fake.respond('thread/resume', () => { throw new FakeRpcFailure(-32600, `no rollout found for thread id ${gone}`); }); return fake; } } });
    const id2 = h.manager.createSession('agent_1', { cwd: '/w', resumeThreadId: gone });
    h.manager.write(id2, 'hello');
    await h.turnsEnded(1);
    expect(codex.last().calls.map((c) => c.method).slice(2)).toEqual(['thread/resume', 'thread/start', 'turn/start']);
    const sessions = h.events.filter((e) => e.event.type === 'runhq:session');
    expect(sessions[sessions.length - 1].event).toMatchObject({ claudeSessionId: THREAD, resumed: false });
    expect(h.manager.getSession(id2)).toMatchObject({ threadId: THREAD, resumed: false });
    expect(h.last()).toMatchObject({ type: 'result', is_error: false });
  });

  it('a resume codex refuses for a thread that IS on disk fails the turn and keeps the conversation', async () => {
    const { root } = rolloutRoot([{ type: 'session_meta', payload: { id: THREAD } }, filed('user', 'hi'), filed('assistant', 'hello')]);
    const codex = fakeCodex();
    h = harness({
      rolloutRoots: () => [root],
      config: { spawn: (c, a, o) => { const fake = codex.spawn(c, a, o) as FakeAppServer; fake.respond('thread/resume', () => { throw new FakeRpcFailure(-32603, 'failed to load rollout: permission denied'); }); return fake; } },
    });
    const id = h.manager.createSession('agent_1', { cwd: '/w', resumeThreadId: THREAD });
    h.manager.write(id, 'hello');
    await h.turnsEnded(1);
    expect(h.last()).toMatchObject({ type: 'result', is_error: true, result: expect.stringMatching(/permission denied/) });
    expect(codex.last().callsTo('thread/start')).toHaveLength(0);
    expect(h.manager.getSession(id)).toMatchObject({ threadId: THREAD, resumed: true });
  });

  it('a thread created on another model provider goes on in a fork on the configured one — resume cannot move it', async () => {
    // Measured, codex-cli 0.174.0: a resumed thread keeps the provider it was created on (the
    // workspace's own ChatGPT sign-in, `openai`) after config.toml moved to the RunHQ pool (`runhq`).
    const FORK = '01a0c90f-0000-7000-8000-0000000000f1';
    const codex = fakeCodex();
    h = harness({
      config: {
        spawn: (c, a, o) => {
          const fake = codex.spawn(c, a, o) as FakeAppServer;
          fake.respond('thread/resume', (params) => ({ thread: { id: params.threadId, path: '/r/old.jsonl' }, model: 'gpt-6.1-sol', modelProvider: 'openai', reasoningEffort: null }));
          fake.respond('config/read', () => ({ config: { model_provider: 'runhq' } }));
          fake.respond('thread/fork', () => ({ thread: { id: FORK, path: '/r/fork.jsonl' }, model: 'gpt-6.3-astra', modelProvider: 'runhq', reasoningEffort: null }));
          return fake;
        },
      },
    });
    const pinned: string[] = [];
    const id = h.manager.createSession('agent_1', { cwd: '/w', resumeThreadId: THREAD, model: 'gpt-6-astra', onThread: (t) => pinned.push(t) });
    h.manager.write(id, 'hello');
    await h.turnsEnded(1);
    expect(codex.last().callsTo('thread/fork')[0]).toMatchObject({ threadId: THREAD, modelProvider: 'runhq', excludeTurns: true, model: 'gpt-6-astra' });
    expect(codex.last().callsTo('thread/unsubscribe')).toContainEqual({ threadId: THREAD });
    expect(codex.turnStarts()[0]).toMatchObject({ threadId: FORK });
    expect(h.manager.getSession(id)).toMatchObject({ threadId: FORK });
    expect(pinned).toEqual([FORK]);
  });

  it('a thread already on the configured provider is resumed as it is', async () => {
    const codex = fakeCodex();
    h = harness({
      config: {
        spawn: (c, a, o) => {
          const fake = codex.spawn(c, a, o) as FakeAppServer;
          fake.respond('thread/resume', (params) => ({ thread: { id: params.threadId, path: null }, model: 'm', modelProvider: 'runhq', reasoningEffort: null }));
          fake.respond('config/read', () => ({ config: { model_provider: 'runhq' } }));
          return fake;
        },
      },
    });
    const id = h.manager.createSession('agent_1', { cwd: '/w', resumeThreadId: THREAD });
    h.manager.write(id, 'hello');
    await h.turnsEnded(1);
    expect(codex.last().callsTo('thread/fork')).toHaveLength(0);
    expect(codex.turnStarts()[0]).toMatchObject({ threadId: THREAD });
  });

  it('a turn codex fails is reported on the turn with its own message, so the view never waits on it', async () => {
    h.codex.setScript((turn) => turn.end('failed', { message: 'boom', codexErrorInfo: 'other', additionalDetails: null }));
    const id = h.manager.createSession('agent_1', { cwd: '/w' });
    h.manager.write(id, 'x');
    await h.turnsEnded(1);
    expect(h.last()).toMatchObject({ type: 'result', is_error: true, result: 'boom' });
    expect(h.manager.getReplay(id)?.authRequired).toBe(false);
  });

  it('a CLI too old for the protocol fails the turn saying what to do', async () => {
    const old = fakeAppServerSpawn(undefined, '0.140.0');
    h = harness({ config: { spawn: old.spawn } });
    const id = h.manager.createSession('agent_1', { cwd: '/w' });
    h.manager.write(id, 'x');
    await h.turnsEnded(1);
    expect(h.last()).toMatchObject({ type: 'result', is_error: true, result: expect.stringMatching(/Codex 0\.140\.0 is too old.*npm install -g @openai\/codex@latest/) });
    expect(h.manager.getSession(id)?.exited).toBe(false);
  });

  it('says sign-in is needed at creation when the CLI has no login, and when a turn is refused for it', async () => {
    h = harness({ loggedIn: false });
    const id = h.manager.createSession('agent_1', { cwd: '/w' });
    expect(h.manager.getReplay(id)?.authRequired).toBe(true);
    expect(h.types()).toContain('runhq:auth_required');

    h = harness();
    h.codex.setScript((turn) => turn.end('failed', UNAUTHORIZED));
    const id2 = h.manager.createSession('agent_1', { cwd: '/w' });
    h.manager.write(id2, 'x');
    await h.turnsEnded(1);
    expect(h.manager.getReplay(id2)?.authRequired).toBe(true);
  });

  describe('a session whose model calls go to the project’s coder gateway', () => {
    it('runs without the CLI signed in: a gateway takes no ChatGPT sign-in', async () => {
      h = harness({ loggedIn: false });
      const id = h.manager.createSession('agent_1', { cwd: '/w', modelGateway: true });
      expect(h.manager.getReplay(id)?.authRequired).toBe(false);
      expect(h.types()).not.toContain('runhq:auth_required');
      h.manager.write(id, 'Build a todo app');
      await h.turnsEnded(1);
      expect(h.codex.said()).toEqual(['Build a todo app']);
    });

    it('shows a gateway’s 401 as the turn’s error, not as a sign-in to wait for', async () => {
      h = harness({ loggedIn: false });
      h.codex.setScript((turn) => turn.end('failed', UNAUTHORIZED));
      const id = h.manager.createSession('agent_1', { cwd: '/w', modelGateway: true });
      h.manager.write(id, 'x');
      await h.turnsEnded(1);
      expect(h.manager.getReplay(id)?.authRequired).toBe(false);
      expect(h.types()).not.toContain('runhq:auth_required');
    });
  });

  describe('a message sent while signed out waits for the sign-in (new workspace: the job kickoff)', () => {
    it('holds the kickoff instead of running it, then runs it once the sign-in completes', async () => {
      let signedIn = false;
      h = harness({ loggedIn: () => signedIn });
      const pinned: string[] = [];
      const id = h.manager.createSession('agent_1', { cwd: '/w', jobId: 'job_1', onThread: (t) => pinned.push(t) });
      expect(h.manager.write(id, 'Build a todo app')).toBe(true);
      await h.settled();

      // Nothing ran: no process, no thread minted and pinned for a prompt no model saw.
      expect(h.codex.servers).toHaveLength(0);
      expect(pinned).toEqual([]);
      expect(h.manager.getReplay(id)?.authRequired).toBe(true);
      // Still drawn as the next message, so the person sees it is waiting.
      expect(h.types()).toContain('runhq:queued');

      signedIn = true;
      h.manager.resumeAfterSignIn();
      await h.turnsEnded(1);

      expect(h.codex.said()).toEqual(['Build a todo app']);
      expect(pinned).toEqual([THREAD]);
      expect(h.types()).toContain('runhq:auth_ok');
      expect(h.manager.getReplay(id)?.authRequired).toBe(false);
    });

    it('puts a turn codex refused with a 401 back in line, and retries it on a fresh thread after sign-in', async () => {
      // The login file exists but codex rejects it (expired, revoked).
      h.codex.setScript((turn) => turn.end('failed', UNAUTHORIZED));
      const pinned: string[] = [];
      const id = h.manager.createSession('agent_1', { cwd: '/w', jobId: 'job_1', onThread: (t) => pinned.push(t) });
      h.manager.write(id, 'Build a todo app');
      await h.turnsEnded(1);

      expect(h.codex.turnStarts()).toHaveLength(1);
      expect(h.manager.getReplay(id)?.authRequired).toBe(true);
      // The thread that turn minted holds only the unanswered prompt: dropped, and unloaded.
      expect(h.manager.getSession(id)?.threadId ?? null).toBeNull();
      await vi.waitFor(() => expect(h.codex.last().callsTo('thread/unsubscribe')).toEqual([{ threadId: THREAD }]));
      // Held, not retried in a loop against the same rejected login.
      await h.settled();
      expect(h.codex.turnStarts()).toHaveLength(1);
      // The refusal ends the turn on screen once; the message still stands as the next one.
      expect(h.last()).toMatchObject({ type: 'result', is_error: true, result: expect.stringMatching(/401/) });

      h.codex.setScript((turn) => turn.end());
      h.manager.resumeAfterSignIn();
      await h.turnsEnded(2);

      const starts = h.codex.turnStarts();
      expect(starts).toHaveLength(2);
      expect(starts[1].input[0].text).toBe('Build a todo app');
      expect(starts[1].clientUserMessageId).toBe('msg-1');
      // A fresh thread — and the task ends up pinned to the one that actually did the work.
      expect(h.codex.last().callsTo('thread/start')).toHaveLength(2);
      expect(starts[1].threadId).not.toBe(THREAD);
      expect(pinned[pinned.length - 1]).toBe(starts[1].threadId);
      expect(h.manager.getReplay(id)?.authRequired).toBe(false);
    });

    it('retries a 401 on an established thread in that same thread', async () => {
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'first');
      await h.turnsEnded(1);
      expect(h.manager.getSession(id)?.threadId).toBe(THREAD);

      h.codex.setScript((turn) => turn.end('failed', { message: 'unauthorized', codexErrorInfo: 'unauthorized', additionalDetails: null }));
      h.manager.write(id, 'second');
      await h.turnsEnded(2);
      expect(h.manager.getReplay(id)?.authRequired).toBe(true);
      expect(h.manager.getSession(id)?.threadId).toBe(THREAD);

      h.codex.setScript((turn) => turn.end());
      h.manager.resumeAfterSignIn();
      await h.turnsEnded(3);
      const retry = h.codex.turnStarts().pop();
      expect(retry.input[0].text).toBe('second');
      expect(retry.threadId).toBe(THREAD);
    });

    it('re-checks the login on request ("Already signed in? Try again") and runs what it held', async () => {
      let signedIn = false;
      h = harness({ loggedIn: () => signedIn });
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'Build a todo app');
      // Still signed out: the gate stays shut.
      expect(h.manager.recheckSignIn(id)).toBe(false);
      await h.settled();
      expect(h.codex.servers).toHaveLength(0);

      // Signed in somewhere no completion event comes from (`codex login` in a terminal).
      signedIn = true;
      expect(h.manager.recheckSignIn(id)).toBe(true);
      await h.turnsEnded(1);
      expect(h.codex.said()).toEqual(['Build a todo app']);
    });

    // Codex onto the RunHQ pool, off it, or a renewed token: a process keeps the provider it started with for the
    // threads it has loaded, a resumed one too (measured, codex-cli 0.174.0), so the next turn needs a new process.
    it('runs the next turn in a new process once the model provider changed, the thread resumed there', async () => {
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'first');
      await h.turnsEnded(1);
      const first = h.codex.last();

      h.manager.providerChanged();
      // Resting: let go of at once.
      await vi.waitFor(() => expect(first.exited).toBe(true));
      h.manager.write(id, 'second');
      await h.turnsEnded(2);
      expect(h.codex.servers).toHaveLength(2);
      expect(h.codex.last().callsTo('thread/resume')).toMatchObject([{ threadId: THREAD }]);
      expect(h.codex.last().callsTo('turn/start')[0].input[0].text).toBe('second');
      // Nothing failed on screen for it.
      expect(h.events.filter((e) => e.event.type === 'result' && e.event.is_error)).toHaveLength(0);
    });

    it('a 401-held turn, after the provider changed under it, runs in a new process once the gate opens', async () => {
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'first');
      await h.turnsEnded(1);
      h.codex.setScript((turn) => turn.end('failed', { message: 'unauthorized', codexErrorInfo: 'unauthorized', additionalDetails: null }));
      h.manager.write(id, 'second');
      await h.turnsEnded(2);
      const stale = h.codex.last();
      expect(h.manager.getReplay(id)?.authRequired).toBe(true);

      h.codex.setScript((turn) => turn.end());
      // Held (a message waits), so not resting: replaced before the turn rather than at once.
      h.manager.providerChanged();
      expect(stale.exited).toBe(false);
      h.manager.resumeAfterSignIn();
      await h.turnsEnded(3);
      expect(stale.exited).toBe(true);
      expect(stale.callsTo('turn/start')).toHaveLength(2);
      expect(h.codex.last()).not.toBe(stale);
      expect(h.codex.last().callsTo('turn/start')[0]).toMatchObject({ threadId: THREAD, input: [{ text: 'second' }] });
    });

    // On the RunHQ pool a 401 is the workspace's gateway token, which the workspace renews itself.
    it('on the RunHQ pool, a refused turn says the pool is getting a new token and asks the workspace for it', async () => {
      h = harness({ config: { onGateway: () => true } });
      const refused: string[] = [];
      h.manager.on('sign-in-refused', (instanceId: string) => refused.push(instanceId));
      h.codex.setScript((turn) => turn.end('failed', UNAUTHORIZED));
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'Build a todo app');
      await h.turnsEnded(1);
      expect(refused).toEqual([id]);
      const asked = h.events.find((e) => e.event.type === 'runhq:auth_required')?.event as { message?: string } | undefined;
      expect(asked?.message).toMatch(/^RunHQ pool refused this workspace’s token\. Getting a new one\./);
      expect(asked?.message).not.toMatch(/not signed in/);
    });

    it('signed in on its own, a refused turn still asks for a sign-in, and is announced', async () => {
      const refused: string[] = [];
      h.manager.on('sign-in-refused', (instanceId: string) => refused.push(instanceId));
      h.codex.setScript((turn) => turn.end('failed', UNAUTHORIZED));
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'Build a todo app');
      await h.turnsEnded(1);
      expect(refused).toEqual([id]);
      expect((h.events.find((e) => e.event.type === 'runhq:auth_required')?.event as { message?: string }).message).toMatch(/^Codex is not signed in/);
    });

    it('sends a held turn again by itself once a renewed token is in, at most once a minute per chat', async () => {
      h = harness({ config: { onGateway: () => true } });
      h.codex.setScript((turn) => turn.end('failed', UNAUTHORIZED));
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'Build a todo app');
      await h.turnsEnded(1);

      // The renewed token is refused too: retried once, then held, not looped.
      const t0 = 1_000_000;
      expect(h.manager.retrySignInRefused(t0)).toBe(1);
      await h.turnsEnded(2);
      expect(h.manager.getReplay(id)?.authRequired).toBe(true);
      expect(h.manager.retrySignInRefused(t0 + 30_000)).toBe(0);
      await h.settled();
      expect(h.codex.turnStarts()).toHaveLength(2);

      // A minute on, with a token the gateway takes: the held turn goes out and the gate stays open.
      h.codex.setScript((turn) => turn.end());
      expect(h.manager.retrySignInRefused(t0 + 60_000)).toBe(1);
      await h.turnsEnded(3);
      expect(h.codex.turnStarts().pop().input[0].text).toBe('Build a todo app');
      expect(h.manager.getReplay(id)?.authRequired).toBe(false);
    });

    it('a retry by itself needs a working sign-in or the pool', async () => {
      h = harness({ loggedIn: false });
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'Build a todo app');
      expect(h.manager.retrySignInRefused()).toBe(0);
      await h.settled();
      expect(h.codex.servers).toHaveLength(0);
      expect(h.manager.getReplay(id)?.authRequired).toBe(true);
    });

    it('a retry asked for too soon goes by itself when its window ends, and the timer goes once the gate is open', async () => {
      h = harness({ config: { onGateway: () => true, signInRetryMinMs: 60 } });
      h.codex.setScript((turn) => turn.end('failed', UNAUTHORIZED));
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'Build a todo app');
      await h.turnsEnded(1);
      expect(h.manager.retrySignInRefused()).toBe(1);
      await h.turnsEnded(2);
      // Refused again; the next renewal asks at once, inside the window: nothing now...
      h.codex.setScript((turn) => turn.end());
      expect(h.manager.retrySignInRefused()).toBe(0);
      expect(h.codex.turnStarts()).toHaveLength(2);
      // ...and the held turn goes when the window ends, with no one asking again.
      await h.turnsEnded(3);
      expect(h.codex.turnStarts()).toHaveLength(3);
      expect(h.manager.getReplay(id)?.authRequired).toBe(false);
      await new Promise((r) => setTimeout(r, 120));
      expect(h.codex.turnStarts()).toHaveLength(3);
    });

    it('a closed chat never retries', async () => {
      h = harness({ config: { onGateway: () => true, signInRetryMinMs: 200 } });
      h.codex.setScript((turn) => turn.end('failed', UNAUTHORIZED));
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'Build a todo app');
      await h.turnsEnded(1);
      h.manager.retrySignInRefused();
      await h.turnsEnded(2);
      expect(h.manager.retrySignInRefused()).toBe(0);
      await h.manager.close(id, 'test');
      await new Promise((r) => setTimeout(r, 300));
      expect(h.codex.turnStarts()).toHaveLength(2);
    });

    // A token renewed under a long turn: that turn's process still runs on the old token and is refused it later.
    it('a refusal from a process on a provider Codex has since left renews nothing: the turn goes again in a new process', async () => {
      h = harness({ config: { onGateway: () => true } });
      const refused: string[] = [];
      h.manager.on('sign-in-refused', (instanceId: string) => refused.push(instanceId));
      h.codex.setScript(HANG);
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'long job');
      await h.turnsTaken(1);
      const old = h.codex.last();
      h.manager.providerChanged();
      // Busy: kept until its turn ends.
      expect(old.exited).toBe(false);
      h.codex.setScript((turn) => turn.end());
      h.codex.turn().end('failed', UNAUTHORIZED);
      await h.turnsEnded(2);
      expect(refused).toEqual([]);
      expect(old.exited).toBe(true);
      expect(h.codex.last()).not.toBe(old);
      expect(h.codex.last().callsTo('turn/start')[0].input[0].text).toBe('long job');
      expect(h.manager.getReplay(id)?.authRequired).toBe(false);
    });

    it('asking about the thread mid-turn after a provider change leaves the turn its process, so it still ends', async () => {
      h.codex.setScript(HANG);
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'long job');
      await h.turnsTaken(1);
      const running = h.codex.last();
      running.respond('thread/goal/get', () => ({ goal: null }));
      h.manager.providerChanged();
      await h.manager.getGoal(id);
      expect(running.exited).toBe(false);
      h.codex.turn().end();
      await h.turnsEnded(1);
      expect(h.manager.getSession(id)?.exited).toBe(false);
    });

    it('leaving the pool opens the chats the workspace\'s own sign-in now serves', async () => {
      let onPool = true;
      let ownSignIn = true;
      h = harness({ loggedIn: () => onPool || ownSignIn, config: { onGateway: () => onPool } });
      h.codex.setScript((turn) => turn.end('failed', UNAUTHORIZED));
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'Build a todo app');
      await h.turnsEnded(1);
      // Off the pool (server.ts: 'codex' → providerChanged + retrySignInRefused), with an auth.json of its own.
      onPool = false;
      h.codex.setScript((turn) => turn.end());
      h.manager.providerChanged();
      expect(h.manager.retrySignInRefused()).toBe(1);
      await h.turnsEnded(2);
      expect(h.manager.getReplay(id)?.authRequired).toBe(false);
      // With none, it stays held for a sign-in.
      h.codex.setScript((turn) => turn.end('failed', UNAUTHORIZED));
      h.manager.write(id, 'again');
      await h.turnsEnded(3);
      ownSignIn = false;
      expect(h.manager.retrySignInRefused(Date.now() + 120_000)).toBe(0);
    });

    // The RunHQ pool's ChatGPT accounts all at capacity: the turn waits for room, not dropped.
    it('on the RunHQ pool, a turn refused for capacity is held with the card, announced with its model, and later messages wait behind it', async () => {
      h = harness({ config: { onGateway: () => true } });
      const limited: Array<{ id: string; model: string | null }> = [];
      h.manager.on('usage-limited', (instanceId: string, notice: { model: string | null }) => limited.push({ id: instanceId, model: notice.model }));
      h.codex.setScript((turn) => turn.end('failed', AT_CAPACITY));
      const id = h.manager.createSession('agent_1', { cwd: '/w', model: 'gpt-6-luna' });
      h.manager.write(id, 'Build a todo app');
      await h.turnsEnded(1);
      expect(limited).toEqual([{ id, model: 'gpt-6-luna' }]);
      const types = h.events.map((e) => e.event.type);
      expect(types.slice(types.lastIndexOf('result'))).toEqual(['result', 'runhq:usage_held']);
      expect(h.events.at(-1)?.event).toMatchObject({ held: 1, message: 'RunHQ pool’s ChatGPT accounts are at capacity.' });
      expect(h.manager.getReplay(id)?.authRequired).toBe(false);

      h.codex.setScript((turn) => turn.end());
      h.manager.write(id, 'and dark mode');
      await h.settled();
      expect(h.codex.turnStarts()).toHaveLength(1);
      // Room for another model is not room for this one.
      expect(h.manager.retryUsageLimited(Date.now(), 'gpt-6-sol')).toBe(0);
      expect(h.manager.retryUsageLimited(Date.now(), 'gpt-6-luna')).toBe(1);
      await h.turnsEnded(3);
      expect(h.codex.turnStarts().map((t) => t.input[0].text)).toEqual(['Build a todo app', 'Build a todo app', 'and dark mode']);
      expect(h.events.some((e) => e.event.type === 'runhq:usage_released')).toBe(true);
    });

    it('off the pool, a usage limit is the person\'s own plan\'s: shown, not held', async () => {
      const limited: string[] = [];
      h.manager.on('usage-limited', (instanceId: string) => limited.push(instanceId));
      h.codex.setScript((turn) => turn.end('failed', AT_CAPACITY));
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'Build a todo app');
      await h.turnsEnded(1);
      expect(limited).toEqual([]);
      expect(h.events.some((e) => e.event.type === 'runhq:usage_held')).toBe(false);
      h.codex.setScript((turn) => turn.end());
      h.manager.write(id, 'again');
      await h.turnsEnded(2);
      expect(h.codex.turnStarts()).toHaveLength(2);
    });

    it('a capacity retry refused again waits out its window, then goes by itself; "Retry now" goes at once', async () => {
      h = harness({ config: { onGateway: () => true, usageRetryMinMs: 60 } });
      h.codex.setScript((turn) => turn.end('failed', AT_CAPACITY));
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'Build a todo app');
      await h.turnsEnded(1);
      expect(h.manager.retryUsageLimited()).toBe(1);
      await h.turnsEnded(2);
      // The pool said room, its relay refused again: the next "room" inside the window waits for it.
      h.codex.setScript((turn) => turn.end());
      expect(h.manager.retryUsageLimited()).toBe(0);
      expect(h.codex.turnStarts()).toHaveLength(2);
      await h.turnsEnded(3);
      expect(h.codex.turnStarts()).toHaveLength(3);

      h.codex.setScript((turn) => turn.end('failed', AT_CAPACITY));
      h.manager.write(id, 'next');
      await h.turnsEnded(4);
      h.codex.setScript((turn) => turn.end());
      expect(h.manager.retryUsageHeld(id)).toBe(true);
      await h.turnsEnded(5);
      expect(h.manager.retryUsageHeld(id)).toBe(false);
    });

    it('a process started after the change is kept', async () => {
      h.manager.providerChanged();
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'first');
      await h.turnsEnded(1);
      h.manager.write(id, 'second');
      await h.turnsEnded(2);
      expect(h.codex.servers).toHaveLength(1);
    });

    it('reports a thread its refused first turn minted, so the task can forget it', async () => {
      h.codex.setScript((turn) => turn.end('failed', UNAUTHORIZED));
      const dropped: string[] = [];
      const id = h.manager.createSession('agent_1', { cwd: '/w', onThreadDropped: (t) => dropped.push(t) });
      h.manager.write(id, 'Build a todo app');
      await h.turnsEnded(1);
      expect(dropped).toEqual([THREAD]);
    });

    it('keeps holding when a sign-in is reported but the CLI still has no login', async () => {
      h = harness({ loggedIn: false });
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'Build a todo app');
      h.manager.resumeAfterSignIn();
      await h.settled();
      expect(h.codex.servers).toHaveLength(0);
      expect(h.manager.getReplay(id)?.authRequired).toBe(true);
    });

    it('closes the gate on a session whose login disappeared after it started', async () => {
      let signedIn = true;
      h = harness({ loggedIn: () => signedIn });
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      signedIn = false;
      h.manager.write(id, 'hello');
      await h.settled();
      expect(h.codex.servers).toHaveLength(0);
      expect(h.manager.getReplay(id)?.authRequired).toBe(true);
    });
  });

  it('close ends the session, stops its process and the turn in flight, and forgets it', async () => {
    h.codex.setScript(HANG);
    const id = h.manager.createSession('agent_1', { cwd: '/w' });
    h.manager.write(id, 'go');
    await h.turnsTaken(1);
    // Resolves only once the process is gone — the exit barrier a switch relies on.
    await h.manager.close(id, 'test');
    expect(h.codex.last().exited).toBe(true);
    expect(h.exits).toEqual([id]);
    expect(h.manager.getSession(id)).toBeUndefined();
    expect(h.manager.write(id, 'more')).toBe(false);
    expect(h.last()).toMatchObject({ type: 'runhq:exited', reason: 'test' });
    // Closing is not a failed turn.
    expect(h.count('result')).toBe(0);
  });

  it('close while the process is still starting stops it, and nothing runs', async () => {
    const id = h.manager.createSession('agent_1', { cwd: '/w' });
    h.manager.write(id, 'go');
    await h.manager.close(id, 'test');
    await h.settled();
    expect(h.codex.last().exited).toBe(true);
    expect(h.codex.turnStarts()).toHaveLength(0);
  });

  describe('when the process dies', () => {
    it('ends the turn in flight with codex\'s last words, and the next message resumes the thread in a new process', async () => {
      h.codex.setScript(HANG);
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'go');
      await h.turnsTaken(1);
      h.codex.last().stderrWrite('\u001b[31mERROR\u001b[0m thread panicked: out of memory\n');
      h.codex.last().exit(101);
      await h.turnsEnded(1);
      expect(h.last()).toMatchObject({ type: 'result', is_error: true, result: 'codex exited (101): ERROR thread panicked: out of memory' });
      expect(h.manager.getSession(id)).toMatchObject({ exited: false, threadId: THREAD });
      await vi.waitFor(() => expect(h.manager.activity(id)?.inFlight).toBe(false));

      h.codex.setScript((turn) => { turn.say('back'); turn.end(); });
      h.manager.write(id, 'still there?');
      await h.turnsEnded(2);
      expect(h.codex.servers).toHaveLength(2);
      expect(h.codex.last().callsTo('thread/resume')[0]).toMatchObject({ threadId: THREAD });
      expect(h.codex.last().callsTo('thread/start')).toHaveLength(0);
      expect(h.last()).toMatchObject({ type: 'result', is_error: false });
    });

    it('withdraws what it was asking, and runs the message that was waiting', async () => {
      h.codex.setScript((turn) => { if (turn.text !== 'go') turn.end(); });
      const id = h.manager.createSession('agent_1', { cwd: '/w', approvalPolicy: 'on-request' });
      h.manager.write(id, 'go');
      await h.turnsTaken(1);
      void h.codex.last().ask('item/commandExecution/requestApproval', { threadId: THREAD, turnId: 'turn-1', itemId: 'exec-1', command: 'ls', cwd: '/w' });
      await vi.waitFor(() => expect(h.manager.hasPendingAsk(id)).toBe(true));
      h.manager.write(id, 'next');
      h.codex.last().exit(null, 'SIGKILL');
      await h.turnsEnded(2);
      expect(h.manager.hasPendingAsk(id)).toBe(false);
      expect(h.events.some((e) => e.event.type === 'runhq:ask_resolved' && e.event.toolUseId === 'exec-1')).toBe(true);
      expect(h.events.filter((e) => e.event.type === 'result').map((e) => e.event.result)).toEqual(['codex was killed (SIGKILL)', undefined]);
      expect(h.codex.said()).toEqual(['go', 'next']);
    });

    it('a process that cannot be run fails the turn with why', async () => {
      h = harness({ config: { spawn: (c, a, o) => { const fake = new FakeAppServer({ command: c, args: a, cwd: o.cwd, env: o.env }); setTimeout(() => fake.fail(new Error('spawn codex ENOENT')), 0); fake.respond('initialize', () => new Promise(() => undefined)); return fake; } } });
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'go');
      await h.turnsEnded(1);
      expect(h.last()).toMatchObject({ type: 'result', is_error: true, result: 'Could not run codex: spawn codex ENOENT' });
      expect(h.manager.getSession(id)?.exited).toBe(false);
    });
  });

  describe('an idle process', () => {
    it('is stopped after a while with nothing to do; the next message starts one and resumes the thread', async () => {
      h = harness({ config: { idleShutdownMs: 20 } });
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'first');
      await h.turnsEnded(1);
      await vi.waitFor(() => expect(h.codex.servers[0].exited).toBe(true));
      // Stopped, not crashed: nothing is reported, and the session stands.
      expect(h.count('result')).toBe(1);
      expect(h.manager.getSession(id)).toMatchObject({ exited: false, threadId: THREAD });

      h.manager.write(id, 'second');
      await h.turnsEnded(2);
      expect(h.codex.servers).toHaveLength(2);
      expect(h.codex.last().callsTo('thread/resume')[0]).toMatchObject({ threadId: THREAD });
    });

    it('is kept while a command codex started is still running', async () => {
      h = harness({ config: { idleShutdownMs: 20 } });
      h.codex.setScript((turn) => {
        turn.notify('item/started', { item: { type: 'commandExecution', id: 'exec-bg', command: 'npm run dev', cwd: '/w', processId: '77', status: 'inProgress' } });
        turn.end();
      });
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'start the dev server');
      await h.turnsEnded(1);
      await new Promise((r) => setTimeout(r, 60));
      expect(h.codex.last().exited).toBe(false);
      // It finishes: nothing is left to keep the process for.
      h.codex.last().notify('item/completed', { threadId: THREAD, turnId: 'turn-1', item: { type: 'commandExecution', id: 'exec-bg', command: 'npm run dev', status: 'completed', aggregatedOutput: '', exitCode: 0 } });
      await vi.waitFor(() => expect(h.codex.last().exited).toBe(true));
      expect(h.manager.getSession(id)?.exited).toBe(false);
    });
  });

  describe('asks — codex waiting on the person', () => {
    const COMMAND_ASK = {
      threadId: THREAD, turnId: 'turn-1', itemId: 'exec-1', approvalId: null, reason: 'needs network access', command: 'curl example.com', cwd: '/w',
      proposedExecpolicyAmendment: ['curl'], availableDecisions: ['accept', { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['curl'] } }, 'cancel'],
    };

    async function asking(policy: 'on-request' | 'untrusted' = 'on-request') {
      h.codex.setScript(HANG);
      const asks: unknown[] = [];
      h.manager.on('ask', (_id: string, ask: unknown) => asks.push(ask));
      const id = h.manager.createSession('agent_1', { cwd: '/w', approvalPolicy: policy });
      h.manager.write(id, 'go');
      await h.turnsTaken(1);
      return { id, asks };
    }

    it('states the approval policy on the thread and on every turn', async () => {
      const { id } = await asking('untrusted');
      expect(h.codex.last().callsTo('thread/start')[0]).toMatchObject({ approvalPolicy: 'untrusted' });
      expect(h.codex.turnStarts()[0]).toMatchObject({ approvalPolicy: 'untrusted' });
      expect(h.manager.getReplay(id)?.settings).toMatchObject({ approvalPolicy: 'untrusted' });
    });

    it('holds a command approval as an ask on the command\'s card, and answers codex with the person\'s decision', async () => {
      const { id, asks } = await asking();
      const answered = h.codex.last().ask('item/commandExecution/requestApproval', COMMAND_ASK);
      await vi.waitFor(() => expect(h.manager.hasPendingAsk(id, 'exec-1')).toBe(true));
      expect(h.last()).toEqual(expect.objectContaining({ type: 'runhq:ask', toolUseId: 'exec-1', toolName: 'Bash', kind: 'command', decisions: ['accept', 'acceptAlways', 'decline', 'cancel'] }));
      expect(h.manager.pendingAsks(id)).toEqual([expect.objectContaining({ toolUseId: 'exec-1', kind: 'command', reason: 'needs network access', command: { command: 'curl example.com', cwd: '/w', proposedRule: ['curl'] } })]);
      expect(asks).toHaveLength(1);

      // A decision this ask does not take is refused, and the ask stands.
      expect(h.manager.answerApproval(id, 'exec-1', 'acceptForSession')).toBe(false);
      expect(h.manager.answerApproval(id, 'exec-other', 'accept')).toBe(false);
      expect(h.manager.hasPendingAsk(id)).toBe(true);

      expect(h.manager.answerApproval(id, 'exec-1', 'accept')).toBe(true);
      expect(await answered).toEqual({ result: { decision: 'accept' }, error: undefined });
      expect(h.last()).toMatchObject({ type: 'runhq:ask_resolved', toolUseId: 'exec-1' });
      expect(h.manager.hasPendingAsk(id)).toBe(false);
      // Answered once.
      expect(h.manager.answerApproval(id, 'exec-1', 'accept')).toBe(false);
    });

    it('"always" answers with the rule codex proposed; a patch can be accepted for the session; dismissing declines', async () => {
      const { id } = await asking();
      const always = h.codex.last().ask('item/commandExecution/requestApproval', COMMAND_ASK);
      await vi.waitFor(() => expect(h.manager.hasPendingAsk(id, 'exec-1')).toBe(true));
      h.manager.answerApproval(id, 'exec-1', 'acceptAlways');
      expect((await always).result).toEqual({ decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['curl'] } } });

      const patch = h.codex.last().ask('item/fileChange/requestApproval', { threadId: THREAD, turnId: 'turn-1', itemId: 'patch-1', reason: null, grantRoot: null });
      await vi.waitFor(() => expect(h.manager.hasPendingAsk(id, 'patch-1')).toBe(true));
      expect(h.last()).toMatchObject({ type: 'runhq:ask', toolName: 'file_change', kind: 'fileChange' });
      h.manager.answerApproval(id, 'patch-1', 'acceptForSession');
      expect((await patch).result).toEqual({ decision: 'acceptForSession' });

      const declined = h.codex.last().ask('item/commandExecution/requestApproval', { ...COMMAND_ASK, itemId: 'exec-2' });
      await vi.waitFor(() => expect(h.manager.hasPendingAsk(id, 'exec-2')).toBe(true));
      // The view's dismiss (`claude:answer` with no answer), naming no ask: there is one.
      expect(h.manager.answerAsk(id, null, 'dismiss')).toBe(true);
      expect((await declined).result).toEqual({ decision: 'decline' });
      // An approval is not answered like a question.
      const another = h.codex.last().ask('item/commandExecution/requestApproval', { ...COMMAND_ASK, itemId: 'exec-3' });
      await vi.waitFor(() => expect(h.manager.hasPendingAsk(id, 'exec-3')).toBe(true));
      expect(h.manager.answerAsk(id, 'exec-3', { answers: { x: 'y' } })).toBe(false);
      void another;
    });

    it('a question is a card in AskUserQuestion\'s shape, answered in the view\'s terms and settled with what was chosen', async () => {
      const { id } = await asking();
      const questions = [{ id: 'q1', header: 'Stack', question: 'Which stack?', isOther: true, isSecret: false, options: [{ label: 'Node', description: 'JS' }, { label: 'Go', description: 'Fast' }] }];
      const answered = h.codex.last().ask('item/tool/requestUserInput', { threadId: THREAD, turnId: 'turn-1', itemId: 'call_9', questions });
      await vi.waitFor(() => expect(h.manager.hasPendingAsk(id, 'call_9')).toBe(true));
      const card = h.events.find((e) => e.event.type === 'assistant' && e.event.message.content[0].name === 'AskUserQuestion')!.event;
      expect(card.message.content[0]).toMatchObject({ type: 'tool_use', id: 'call_9', input: { questions: [{ question: 'Which stack?', options: [{ label: 'Node' }, { label: 'Go' }] }] } });
      expect(h.last()).toMatchObject({ type: 'runhq:ask', toolUseId: 'call_9', toolName: 'AskUserQuestion', kind: 'question' });
      // The question is open as the view counts them.
      expect(h.manager.activity(id)?.openQuestions).toEqual(['Which stack?']);

      expect(h.manager.answerAsk(id, 'call_9', { answers: { 'Which stack?': 'Go' } })).toBe(true);
      expect((await answered).result).toEqual({ answers: { q1: { answers: ['Go'] } } });
      expect(h.last()).toMatchObject({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call_9', content: 'Which stack? → Go', is_error: false }] } });
      expect(h.manager.hasPendingAsk(id)).toBe(false);
    });

    it('a dismissed question tells codex to carry on without an answer', async () => {
      const { id } = await asking();
      const answered = h.codex.last().ask('item/tool/requestUserInput', { threadId: THREAD, turnId: 'turn-1', itemId: 'call_9', questions: [{ id: 'q1', header: 'H', question: 'Q?', options: [] }] });
      await vi.waitFor(() => expect(h.manager.hasPendingAsk(id)).toBe(true));
      expect(h.manager.answerAsk(id, 'call_9', 'dismiss')).toBe(true);
      expect((await answered).result).toEqual({ answers: {} });
      expect(h.types().slice(-2)).toEqual(['user', 'runhq:ask_resolved']);
    });

    it('an ask the turn moved on from is withdrawn — codex resolving it, or the turn ending', async () => {
      const { id } = await asking();
      void h.codex.last().ask('item/commandExecution/requestApproval', COMMAND_ASK);
      await vi.waitFor(() => expect(h.manager.hasPendingAsk(id, 'exec-1')).toBe(true));
      h.codex.last().notify('serverRequest/resolved', { threadId: THREAD, requestId: 0 });
      await vi.waitFor(() => expect(h.manager.hasPendingAsk(id)).toBe(false));
      expect(h.last()).toMatchObject({ type: 'runhq:ask_resolved', toolUseId: 'exec-1' });

      void h.codex.last().ask('item/commandExecution/requestApproval', { ...COMMAND_ASK, itemId: 'exec-2' });
      await vi.waitFor(() => expect(h.manager.hasPendingAsk(id, 'exec-2')).toBe(true));
      h.codex.turn().end('interrupted');
      await h.turnsEnded(1);
      expect(h.manager.hasPendingAsk(id)).toBe(false);
      // Nothing was answered on the person's behalf.
      expect(h.codex.last().answers.size).toBe(0);
    });

    it('refuses at once what no person is asked: extra permissions, an MCP elicitation, another thread\'s approval', async () => {
      const { id } = await asking();
      expect((await h.codex.last().ask('item/permissions/requestApproval', { threadId: THREAD, turnId: 'turn-1', itemId: 'p', permissions: {} })).result).toEqual({ permissions: {}, scope: 'turn' });
      expect((await h.codex.last().ask('mcpServer/elicitation/request', { threadId: THREAD, serverName: 'x', message: 'token?' })).result).toEqual({ action: 'decline', content: null, _meta: null });
      expect((await h.codex.last().ask('item/commandExecution/requestApproval', { ...COMMAND_ASK, threadId: 'another-thread' })).result).toEqual({ decision: 'decline' });
      expect((await h.codex.last().ask('account/chatgptAuthTokens/refresh', {})).error).toMatchObject({ code: -32601 });
      expect(h.manager.hasPendingAsk(id)).toBe(false);
      expect(h.types()).not.toContain('runhq:ask');
    });
  });

  describe('plan, usage, goal, background terminals', () => {
    it('files a plan update as the checklist the view knows, and keeps the latest', async () => {
      const plans: unknown[] = [];
      h.manager.on('plan', (_id: string, plan: unknown) => plans.push(plan));
      h.codex.setScript((turn) => {
        turn.notify('turn/plan/updated', { explanation: null, plan: [{ step: 'Read', status: 'inProgress' }, { step: 'Write', status: 'pending' }] });
        turn.notify('turn/plan/updated', { explanation: null, plan: [{ step: 'Read', status: 'completed' }, { step: 'Write', status: 'inProgress' }] });
        turn.end();
      });
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      expect(h.manager.getPlan(id)).toBeNull();
      h.manager.write(id, 'go');
      await h.turnsEnded(1);
      const todos = h.events.filter((e) => e.event.type === 'assistant').map((e) => e.event.message.content[0]).filter((b) => b.name === 'TodoWrite');
      expect(todos.map((b) => b.input.todos.map((t: any) => t.status))).toEqual([['in_progress', 'pending'], ['completed', 'in_progress']]);
      expect(h.manager.getPlan(id)).toEqual({ turnId: 'turn-1', explanation: null, steps: [{ step: 'Read', status: 'completed' }, { step: 'Write', status: 'in_progress' }] });
      expect(plans).toHaveLength(2);
    });

    it('keeps token use and account limits as codex reports them', async () => {
      const tokenUsage = { total: { totalTokens: 1200 }, last: { totalTokens: 1200 }, modelContextWindow: 400000 };
      h.codex.setScript((turn) => {
        turn.notify('thread/tokenUsage/updated', { tokenUsage });
        turn.fake.notify('account/rateLimits/updated', { rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1 }, secondary: { usedPercent: 3, windowDurationMins: 10080, resetsAt: 2 } } });
        // A rolling update names only what moved.
        turn.fake.notify('account/rateLimits/updated', { rateLimits: { primary: { usedPercent: 13, windowDurationMins: 300, resetsAt: 1 } } });
        turn.end();
      });
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'go');
      await h.turnsEnded(1);
      expect(h.manager.usage(id)).toEqual({
        tokens: tokenUsage,
        rateLimits: { primary: { usedPercent: 13, windowDurationMins: 300, resetsAt: 1 }, secondary: { usedPercent: 3, windowDurationMins: 10080, resetsAt: 2 } },
      });
    });

    it('sets, reads and clears the thread\'s goal — starting a thread for a session that has none', async () => {
      const goal = { threadId: THREAD, objective: 'ship it', status: 'paused', tokenBudget: null };
      const configure = h.codex.configure;
      const codex = fakeAppServerSpawn((fake) => {
        configure(fake);
        let held: unknown = null;
        fake.respond('thread/goal/set', (params) => { held = { ...goal, objective: params.objective, status: params.status }; return { goal: held }; });
        fake.respond('thread/goal/get', () => ({ goal: held }));
        fake.respond('thread/goal/clear', () => { const cleared = held !== null; held = null; return { cleared }; });
      });
      h = harness({ config: { spawn: codex.spawn } });
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      expect(await h.manager.getGoal(id)).toBeNull();
      expect(await h.manager.setGoal(id, { objective: 'ship it', status: 'paused' })).toEqual(goal);
      expect(codex.last().callsTo('thread/goal/set')[0]).toEqual({ threadId: THREAD, origin: 'user', objective: 'ship it', status: 'paused' });
      expect(h.manager.getSession(id)?.threadId).toBe(THREAD);
      expect(await h.manager.getGoal(id)).toEqual(goal);
      expect(await h.manager.clearGoal(id)).toBe(true);
      expect(await h.manager.clearGoal(id)).toBe(false);
      expect(await h.manager.getGoal(id)).toBeNull();
    });

    it('a turn codex starts on its own (a goal continuing) is a turn in flight, and a sent message waits behind it', async () => {
      h.codex.setScript((turn) => turn.end());
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'go');
      await h.turnsEnded(1);
      await vi.waitFor(() => expect(h.manager.activity(id)?.inFlight).toBe(false));

      const server = h.codex.last();
      server.notify('turn/started', { threadId: THREAD, turn: { id: 'turn-goal', status: 'inProgress' } });
      server.notify('item/completed', { threadId: THREAD, turnId: 'turn-goal', item: { type: 'agentMessage', id: 'msg_g', text: 'Continuing.' } });
      await vi.waitFor(() => expect(h.manager.activity(id)?.inFlight).toBe(true));
      h.manager.write(id, 'wait for it');
      await h.settled();
      expect(h.codex.said()).toEqual(['go']);
      server.notify('turn/completed', { threadId: THREAD, turn: { id: 'turn-goal', status: 'completed', error: null } });
      await h.turnsEnded(3);
      expect(h.codex.said()).toEqual(['go', 'wait for it']);
    });

    it('a command its turn left running is a background terminal: listed under the composer, its output readable, and stoppable', async () => {
      const outputs: unknown[] = [];
      h.manager.on('commandOutput', (_id: string, chunk: unknown) => outputs.push(chunk));
      h.codex.setScript((turn) => {
        turn.notify('item/started', { item: { type: 'commandExecution', id: 'exec-bg', command: 'npm run dev', cwd: '/w', processId: '77', status: 'inProgress' } });
        turn.notify('item/commandExecution/outputDelta', { itemId: 'exec-bg', delta: 'listening on 3000\n' });
        turn.end();
      });
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'start the dev server');
      await h.turnsEnded(1);

      expect(h.last()).toEqual(expect.objectContaining({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'exec-bg', task_type: 'local_bash', description: 'npm run dev' }] }));
      expect(h.manager.backgroundTerminals(id)).toEqual([expect.objectContaining({ itemId: 'exec-bg', command: 'npm run dev', processId: '77', running: true, background: true })]);
      h.codex.last().notify('item/commandExecution/outputDelta', { threadId: THREAD, turnId: 'turn-1', itemId: 'exec-bg', delta: 'GET /\n' });
      await vi.waitFor(() => expect(h.manager.commandOutput(id, 'exec-bg')?.output).toBe('listening on 3000\nGET /\n'));
      expect(outputs).toEqual([{ itemId: 'exec-bg', delta: 'listening on 3000\n' }, { itemId: 'exec-bg', delta: 'GET /\n' }]);

      h.codex.last().respond('thread/backgroundTerminals/terminate', () => ({ terminated: true }));
      expect(await h.manager.terminateBackgroundTerminal(id, 'exec-bg')).toBe(true);
      expect(h.codex.last().callsTo('thread/backgroundTerminals/terminate')).toEqual([{ threadId: THREAD, processId: '77' }]);
      // Codex reports it over.
      h.codex.last().notify('item/completed', { threadId: THREAD, turnId: 'turn-1', item: { type: 'commandExecution', id: 'exec-bg', command: 'npm run dev', status: 'failed', aggregatedOutput: 'listening on 3000\nGET /\n', exitCode: 143 } });
      await vi.waitFor(() => expect(h.manager.backgroundTerminals(id)).toEqual([]));
      // The list empties, and the command's card closes with its output.
      expect(h.events.filter((e) => e.event.type === 'system').pop()!.event).toMatchObject({ subtype: 'background_tasks_changed', tasks: [] });
      expect(h.last()).toMatchObject({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'exec-bg', is_error: true }] } });
      expect(h.manager.commandOutput(id, 'exec-bg')).toMatchObject({ running: false, exitCode: 143 });
      expect(await h.manager.terminateBackgroundTerminal(id, 'exec-bg')).toBe(false);
    });

    it('is deaf to what the process says about another thread', async () => {
      h.codex.setScript((turn) => {
        turn.fake.notify('item/completed', { threadId: 'a-subagents-thread', turnId: 'x', item: { type: 'agentMessage', id: 'msg_x', text: 'not ours' } });
        turn.fake.notify('turn/completed', { threadId: 'a-subagents-thread', turn: { id: 'x', status: 'completed', error: null } });
        turn.say('ours');
        turn.end();
      });
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'go');
      await h.turnsEnded(1);
      expect(JSON.stringify(h.manager.getReplay(id)!.events)).not.toContain('not ours');
      expect(h.count('result')).toBe(1);
    });
  });

  describe('fork and rollback', () => {
    const turnsPage = {
      data: [
        { id: 'turn-2', status: 'completed', startedAt: 20, completedAt: 25, items: [{ type: 'userMessage', id: 'u2', clientId: 'msg-2', content: [{ type: 'text', text: 'second' }] }] },
        { id: 'turn-1', status: 'completed', startedAt: 10, completedAt: 15, items: [{ type: 'userMessage', id: 'u1', clientId: null, content: [{ type: 'text', text: 'first' }, { type: 'localImage', path: '/tmp/a.png' }] }] },
      ],
      nextCursor: null,
    };

    async function twoTurns() {
      const id = h.manager.createSession('agent_1', { cwd: '/w', sandbox: 'workspace-write', model: 'gpt-5.5', effort: 'low', approvalPolicy: 'on-request', env: { RUNHQ_JOB_ID: 'job_1' }, label: 'Fix login' });
      h.manager.write(id, 'first');
      h.manager.write(id, 'second');
      await h.turnsEnded(2);
      await vi.waitFor(() => expect(h.manager.activity(id)?.inFlight).toBe(false));
      return id;
    }

    it('lists the thread\'s turns, newest first, with the ids a fork or a rollback names', async () => {
      const id = await twoTurns();
      h.codex.last().respond('thread/turns/list', () => turnsPage);
      expect(await h.manager.listTurns(id)).toEqual([
        { turnId: 'turn-2', status: 'completed', startedAt: 20, completedAt: 25, userText: 'second', clientMessageId: 'msg-2' },
        { turnId: 'turn-1', status: 'completed', startedAt: 10, completedAt: 15, userText: 'first', clientMessageId: null },
      ]);
      expect(h.codex.last().callsTo('thread/turns/list')[0]).toEqual({ threadId: THREAD, limit: 50, sortDirection: 'desc' });
      // A session with no thread has no turns, and asks no one.
      const fresh = h.manager.createSession('agent_1', { cwd: '/w' });
      expect(await h.manager.listTurns(fresh)).toEqual([]);
    });

    it('forks into a new session on a new thread, under the same settings; the original is untouched', async () => {
      const id = await twoTurns();
      const FORK = '0e00000a-0000-7000-8000-000000000000';
      h.codex.last().respond('thread/fork', () => ({ thread: { id: FORK, path: null } }));
      const fork = await h.manager.fork(id, { lastTurnId: 'turn-1', terminalId: 'term-2' });
      expect(fork).toEqual({ instanceId: 'codex-2', threadId: FORK });
      expect(h.codex.last().callsTo('thread/fork')[0]).toEqual({ threadId: THREAD, lastTurnId: 'turn-1', excludeTurns: true });
      // Unloaded where it was made: the new session's process is the fork's one writer.
      expect(h.codex.last().callsTo('thread/unsubscribe')).toEqual([{ threadId: FORK }]);
      expect(h.manager.getSession(fork.instanceId)).toMatchObject({ threadId: FORK, resumed: true, cwd: '/w', label: 'Fix login', terminalId: 'term-2' });
      expect(h.manager.getReplay(fork.instanceId)?.settings).toMatchObject({ model: 'gpt-5.5', permissionMode: 'workspace-write', effort: 'low', approvalPolicy: 'on-request' });
      expect(h.manager.getSession(id)).toMatchObject({ threadId: THREAD, exited: false });

      // Its first message starts its own process and resumes the fork there.
      h.manager.write(fork.instanceId, 'another way');
      await h.turnsEnded(3);
      expect(h.codex.servers).toHaveLength(2);
      expect(h.codex.last().spawnedWith.env).toMatchObject({ RUNHQ_JOB_ID: 'job_1' });
      expect(h.codex.last().callsTo('thread/resume')[0]).toMatchObject({ threadId: FORK, sandbox: 'workspace-write' });

      // The whole thread, when no turn is named.
      await h.manager.fork(id);
      expect(h.codex.servers[0].callsTo('thread/fork')[1]).toEqual({ threadId: THREAD, excludeTurns: true });
    });

    it('rewinds the thread, rebuilds the replay from what is left, and tells viewers to read it again', async () => {
      const { root, file } = rolloutRoot([{ type: 'session_meta', payload: { id: THREAD } }, filed('user', 'first', 'u1'), filed('assistant', 'PONG', 'a1')]);
      h = harness({ rolloutRoots: () => [root] });
      const id = await twoTurns();
      h.codex.last().respond('thread/revert', () => ({ thread: { id: THREAD, path: file } }));
      const before = h.events.length;
      await h.manager.rollback(id, { beforeTurnId: 'turn-2' });
      expect(h.codex.last().callsTo('thread/revert')[0]).toEqual({ threadId: THREAD, beforeTurnId: 'turn-2' });
      // One announcement; the history is not re-sent on top of what a viewer holds.
      expect(h.events.slice(before).map((e) => e.event)).toEqual([expect.objectContaining({ type: 'runhq:rewound', beforeTurnId: 'turn-2' })]);
      const replay = h.manager.getReplay(id)!;
      expect(replay.events.map((e) => e.type)).toEqual(['runhq:session', 'user', 'assistant', 'runhq:history', 'runhq:settings', 'runhq:rewound']);
      expect(JSON.stringify(replay.events)).not.toContain('second');
    });

    it('refuses to fork or rewind a conversation with no thread, or to rewind under a running turn', async () => {
      const fresh = h.manager.createSession('agent_1', { cwd: '/w' });
      await expect(h.manager.fork(fresh)).rejects.toThrow(/nothing to fork/);
      await expect(h.manager.rollback(fresh, { beforeTurnId: 't' })).rejects.toThrow(/nothing to rewind/);
      h.codex.setScript(HANG);
      h.manager.write(fresh, 'go');
      await h.turnsTaken(1);
      await expect(h.manager.rollback(fresh, { beforeTurnId: 'turn-1' })).rejects.toThrow(/Stop the turn/);
      await expect(h.manager.fork('codex-missing')).rejects.toThrow(/not found/);
    });
  });

  describe('settings — live: each turn states them', () => {
    it('announces the CLI\'s catalog, full access, the recommended model\'s own effort and "never ask" as what a fresh session runs with', () => {
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      expect(h.manager.getReplay(id)?.settings).toEqual({ model: null, permissionMode: 'danger-full-access', effort: 'medium', models: CATALOG.models, approvalPolicy: 'never' });
      const frame = h.manager.getReplay(id)!.events.find((e) => e.type === 'runhq:settings');
      expect(frame).toMatchObject({ permissionMode: 'danger-full-access', effort: 'medium', approvalPolicy: 'never' });
    });

    it('a model, effort and approval policy changed before the first turn are what it starts with', async () => {
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      await expect(h.manager.setPermissionMode(id, 'workspace-write')).resolves.toMatchObject({ permissionMode: 'workspace-write' });
      await expect(h.manager.setModel(id, 'gpt-6-astra')).resolves.toMatchObject({ model: 'gpt-6-astra' });
      await expect(h.manager.setEffort(id, 'xhigh')).resolves.toMatchObject({ effort: 'xhigh' });
      await expect(h.manager.setApprovalPolicy(id, 'on-request')).resolves.toMatchObject({ approvalPolicy: 'on-request' });
      h.manager.write(id, 'go');
      await h.turnsEnded(1);
      expect(h.codex.last().callsTo('thread/start')[0]).toEqual({ cwd: '/w', sandbox: 'workspace-write', approvalPolicy: 'on-request', model: 'gpt-6-astra' });
      expect(h.codex.turnStarts()[0]).toMatchObject({ approvalPolicy: 'on-request', model: 'gpt-6-astra', effort: 'xhigh' });
      // Each change was announced.
      expect(h.count('runhq:settings')).toBe(5);
    });

    it('Default — the recommended model at its own effort — is stated on every turn: config.toml\'s pin never decides', async () => {
      // Codex sends config.toml's `model =` / `model_reasoning_effort =` whenever a turn names none; those are the
      // CLI's leftovers from interactive use (the dev box pinned gpt-6.1-sol at low), not this conversation's Default.
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'one');
      await h.turnsEnded(1);
      h.manager.write(id, 'two');
      await h.turnsEnded(2);
      expect(h.codex.turnStarts().map((t) => [t.model, t.effort])).toEqual([['gpt-6-astra', 'medium'], ['gpt-6-astra', 'medium']]);
    });

    it('a model picked without an effort runs at that model\'s own default level', async () => {
      const id = h.manager.createSession('agent_1', { cwd: '/w', model: 'gpt-5.6-sol' });
      h.manager.write(id, 'one');
      await h.turnsEnded(1);
      expect(h.codex.turnStarts()[0]).toMatchObject({ model: 'gpt-5.6-sol', effort: 'low' });
    });

    it('a changed model, effort and approval policy reach the NEXT turn of the running thread — no restart', async () => {
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'one');
      await h.turnsEnded(1);
      // Nothing was set: Default, stated.
      expect(h.codex.turnStarts()[0]).toMatchObject({ model: 'gpt-6-astra', effort: 'medium' });

      await h.manager.setModel(id, 'gpt-5.5');
      await h.manager.setEffort(id, 'low');
      await h.manager.setApprovalPolicy(id, 'untrusted');
      h.manager.write(id, 'two');
      await h.turnsEnded(2);
      expect(h.codex.turnStarts()[1]).toMatchObject({ model: 'gpt-5.5', effort: 'low', approvalPolicy: 'untrusted' });

      // Back to the default: stated by name, keeping the effort set (the recommended model takes it).
      await h.manager.setModel(id, 'default');
      h.manager.write(id, 'three');
      await h.turnsEnded(3);
      expect(h.codex.turnStarts()[2]).toMatchObject({ model: 'gpt-6-astra', effort: 'low' });
      expect(h.codex.servers).toHaveLength(1);
      expect(h.codex.last().callsTo('thread/resume')).toHaveLength(0);
    });

    it('a changed sandbox mode reloads the thread under it before the next turn', async () => {
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      h.manager.write(id, 'one');
      await h.turnsEnded(1);
      await h.manager.setPermissionMode(id, 'read-only');
      h.manager.write(id, 'two');
      await h.turnsEnded(2);
      const server = h.codex.last();
      expect(h.codex.servers).toHaveLength(1);
      expect(server.calls.map((c) => c.method).slice(-3)).toEqual(['thread/unsubscribe', 'thread/resume', 'turn/start']);
      expect(server.callsTo('thread/unsubscribe')[0]).toEqual({ threadId: THREAD });
      expect(server.callsTo('thread/resume')[0]).toMatchObject({ threadId: THREAD, sandbox: 'read-only' });
      // Unchanged: no reload.
      h.manager.write(id, 'three');
      await h.turnsEnded(3);
      expect(server.callsTo('thread/resume')).toHaveLength(1);
    });

    it('refuses what the CLI would refuse: an unknown sandbox, policy, a model not in the catalog, an effort the model does not take', async () => {
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      await expect(h.manager.setPermissionMode(id, 'yolo')).rejects.toThrow(/sandbox/);
      await expect(h.manager.setApprovalPolicy(id, 'sometimes')).rejects.toThrow(/approval policy/);
      await expect(h.manager.setModel(id, 'gpt-99')).rejects.toThrow(/does not list/);
      await h.manager.setModel(id, 'gpt-5.5');
      await expect(h.manager.setEffort(id, 'ultra')).rejects.toThrow(/does not take/);
      await expect(h.manager.setEffort(id, 'bogus')).rejects.toThrow(/effort/);
    });

    it('`default` is the recommended model; an effort the new model does not take falls back to that model\'s own default', async () => {
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      await h.manager.setEffort(id, 'ultra');
      const after = await h.manager.setModel(id, 'gpt-5.5');
      expect(after).toMatchObject({ model: 'gpt-5.5', effort: 'high' });
      await expect(h.manager.setModel(id, 'default')).resolves.toMatchObject({ model: null });
    });

    it('without a catalog the chip has nothing to list, and any model name is taken on trust', async () => {
      h = harness({ catalog: null });
      const id = h.manager.createSession('agent_1', { cwd: '/w' });
      expect(h.manager.getReplay(id)?.settings).toEqual({ model: null, permissionMode: 'danger-full-access', effort: null, models: [], approvalPolicy: 'never' });
      await expect(h.manager.setModel(id, 'gpt-x')).resolves.toMatchObject({ model: 'gpt-x' });
    });
  });

  it('finds the live session on a thread, and the one launched as a job\'s coder', async () => {
    const id = h.manager.createSession('agent_1', { cwd: '/w', jobId: 'job_9' });
    h.manager.write(id, 'x');
    await h.turnsEnded(1);
    expect(h.manager.liveInstanceFor('/w', THREAD)).toBe(id);
    expect(h.manager.liveInstanceFor('/elsewhere', THREAD)).toBeUndefined();
    expect(h.manager.liveForJob('job_9')?.id).toBe(id);
    expect(h.manager.liveForJob('job_other')).toBeUndefined();
  });

  /**
   * What a job's launch reads to tell "the job's coder is already at work"
   * from "a pane opened the job's chat and nobody has said anything yet".
   */
  it('holds a conversation once it has a thread or has been handed a turn — not merely by existing', async () => {
    const fresh = h.manager.createSession('agent_1', { cwd: '/w', jobId: 'job_9' });
    expect(h.manager.getSession(fresh)?.hasConversation).toBe(false);
    h.codex.setScript(HANG);
    h.manager.write(fresh, 'first words');
    // Counted the moment it is accepted, before codex has named a thread.
    expect(h.manager.getSession(fresh)?.threadId).toBeNull();
    expect(h.manager.getSession(fresh)?.hasConversation).toBe(true);
    await h.manager.close(fresh, 'done');

    const resumed = h.manager.createSession('agent_1', { cwd: '/w', resumeThreadId: THREAD });
    expect(h.manager.getSession(resumed)?.hasConversation).toBe(true);
  });

  it('seeds a resumed thread\'s history from its rollout, closed by the history marker — with no process started', () => {
    const { root } = rolloutRoot([{ type: 'session_meta', payload: { id: THREAD } }, filed('user', 'Reply PONG'), filed('assistant', 'PONG')]);
    h = harness({ rolloutRoots: () => [root] });
    const id = h.manager.createSession('agent_1', { cwd: '/w', resumeThreadId: THREAD });
    const types = h.manager.getReplay(id)!.events.map((e) => e.type);
    expect(types).toEqual(['runhq:session', 'user', 'assistant', 'runhq:history', 'runhq:settings']);
    expect(h.manager.getReplay(id)!.events[3]).toMatchObject({ trimmed: false });
    expect(h.codex.servers).toHaveLength(0);

    // No rollout to be found: the history is announced as trimmed, not empty.
    const id2 = h.manager.createSession('agent_1', { cwd: '/w', resumeThreadId: 'deadbeef-0000-4000-8000-000000000000' });
    const history = h.manager.getReplay(id2)!.events.find((e) => e.type === 'runhq:history');
    expect(history).toMatchObject({ trimmed: true });
  });

  it('reads the thread from before what the session holds from its rollout (the live chat’s page-back)', () => {
    const { root } = rolloutRoot([
      { type: 'session_meta', payload: { id: THREAD } },
      filed('user', 'first ask', 'msg_u0'), filed('assistant', 'first answer', 'msg_a0'),
      filed('user', 'second ask', 'msg_u1'), filed('assistant', 'second answer', 'msg_a1'),
    ]);
    h = harness({ rolloutRoots: () => [root] });
    const id = h.manager.createSession('agent_1', { cwd: '/w', resumeThreadId: THREAD });

    const read = h.manager.getArchive(id, { anchor: 'msg_u1' }, 64 * 1024);

    expect(read?.kind).toBe('page');
    if (read?.kind !== 'page') return;
    const text = JSON.stringify(read.page.events);
    expect(text).toContain('first ask');
    expect(text).toContain('first answer');
    expect(text).not.toContain('second ask');
    expect(read.page.earlier).toBeNull();
    // A session with no thread yet has nothing on file.
    const fresh = h.manager.createSession('agent_1', { cwd: '/w' });
    expect(h.manager.getArchive(fresh, { anchor: 'msg_u1' }, 64 * 1024)).toEqual({ kind: 'unavailable' });
    expect(h.manager.getArchive('codex-missing', { anchor: 'msg_u1' }, 64 * 1024)).toBeUndefined();
  });

  it('reports no output for a chat that was only opened: seeded history and its own frames are not codex at work', async () => {
    // Opening a job's chat resumes its thread. Stamped as output, the replayed
    // history read to the job monitor as the coder working — and a job leaving
    // rest drops a sweep's archive, so opening an archived job un-archived it.
    const { root } = rolloutRoot([{ type: 'session_meta', payload: { id: THREAD } }, filed('assistant', 'PONG')]);
    h = harness({ rolloutRoots: () => [root] });
    const id = h.manager.createSession('agent_1', { cwd: '/w', resumeThreadId: THREAD });
    expect(h.manager.getReplay(id)!.events.some((e) => e.type === 'assistant')).toBe(true);
    expect(h.manager.activity(id)?.lastOutputAt).toBe(0);

    // A turn is codex writing: that is output.
    h.manager.write(id, 'ping');
    await h.turnsEnded(1);
    expect(h.manager.activity(id)?.lastOutputAt).toBeGreaterThan(0);
  });

  it('sends images with the message as files codex reads, shows the message as it was sent, and cleans the files up after the turn', async () => {
    const image = { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data: Buffer.from('png').toString('base64') } };
    let existedDuringTurn: boolean | null = null;
    h.codex.setScript((turn) => {
      existedDuringTurn ??= fs.existsSync(turn.params.input.find((i: any) => i.type === 'localImage').path);
      turn.end();
    });
    const id = h.manager.createSession('agent_1', { cwd: '/w' });
    h.manager.write(id, [{ type: 'text', text: 'look' }, image]);
    await h.turnsEnded(1);
    const input = h.codex.turnStarts()[0].input;
    expect(input).toEqual([{ type: 'text', text: 'look', text_elements: [] }, { type: 'localImage', path: expect.stringMatching(/runhq-codex-msg-1-0\.png$/) }]);
    expect(existedDuringTurn).toBe(true);
    await vi.waitFor(() => expect(fs.existsSync(input[1].path)).toBe(false));
    // The picture is in the conversation as it was sent, not as a path.
    expect(h.events.find((e) => e.event.type === 'user' && e.event.codexTurnId)!.event.message.content).toEqual([{ type: 'text', text: 'look' }, image]);

    // A picture alone is a message.
    h.manager.write(id, [image]);
    await h.turnsEnded(2);
    expect(h.codex.turnStarts()[1].input).toEqual([{ type: 'localImage', path: expect.stringMatching(/\.png$/) }]);
    // Nothing at all is not.
    expect(h.manager.write(id, '  ')).toBe(false);
  });

  it('keeps the reply\'s stream preview out of the replay once the reply is filed whole', async () => {
    h.codex.setScript((turn) => {
      turn.notify('item/agentMessage/delta', { itemId: 'msg_1', delta: 'PO' });
      turn.notify('item/agentMessage/delta', { itemId: 'msg_1', delta: 'NG' });
      turn.say('PONG');
      turn.end();
    });
    const id = h.manager.createSession('agent_1', { cwd: '/w' });
    h.manager.write(id, 'ping');
    await h.turnsEnded(1);
    // Viewers saw it being written…
    expect(h.count('stream_event')).toBe(2);
    // …a reader arriving later gets the message, not its drafts.
    expect(h.manager.getReplay(id)!.events.some((e) => e.type === 'stream_event')).toBe(false);
  });
});

describe('locateThread', () => {
  it('names the rollout and the directory codex recorded for a thread; null for one this machine does not hold', () => {
    const { root, file } = rolloutRoot([{ type: 'session_meta', payload: { id: THREAD, cwd: '/w/project' } }]);
    const h = harness({ rolloutRoots: () => [root] });
    expect(h.manager.locateThread(THREAD)).toEqual({ file, cwd: '/w/project' });
    expect(h.manager.locateThread('deadbeef-0000-4000-8000-000000000000')).toBeNull();
  });
});

describe('CodexChatSessionManager — mirroring a terminal\'s codex', () => {
  /** A follower the test drives by hand. */
  function manualFollower() {
    const handlers: { records?: (r: unknown[]) => void } = {};
    const state = { started: false, stopped: false, file: '', offset: -1 };
    return {
      state,
      push: (records: unknown[]) => handlers.records?.(records),
      factory: (file: string, offset: number) => {
        state.file = file;
        state.offset = offset;
        return {
          on(event: string, cb: (x: never) => void) { if (event === 'records') handlers.records = cb as (r: unknown[]) => void; return this; },
          start() { state.started = true; },
          stop() { state.stopped = true; },
        };
      },
    };
  }

  function rollout(lines: unknown[]): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-mirror-'));
    const file = path.join(dir, `rollout-2026-09-28T12-00-00-${THREAD}.jsonl`);
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l) + '\n').join(''));
    return file;
  }
  const edge = (type: string) => ({ type: 'event_msg', payload: { type } });

  function mirrorHarness() {
    const follower = manualFollower();
    const codex = fakeCodex();
    const manager = new CodexChatSessionManager({ spawn: codex.spawn, loggedIn: () => true, rolloutRoots: () => [], catalog: () => CATALOG, followerFactory: follower.factory });
    const events: Array<Record<string, unknown>> = [];
    manager.on('event', (_id: string, event: Record<string, unknown>) => events.push(event));
    return { manager, follower, codex, events };
  }

  it('seeds the thread so far, says a turn is running, then follows the rollout from where the seed ended', () => {
    const h = mirrorHarness();
    const file = rollout([{ type: 'session_meta', payload: { id: THREAD, cwd: '/w' } }, edge('task_started'), filed('user', 'fix it')]);
    const id = h.manager.createMirror('agent_1', { cwd: '/w', threadId: THREAD, terminalId: 'term-1', rolloutFile: file });

    expect(h.events[0]).toMatchObject({ type: 'runhq:session', coder: 'codex', kind: 'mirror', claudeSessionId: THREAD, terminalId: 'term-1', resumed: true });
    expect(h.events.map((e) => e.type)).toEqual(['runhq:session', 'user', 'runhq:history']);
    expect(h.events[2]).toMatchObject({ inFlight: true });
    expect(h.follower.state).toMatchObject({ started: true, file, offset: fs.statSync(file).size });

    h.follower.push([filed('assistant', 'Fixed.'), edge('task_complete')]);
    expect(h.events.slice(3).map((e) => e.type)).toEqual(['assistant', 'result']);
    expect(h.manager.getReplay(id)).toMatchObject({ kind: 'mirror', claudeSessionId: THREAD, coder: 'codex' });
    expect(h.manager.getSession(id)).toMatchObject({ kind: 'mirror', jobId: null, terminalId: 'term-1' });
  });

  it('writes nothing: no process, no turn, no settings, no fork — the terminal owns the thread', async () => {
    const h = mirrorHarness();
    const id = h.manager.createMirror('agent_1', { cwd: '/w', threadId: THREAD, terminalId: 'term-1', rolloutFile: rollout([]) });
    expect(h.manager.write(id, 'hello')).toBe(false);
    await expect(h.manager.setModel(id, 'gpt-5.5')).rejects.toThrow(/take it over/);
    await expect(h.manager.fork(id)).rejects.toThrow(/take it over/);
    await expect(h.manager.rollback(id, { beforeTurnId: 't' })).rejects.toThrow(/take it over/);
    expect(h.codex.servers).toHaveLength(0);
    // A watcher does not hold the thread: a chat may take it over.
    expect(h.manager.liveInstanceFor('/w', THREAD)).toBeUndefined();
  });

  it('is found by thread for retirement, and stops following when closed', async () => {
    const h = mirrorHarness();
    const id = h.manager.createMirror('agent_1', { cwd: '/w/', threadId: THREAD, terminalId: 'term-1', rolloutFile: rollout([]) });
    expect(h.manager.mirrorsOf('/w', THREAD)).toEqual([id]);
    expect(h.manager.mirrorsOf('/other', THREAD)).toEqual([]);
    await h.manager.close(id, 'superseded');
    expect(h.follower.state.stopped).toBe(true);
    expect(h.manager.mirrorsOf('/w', THREAD)).toEqual([]);
  });
});

describe('CodexChatSessionManager — a confined job', () => {
  // A confined job's Codex runs in the job's sandbox — the one its terminal
  // runs in — never as the account.
  it("runs the session's process in the job's sandbox, and stages images where the sandbox can read them", async () => {
    const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-confined-'));
    const h = harness();
    let imageDuringTurn: string | null = null;
    h.codex.setScript((turn) => {
      const file = turn.params.input[1].path;
      imageDuringTurn = fs.existsSync(file) ? file : null;
      turn.end();
    });
    const wrap = vi.fn((s: { command: string; args: string[]; cwd: string }) => ({ command: 'bwrap', args: ['--', s.command, ...s.args], cwd: '/host/worktree' }));

    const id = h.manager.createSession('agent_1', { cwd: '/w', confinement: { wrap, scratchDir, confinesAgent: true } });
    h.manager.write(id, [{ type: 'text', text: 'look' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from('png').toString('base64') } }]);
    await h.turnsEnded(1);

    expect(wrap).toHaveBeenCalledWith({ command: 'codex', args: ['app-server'], cwd: '/w' });
    expect(h.codex.last().spawnedWith).toMatchObject({ command: 'bwrap', args: ['--', 'codex', 'app-server'], cwd: '/host/worktree' });
    // The thread's own directory is the job's, as the sandbox sees it.
    expect(h.codex.last().callsTo('thread/start')[0]).toMatchObject({ cwd: '/w' });
    expect(imageDuringTurn).not.toBeNull();
    expect(path.dirname(imageDuringTurn!)).toBe(scratchDir);
  });

  it('fails the turn — never runs it bare — when the sandbox refuses', async () => {
    const h = harness();
    const id = h.manager.createSession('agent_1', {
      cwd: '/w',
      confinement: { wrap: () => { throw new Error('Secure sandbox unavailable'); }, scratchDir: os.tmpdir(), confinesAgent: true },
    });
    h.manager.write(id, 'go');
    await h.turnsEnded(1);
    expect(h.last()).toMatchObject({ type: 'result', is_error: true, result: 'Secure sandbox unavailable' });
    expect(h.codex.servers).toHaveLength(0);
  });
});

/**
 * RunHQ Community (agentSafety/coderLaunchSafety.ts): a codex that is not
 * confined never gets `danger-full-access` / `--ask-for-approval never` — it
 * runs in codex's own `workspace-write` sandbox with `on-request` approvals.
 */
describe('CodexChatSessionManager — edition coder-launch safety', () => {
  const community = coderLaunchSafety({ bypass: 'only-when-confined' }, { gitPushProtected: true, deploy: true, sandboxEscape: true, newEgressHost: true });
  const confinement = { wrap: (s: { command: string; args: string[]; cwd: string }) => s, scratchDir: '/tmp', confinesAgent: true };

  it('unconfined: starts the thread in workspace-write with on-request approvals, never danger-full-access', async () => {
    const h = harness({ config: { coderSafety: community } });
    const id = h.manager.createSession('agent_1', { cwd: '/w', sandbox: 'danger-full-access', approvalPolicy: 'never' });
    h.manager.write(id, 'go');
    await h.turnsEnded(1);
    const start = h.codex.last().callsTo('thread/start')[0];
    expect(start).toMatchObject({ sandbox: 'workspace-write', approvalPolicy: 'on-request' });
    expect(JSON.stringify(h.codex.last().callsTo('thread/start'))).not.toContain('danger-full-access');
    await expect(h.manager.setPermissionMode(id, 'danger-full-access')).rejects.toThrow(/sandbox/);
  });

  it('confined: the sandbox is the boundary, so full access stays', async () => {
    const h = harness({ config: { coderSafety: community } });
    const id = h.manager.createSession('agent_1', { cwd: '/w', sandbox: 'danger-full-access', approvalPolicy: 'never', confinement });
    h.manager.write(id, 'go');
    await h.turnsEnded(1);
    expect(h.codex.last().callsTo('thread/start')[0]).toMatchObject({ sandbox: 'danger-full-access', approvalPolicy: 'never' });
  });

  it('wrapped under a container boundary only: never danger-full-access', async () => {
    const h = harness({ config: { coderSafety: community } });
    const id = h.manager.createSession('agent_1', { cwd: '/w', sandbox: 'danger-full-access', approvalPolicy: 'never', confinement: { ...confinement, confinesAgent: false } });
    h.manager.write(id, 'go');
    await h.turnsEnded(1);
    expect(h.codex.last().callsTo('thread/start')[0]).toMatchObject({ sandbox: 'workspace-write', approvalPolicy: 'on-request' });
    await expect(h.manager.setPermissionMode(id, 'danger-full-access')).rejects.toThrow(/sandbox/);
  });

  it('Cloud (no policy wired): unchanged — full access by default', async () => {
    const h = harness();
    const id = h.manager.createSession('agent_1', { cwd: '/w' });
    h.manager.write(id, 'go');
    await h.turnsEnded(1);
    expect(h.codex.last().callsTo('thread/start')[0]).toMatchObject({ sandbox: 'danger-full-access', approvalPolicy: 'never' });
  });
});
