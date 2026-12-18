import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import * as fsForPaths from 'fs';
import * as osForPaths from 'os';
import * as pathForPaths from 'path';
import {
  ClaudeCodeSessionManager,
  ClaudeSessionBusyError,
  type ClaudeChild,
  type ClaudeStreamEvent,
} from './ClaudeCodeSessionManager.js';
import { MemoryConversationSettingsLedger } from './claudeSessions/conversationSettings.js';
import { coderLaunchSafety } from './agentSafety/coderLaunchSafety.js';

/**
 * Minimal fake `claude` child process. stdout/stderr are EventEmitters that
 * emit 'data'; `emitLine`/`emitRaw` push stdout; `exit` fires the exit handler.
 * stdin writes are captured for assertions.
 */
class FakeChild extends EventEmitter implements ClaudeChild {
  pid = 4242;
  writes: string[] = [];
  killed: NodeJS.Signals | number | null = null;
  stdoutEmitter = new EventEmitter();
  stderrEmitter = new EventEmitter();

  stdin = {
    write: (chunk: string) => {
      this.writes.push(chunk);
      return true;
    },
  };
  get stdout() {
    return { on: (e: 'data', cb: (c: Buffer | string) => void) => this.stdoutEmitter.on(e, cb) };
  }
  get stderr() {
    return { on: (e: 'data', cb: (c: Buffer | string) => void) => this.stderrEmitter.on(e, cb) };
  }
  kill(signal?: NodeJS.Signals | number): boolean {
    this.killed = signal ?? 'SIGTERM';
    return true;
  }

  emitRaw(s: string) {
    this.stdoutEmitter.emit('data', Buffer.from(s, 'utf8'));
  }
  emitEvent(evt: object) {
    this.emitRaw(JSON.stringify(evt) + '\n');
  }
  emitStderr(s: string) {
    this.stderrEmitter.emit('data', Buffer.from(s, 'utf8'));
  }
  exit(code: number | null, signal: NodeJS.Signals | null = null) {
    this.emit('exit', code, signal);
  }
}

function makeManager(opts: { maxEventLogBytes?: number; maxEventLogImageChars?: number; children?: FakeChild[] } = {}) {
  const children = opts.children ?? [new FakeChild()];
  let spawned = 0;
  const spawnFn = vi.fn(
    (_command: string, _args: string[], _options: { cwd: string; env: NodeJS.ProcessEnv }) =>
      (children[Math.min(spawned++, children.length - 1)] as ClaudeChild),
  );
  let nextUuid = 0;
  let nextMessageId = 0;
  const mgr = new ClaudeCodeSessionManager({
    spawnFn,
    defaultCwd: '/work',
    maxEventLogBytes: opts.maxEventLogBytes,
    maxEventLogImageChars: opts.maxEventLogImageChars,
    newSessionId: () => `11111111-2222-3333-4444-00000000000${nextUuid++}`,
    newMessageId: () => `msg-${nextMessageId++}`,
  });
  return { mgr, child: children[0], children, spawnFn };
}

/** Stream events only — the manager also emits synthetic `runhq:*` lifecycle events. */
function streamTypes(events: ClaudeStreamEvent[]): string[] {
  return events.filter((e) => !e.type.startsWith('runhq:')).map((e) => e.type);
}

describe('ClaudeCodeSessionManager', () => {
  it('spawns claude with the stream-json argv and the session cwd', () => {
    const { mgr, spawnFn } = makeManager();
    mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });
    expect(spawnFn).toHaveBeenCalledTimes(1);
    const [bin, args, options] = spawnFn.mock.calls[0];
    expect(bin).toBe('claude');
    expect(args).toEqual(
      expect.arrayContaining([
        '--print',
        '--output-format',
        'stream-json',
        '--input-format',
        'stream-json',
        '--include-partial-messages',
        '--replay-user-messages',
      ]),
    );
    expect(options.cwd).toBe('/proj');
  });

  it('forces subscription auth by stripping ANTHROPIC_API_KEY from child env', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-should-not-leak';
    try {
      const { mgr, spawnFn } = makeManager();
      mgr.createSession('agent-1', { callSource: 'chat' });
      const options = spawnFn.mock.calls[0][2];
      expect(options.env.ANTHROPIC_API_KEY).toBeUndefined();
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it("keeps the project gateway's token the launch passes, but never the server's own", () => {
    process.env.ANTHROPIC_AUTH_TOKEN = 'server-token-should-not-leak';
    try {
      const { mgr, spawnFn } = makeManager();
      mgr.createSession('agent-1', { callSource: 'chat' });
      expect(spawnFn.mock.calls[0][2].env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      mgr.createSession('agent-2', {
        callSource: 'job',
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434', ANTHROPIC_AUTH_TOKEN: 'gateway-token' },
      });
      expect(spawnFn.mock.calls[1][2].env).toMatchObject({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434', ANTHROPIC_AUTH_TOKEN: 'gateway-token' });
    } finally {
      delete process.env.ANTHROPIC_AUTH_TOKEN;
    }
  });

  it('tells the usage ledger what the process is for, over the server\'s own custom headers', () => {
    const saved = process.env.ANTHROPIC_CUSTOM_HEADERS;
    process.env.ANTHROPIC_CUSTOM_HEADERS = 'X-Team: blue';
    try {
      const { mgr, spawnFn } = makeManager();
      mgr.createSession('agent-1', { callSource: 'assistant' });
      expect(spawnFn.mock.calls[0][2].env.ANTHROPIC_CUSTOM_HEADERS).toBe('X-Team: blue\nX-Call-Source: assistant');
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_CUSTOM_HEADERS;
      else process.env.ANTHROPIC_CUSTOM_HEADERS = saved;
    }
  });

  it('parses NDJSON stdout into events, buffers them, and replays on connect', () => {
    const { mgr, child } = makeManager();
    const events: ClaudeStreamEvent[] = [];
    mgr.on('event', (_id, e) => events.push(e));
    const id = mgr.createSession('agent-1', { callSource: 'chat' });

    child.emitEvent({ type: 'system', subtype: 'init', session_id: 'cs-1', model: 'opus' });
    child.emitEvent({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } });

    expect(streamTypes(events)).toEqual(['system', 'assistant']);
    const replay = mgr.getReplay(id);
    expect(streamTypes(replay!.events)).toEqual(['system', 'assistant']);
    expect(replay?.authRequired).toBe(false);
  });

  it('drops the context the CLI injects for itself — a loaded skill\'s body is not a message from the person', () => {
    const { mgr, child } = makeManager();
    const events: ClaudeStreamEvent[] = [];
    mgr.on('event', (_id, e) => events.push(e));
    const id = mgr.createSession('agent-1', { callSource: 'chat' });

    // Verbatim shapes from claude 2.1.267: the Skill call, its result, then
    // the skill's markdown pushed in as a synthetic user message.
    child.emitEvent({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Skill', input: { skill: 'superpowers:brainstorming' } }] } });
    child.emitEvent({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Launching skill: superpowers:brainstorming' }] }, uuid: 'u1', tool_use_result: { success: true, commandName: 'superpowers:brainstorming' } });
    child.emitEvent({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'Base directory for this skill: /root/.claude/plugins/…\n\n# Brainstorming Ideas Into Designs\n…' }] }, uuid: 'u2', isSynthetic: true });

    expect(streamTypes(events)).toEqual(['assistant', 'user']);
    expect(events.find((e) => e.type === 'user')?.uuid).toBe('u1');
    expect(streamTypes(mgr.getReplay(id)!.events)).toEqual(['assistant', 'user']);
  });

  it('stamps every event with when the server saw it, so a renderer can time background work', () => {
    const { mgr, child } = makeManager();
    const events: ClaudeStreamEvent[] = [];
    mgr.on('event', (_id, e) => events.push(e));
    const before = Date.now();
    mgr.createSession('agent-1', { callSource: 'chat' });
    child.emitEvent({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'b1', task_type: 'local_bash', description: 'sleep' }] });
    const stamped = events.find((e) => e.subtype === 'background_tasks_changed')!;
    expect(typeof stamped.runhqAt).toBe('number');
    expect(stamped.runhqAt as number).toBeGreaterThanOrEqual(before);
  });

  it('reassembles events split across stdout chunks', () => {
    const { mgr, child } = makeManager();
    const events: ClaudeStreamEvent[] = [];
    mgr.on('event', (_id, e) => events.push(e));
    mgr.createSession('agent-1', { callSource: 'chat' });

    const line = JSON.stringify({ type: 'assistant', message: { content: [] } });
    child.emitRaw(line.slice(0, 10));
    child.emitRaw(line.slice(10) + '\n');

    expect(streamTypes(events)).toEqual(['assistant']);
  });

  it('skips malformed lines without throwing', () => {
    const { mgr, child } = makeManager();
    const events: ClaudeStreamEvent[] = [];
    mgr.on('event', (_id, e) => events.push(e));
    mgr.createSession('agent-1', { callSource: 'chat' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    child.emitRaw('{not json}\n');
    child.emitEvent({ type: 'result', subtype: 'success' });

    expect(streamTypes(events)).toEqual(['result']);
    warn.mockRestore();
  });

  it('writes a well-formed stream-json user turn to stdin', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    const ok = mgr.write(id, 'hello world');
    expect(ok).toBe(true);
    // The spawn also wrote an `initialize` control request; the turn is the only user message.
    const turns = child.writes.filter((w) => JSON.parse(w).type === 'user');
    expect(turns).toHaveLength(1);
    const parsed = JSON.parse(turns[0]);
    expect(parsed).toEqual({
      type: 'user',
      uuid: 'msg-0',
      message: { role: 'user', content: [{ type: 'text', text: 'hello world' }] },
    });
    expect(turns[0].endsWith('\n')).toBe(true);
  });

  // The CLI queues a message sent mid-turn silently: nothing reaches the
  // stream until the turn reaches a tool boundary and takes it up, when it is
  // echoed (`isReplay`) with the uuid we gave it. Even idle, the echo trails
  // the send by a CLI round trip. So the send is announced here, at once,
  // and the uuid is what lets a renderer pair the announcement with the echo.
  it('announces a sent message at once, under the uuid the CLI will echo it with', () => {
    const { mgr } = makeManager();
    const events: ClaudeStreamEvent[] = [];
    mgr.on('event', (_id, e) => events.push(e));
    const id = mgr.createSession('agent-1', { callSource: 'chat' });

    mgr.write(id, 'hello world');

    const queued = events.filter((e) => e.type === 'runhq:queued');
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      uuid: 'msg-0',
      message: { role: 'user', content: [{ type: 'text', text: 'hello world' }] },
    });
    expect(typeof queued[0].timestamp).toBe('string');
    // A viewer that connects after the send sees it too.
    expect(mgr.getReplay(id)!.events.filter((e) => e.type === 'runhq:queued')).toHaveLength(1);
  });

  // Verbatim from claude 2.1.318: messages still queued when a turn ENDS are
  // taken up together as one turn. Each but the last is echoed alone; the
  // last is echoed with the whole batch as its content (earlier texts get a
  // trailing "\n"). Shown as echoed, the first message appears twice.
  it('keeps each message of a batch the CLI took up together as what was sent under it', () => {
    const { mgr, child } = makeManager();
    const events: ClaudeStreamEvent[] = [];
    mgr.on('event', (_id, e) => events.push(e));
    const id = mgr.createSession('agent-1', { callSource: 'chat' });

    mgr.write(id, 'Write a story.');
    child.emitEvent({ type: 'user', uuid: 'msg-0', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: 'Write a story.' }] } });
    mgr.write(id, 'https://203-0-113-10.sslip.io/#/');
    mgr.write(id, 'this');
    child.emitEvent({ type: 'result', subtype: 'success', is_error: false, result: 'story' });
    child.emitEvent({ type: 'user', uuid: 'msg-1', isReplay: true, message: { role: 'user', content: [{ type: 'text', text: 'https://203-0-113-10.sslip.io/#/' }] } });
    child.emitEvent({
      type: 'user',
      uuid: 'msg-2',
      isReplay: true,
      message: { role: 'user', content: [{ type: 'text', text: 'https://203-0-113-10.sslip.io/#/\n' }, { type: 'text', text: 'this' }] },
    });

    const echoes = (list: ClaudeStreamEvent[]) =>
      list.filter((e) => e.type === 'user' && e.isReplay === true).map((e) => ({ uuid: e.uuid, content: (e.message as { content: unknown }).content }));
    const expected = [
      { uuid: 'msg-0', content: [{ type: 'text', text: 'Write a story.' }] },
      { uuid: 'msg-1', content: [{ type: 'text', text: 'https://203-0-113-10.sslip.io/#/' }] },
      { uuid: 'msg-2', content: [{ type: 'text', text: 'this' }] },
    ];
    expect(echoes(events)).toEqual(expected);
    expect(echoes(mgr.getReplay(id)!.events)).toEqual(expected);
  });

  it('does not announce a message the CLI could not be given', () => {
    const { mgr, child } = makeManager();
    const events: ClaudeStreamEvent[] = [];
    mgr.on('event', (_id, e) => events.push(e));
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    child.exit(0);

    expect(mgr.write(id, 'hello')).toBe(false);
    expect(events.some((e) => e.type === 'runhq:queued')).toBe(false);
  });

  it('classifies an early exit with an auth-hint stderr as auth_required', () => {
    const { mgr, child } = makeManager();
    const events: ClaudeStreamEvent[] = [];
    mgr.on('event', (_id, e) => events.push(e));
    const id = mgr.createSession('agent-1', { callSource: 'chat' });

    child.emitStderr('Please run /login to authenticate.');
    child.exit(1);

    const types = events.map((e) => e.type);
    expect(types).toContain('runhq:auth_required');
    expect(types).toContain('runhq:exited');
    expect(mgr.getReplay(id)?.authRequired).toBe(true);
  });

  it('classifies an early non-zero exit without an auth hint as an error', () => {
    const { mgr, child } = makeManager();
    const events: ClaudeStreamEvent[] = [];
    mgr.on('event', (_id, e) => events.push(e));
    mgr.createSession('agent-1', { callSource: 'chat' });

    child.emitStderr('spawn ENOENT');
    child.exit(127);

    const types = events.map((e) => e.type);
    expect(types).toContain('runhq:error');
    expect(types).not.toContain('runhq:auth_required');
  });

  it('does NOT emit auth_required when the session initialized before exiting', () => {
    const { mgr, child } = makeManager();
    const events: ClaudeStreamEvent[] = [];
    mgr.on('event', (_id, e) => events.push(e));
    mgr.createSession('agent-1', { callSource: 'chat' });

    child.emitEvent({ type: 'system', subtype: 'init', session_id: 'cs-1' });
    child.exit(0);

    const types = events.map((e) => e.type);
    expect(types).not.toContain('runhq:auth_required');
    expect(types).not.toContain('runhq:error');
    expect(types).toContain('runhq:exited');
  });

  it('trims the event log when over the byte budget and marks the trim', () => {
    const { mgr, child } = makeManager({ maxEventLogBytes: 200 });
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    for (let i = 0; i < 50; i++) {
      child.emitEvent({ type: 'assistant', message: { content: [{ type: 'text', text: `chunk-${i}` }] } });
    }
    const replay = mgr.getReplay(id)!;
    // Buffer stayed bounded and the oldest events were dropped behind a marker.
    expect(replay.events[0].type).toBe('runhq:trimmed');
    const totalBytes = replay.events.reduce((n, e) => n + JSON.stringify(e).length, 0);
    expect(totalBytes).toBeLessThan(400);
  });

  it('keeps the conversation when a picture is bigger than the byte budget', () => {
    // A screenshot is far larger than anything anyone typed. Charging it to the
    // conversation budget would evict every message around it — so it is not.
    const { mgr, child } = makeManager({ maxEventLogBytes: 2_000 });
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    child.emitEvent({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'the first thing I asked' }] } });
    child.emitEvent({
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'who is this?' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(50_000) } },
        ],
      },
    });
    const replay = mgr.getReplay(id)!;
    expect(replay.events.some((e) => e.type === 'runhq:trimmed')).toBe(false);
    const texts = JSON.stringify(replay.events);
    expect(texts).toContain('the first thing I asked');
    expect(texts).toContain('A'.repeat(50_000));
  });

  it('gives up the oldest pictures — not their turns — once the image budget is spent', () => {
    const { mgr, child } = makeManager({ maxEventLogImageChars: 15_000 });
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    for (const tag of ['first', 'second', 'third']) {
      child.emitEvent({
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: `look at the ${tag} one` },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(10_000) } },
          ],
        },
      });
    }
    const replay = mgr.getReplay(id)!;
    const images = replay.events
      .flatMap((e) => ((e.message as { content?: unknown[] } | undefined)?.content ?? []) as Record<string, unknown>[])
      .filter((b) => b?.type === 'image');
    expect(images).toHaveLength(3);
    // Every turn survives; the oldest pictures lose only their bytes.
    expect(JSON.stringify(replay.events)).toContain('look at the first one');
    expect(images[0].runhqElided).toEqual({ mediaType: 'image/png', bytes: 7500 });
    expect(images[1].runhqElided).toBeTruthy();
    expect((images[2].source as { data: string }).data).toHaveLength(10_000);
  });

  it('does not buffer the base64 of an image a tool returned', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    child.emitEvent({
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 't1',
            content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(40_000) } }],
          },
        ],
      },
    });
    const replay = mgr.getReplay(id)!;
    expect(JSON.stringify(replay.events)).not.toContain('AAAAAAAAAA');
  });

  it('lists and closes sessions per agent', () => {
    const { mgr } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', label: 'CC' });
    expect(mgr.getSessionsForAgent('agent-1').map((s) => s.id)).toContain(id);
    mgr.close(id, 'test');
    expect(mgr.getSessionsForAgent('agent-1')).toHaveLength(0);
    expect(mgr.getReplay(id)).toBeUndefined();
  });
});

describe('ClaudeCodeSessionManager — conversation continuity', () => {
  const RESUME_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  it('pins a NEW conversation to an id it minted, so the handoff command exists before the first turn', () => {
    const { mgr, spawnFn } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });

    const args = spawnFn.mock.calls[0][1];
    expect(args).toContain('--session-id');
    expect(args[args.indexOf('--session-id') + 1]).toBe('11111111-2222-3333-4444-000000000000');
    expect(args).not.toContain('--resume');

    const session = mgr.getSession(id);
    expect(session?.claudeSessionId).toBe('11111111-2222-3333-4444-000000000000');
    expect(session?.resumed).toBe(false);
  });

  it('resumes an existing conversation instead of minting a new id', () => {
    const { mgr, spawnFn } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj', resumeSessionId: RESUME_ID });

    const args = spawnFn.mock.calls[0][1];
    expect(args).toContain('--resume');
    expect(args[args.indexOf('--resume') + 1]).toBe(RESUME_ID);
    expect(args).not.toContain('--session-id');
    expect(mgr.getSession(id)).toMatchObject({ claudeSessionId: RESUME_ID, resumed: true });
  });

  it('announces the conversation id up front so a late-connecting client can offer the handoff', () => {
    const { mgr } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });

    const replay = mgr.getReplay(id)!;
    expect(replay.events[0]).toMatchObject({
      type: 'runhq:session',
      claudeSessionId: '11111111-2222-3333-4444-000000000000',
      cwd: '/proj',
      resumed: false,
    });
    expect(replay.claudeSessionId).toBe('11111111-2222-3333-4444-000000000000');
    expect(replay.cwd).toBe('/proj');
  });

  it('refuses a second live process on one conversation — two writers would corrupt the transcript', () => {
    const { mgr } = makeManager({ children: [new FakeChild(), new FakeChild()] });
    const first = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj', resumeSessionId: RESUME_ID });

    expect(() => mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj', resumeSessionId: RESUME_ID })).toThrow(
      ClaudeSessionBusyError,
    );
    expect(mgr.liveInstanceFor('/proj', RESUME_ID)).toBe(first);
  });

  it('allows the same conversation id under a different cwd (they are different conversations)', () => {
    const { mgr } = makeManager({ children: [new FakeChild(), new FakeChild()] });
    mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj-a', resumeSessionId: RESUME_ID });
    expect(() => mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj-b', resumeSessionId: RESUME_ID })).not.toThrow();
  });

  it('frees the conversation on close, so a terminal can pick it up', () => {
    const { mgr } = makeManager({ children: [new FakeChild(), new FakeChild()] });
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj', resumeSessionId: RESUME_ID });
    mgr.close(id, 'test');

    expect(mgr.liveInstanceFor('/proj', RESUME_ID)).toBeUndefined();
    expect(() => mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj', resumeSessionId: RESUME_ID })).not.toThrow();
  });

  it('frees the conversation when the process dies on its own', () => {
    const { mgr, child } = makeManager({ children: [new FakeChild(), new FakeChild()] });
    mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj', resumeSessionId: RESUME_ID });
    child.exit(1);

    expect(mgr.liveInstanceFor('/proj', RESUME_ID)).toBeUndefined();
    expect(() => mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj', resumeSessionId: RESUME_ID })).not.toThrow();
  });

  it('follows the CLI when it reports a different session id than we asked for', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });

    child.emitEvent({ type: 'system', subtype: 'init', session_id: 'ffffffff-0000-0000-0000-000000000000' });

    expect(mgr.getSession(id)?.claudeSessionId).toBe('ffffffff-0000-0000-0000-000000000000');
    expect(mgr.liveInstanceFor('/proj', 'ffffffff-0000-0000-0000-000000000000')).toBe(id);
    expect(mgr.liveInstanceFor('/proj', '11111111-2222-3333-4444-000000000000')).toBeUndefined();
    // The client is told, so a stale handoff command is never shown.
    const announcements = mgr.getReplay(id)!.events.filter((e) => e.type === 'runhq:session');
    expect(announcements[announcements.length - 1]).toMatchObject({
      claudeSessionId: 'ffffffff-0000-0000-0000-000000000000',
    });
  });
});

describe('ClaudeCodeSessionManager — interrupt', () => {
  it('cancels the turn over the control channel and leaves the process alive', () => {
    // Signalling the child would end the session; the CLI advertises
    // `interrupt_receipt_v1` precisely so a turn can be cancelled in place.
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    mgr.write(id, 'a long task');
    child.writes.length = 0;

    expect(mgr.interrupt(id)).toBe(true);
    expect(child.killed).toBeNull();
    const parsed = JSON.parse(child.writes[0]);
    expect(parsed).toMatchObject({ type: 'control_request', request: { subtype: 'interrupt' } });
    expect(typeof parsed.request_id).toBe('string');
    expect(child.writes[0].endsWith('\n')).toBe(true);
  });

  it('uses a fresh request id per interrupt', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    mgr.interrupt(id);
    mgr.interrupt(id);
    const ids = child.writes.map((w) => JSON.parse(w)).filter((m) => m.request?.subtype === 'interrupt').map((m) => m.request_id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it('reports failure once the session has exited', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    child.exit(0);
    expect(mgr.interrupt(id)).toBe(false);
  });
});

describe('ClaudeCodeSessionManager — payload hygiene', () => {
  it('drops the multi-kilobyte thinking signature before buffering', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    child.emitEvent({
      type: 'assistant',
      message: { id: 'm1', content: [{ type: 'thinking', thinking: 'hmm', signature: 'x'.repeat(4000) }] },
    });
    const buffered = mgr.getReplay(id)!.events.find((e) => e.type === 'assistant') as unknown as {
      message: { content: Array<Record<string, unknown>> };
    };
    expect(buffered.message.content[0]).toEqual({ type: 'thinking', thinking: 'hmm' });
  });
});

describe('ClaudeCodeSessionManager — seeded conversation history', () => {
  const RESUME_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const HISTORY = [
    { type: 'user', uuid: 'u-1', message: { role: 'user', content: 'what did we decide?' } },
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'We decided X.' }] } },
  ];

  it('replays the conversation so far, then live output, as one ordered stream', () => {
    // `--resume` emits only the new turn, so without this a conversation picked
    // up from a terminal would open as an empty chat.
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj', resumeSessionId: RESUME_ID, seedEvents: HISTORY });
    child.emitEvent({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'and now Y' }] } });

    const events = mgr.getReplay(id)!.events;
    expect(events.map((e) => e.type)).toEqual([
      'runhq:session',
      'user',
      'assistant',
      'runhq:history',
      'runhq:settings',
      'assistant',
    ]);
  });

  it('marks the boundary so the client knows where history stops', () => {
    const { mgr } = makeManager();
    const id = mgr.createSession('agent-1', {
      callSource: 'chat',
      cwd: '/proj',
      resumeSessionId: RESUME_ID,
      seedEvents: HISTORY,
      seedTrimmed: true,
    });
    const marker = mgr.getReplay(id)!.events.find((e) => e.type === 'runhq:history');
    expect(marker).toMatchObject({ type: 'runhq:history', trimmed: true });
  });

  it('still marks the boundary for a conversation that turned out to be empty', () => {
    // Otherwise the client cannot tell "resumed, nothing in it" from "still loading".
    const { mgr } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj', resumeSessionId: RESUME_ID, seedEvents: [] });
    expect(mgr.getReplay(id)!.events.map((e) => e.type)).toEqual(['runhq:session', 'runhq:history', 'runhq:settings']);
  });

  it('numbers where live output starts, so an observer can tell the seeded history from it', () => {
    const { mgr, child } = makeManager();
    const seen: Array<{ type: string; live: boolean | null }> = [];
    mgr.on('event', (instanceId: string, event: { type: string; runhqSeq: number }) => {
      const from = mgr.getSession(instanceId)?.liveFromSeq ?? null;
      seen.push({ type: event.type, live: from === null ? null : event.runhqSeq >= from });
    });
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj', resumeSessionId: RESUME_ID, seedEvents: HISTORY });
    child.emitEvent({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'and now Y' }] } });
    // Every seeded event (and the marker) was emitted before the boundary was set.
    expect(seen.slice(0, 4).map((e) => e.live)).toEqual([null, null, null, null]);
    expect(seen[seen.length - 1]).toEqual({ type: 'assistant', live: true });
    expect(mgr.getSession(id)?.liveFromSeq).toBe(4);
  });

  it('emits no history marker for a brand new conversation', () => {
    const { mgr } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });
    expect(mgr.getReplay(id)!.events.map((e) => e.type)).toEqual(['runhq:session', 'runhq:settings']);
  });

  it('keeps the seeded history inside the replay budget', () => {
    const { mgr } = makeManager({ maxEventLogBytes: 500 });
    const bulky = Array.from({ length: 40 }, (_, i) => ({
      type: 'user',
      uuid: `u-${i}`,
      message: { role: 'user', content: `message ${i} ${'x'.repeat(100)}` },
    }));
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj', resumeSessionId: RESUME_ID, seedEvents: bulky });

    const events = mgr.getReplay(id)!.events;
    expect(events[0].type).toBe('runhq:trimmed');
    const bytes = events.reduce((n, e) => n + JSON.stringify(e).length, 0);
    expect(bytes).toBeLessThan(1000);
  });

  it('reads newest page first when asked, and the pages before it rebuild the whole replay', () => {
    const { mgr, child } = makeManager();
    const long = Array.from({ length: 300 }, (_, i) => (i % 2 === 0
      ? { type: 'user', uuid: `u-${i}`, message: { role: 'user', content: `question ${i} ${'q'.repeat(2000)}` } }
      : { type: 'assistant', message: { id: `m-${i}`, content: [{ type: 'text', text: `answer ${i} ${'a'.repeat(2000)}` }] } }));
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj', resumeSessionId: RESUME_ID, seedEvents: long });
    child.emitEvent({ type: 'assistant', message: { id: 'live', content: [{ type: 'text', text: 'and now live' }] } });
    const whole = mgr.getReplay(id)!;
    expect(whole.earlier).toBeNull();

    const tail = mgr.getReplay(id, { maxBytes: 20_000 })!;
    expect(tail.events.length).toBeLessThan(whole.events.length / 5);
    expect(tail.events.at(-1)).toEqual(whole.events.at(-1));
    expect(tail.earlier).toBe(tail.events[0].runhqSeq);

    const pages = [tail.events];
    let before = tail.earlier;
    while (before !== null) {
      const page = mgr.getHistory(id, before, 100_000)!;
      pages.unshift(page.events);
      before = page.earlier;
    }
    expect(pages.flat()).toEqual(whole.events);
    expect(mgr.getHistory('nope', 5, 100_000)).toBeUndefined();
  });
});

describe('ClaudeCodeSessionManager — closing hands the conversation over cleanly', () => {
  const RESUME_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  it('frees the conversation synchronously but resolves only once the process is gone', async () => {
    // SIGTERM is asynchronous. A handoff that answered before the process
    // exited would let a terminal's `claude --resume` start while the old
    // process still held the transcript open.
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj', resumeSessionId: RESUME_ID });

    const closed = mgr.close(id, 'test');
    // Bookkeeping is immediate.
    expect(mgr.liveInstanceFor('/proj', RESUME_ID)).toBeUndefined();
    expect(child.killed).toBe('SIGTERM');

    let settled = false;
    void closed.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    child.exit(0);
    await closed;
    expect(settled).toBe(true);
  });

  it('does not wait forever on a child that ignores SIGTERM', async () => {
    vi.useFakeTimers();
    try {
      const { mgr, child } = makeManager();
      const id = mgr.createSession('agent-1', { callSource: 'chat' });
      const closed = mgr.close(id, 'test', 50);
      await vi.advanceTimersByTimeAsync(60);
      await closed;
      expect(child.killed).toBe('SIGKILL');
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves immediately for a session whose process already died', async () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    child.exit(1);
    await mgr.close(id, 'test');
    expect(mgr.getSession(id)).toBeUndefined();
  });

  it('is a no-op for an unknown instance', async () => {
    const { mgr } = makeManager();
    await expect(mgr.close('claude-nope', 'test')).resolves.toBeUndefined();
  });
});

describe('ClaudeCodeSessionManager — event sequencing', () => {
  it('stamps every event with a per-session sequence, replay and live alike', () => {
    // A client subscribes BEFORE asking for the replay (or it loses whatever
    // streams during the round trip), so an event emitted in that window
    // arrives twice. The sequence is how the client applies it once.
    const { mgr, child } = makeManager();
    const live: ClaudeStreamEvent[] = [];
    mgr.on('event', (_id, e) => live.push(e));
    const id = mgr.createSession('agent-1', { callSource: 'chat' });

    child.emitEvent({ type: 'assistant', message: { id: 'm1', content: [] } });
    child.emitEvent({ type: 'result', subtype: 'success' });

    const replay = mgr.getReplay(id)!.events;
    const seqs = replay.map((e) => e.runhqSeq);
    expect(seqs).toEqual(seqs.map((_, i) => i));
    expect(seqs.length).toBeGreaterThanOrEqual(3);
    // The live stream carries the same numbering, so the two can be reconciled.
    expect(live.map((e) => e.runhqSeq)).toEqual(seqs);
  });

  it('numbers each session independently', () => {
    const { mgr, children } = makeManager({ children: [new FakeChild(), new FakeChild()] });
    const a = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/a' });
    const b = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/b' });
    children[1].emitEvent({ type: 'result', subtype: 'success' });

    expect(mgr.getReplay(a)!.events.map((e) => e.runhqSeq)).toEqual([0, 1]);
    expect(mgr.getReplay(b)!.events.map((e) => e.runhqSeq)).toEqual([0, 1, 2]);
  });
});

describe('ClaudeCodeSessionManager — one huge event cannot eat the replay', () => {
  it('buffers a bounded copy while streaming the faithful one', () => {
    // The ring always keeps the newest event, so an uncapped one would evict
    // the whole conversation and then be replayed in full to the next client.
    const { mgr, child } = makeManager();
    const live: ClaudeStreamEvent[] = [];
    mgr.on('event', (_id, e) => live.push(e));
    const id = mgr.createSession('agent-1', { callSource: 'chat' });

    const huge = 'x'.repeat(200_000);
    child.emitEvent({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: huge }] },
    });

    const buffered = mgr.getReplay(id)!.events.find((e) => e.type === 'user') as unknown as {
      message: { content: Array<{ content: string }> };
    };
    expect(buffered.message.content[0].content.length).toBeLessThan(huge.length);

    // What went out live is untouched — only the replay copy is bounded.
    const streamed = live.find((e) => e.type === 'user') as unknown as {
      message: { content: Array<{ content: string }> };
    };
    expect(streamed.message.content[0].content).toBe(huge);
  });
});

// ---------------------------------------------------------------------------
// Mirrors and take-over support
// ---------------------------------------------------------------------------

import { EventEmitter as NodeEmitter } from 'events';
import type { TranscriptFollower } from './ClaudeCodeSessionManager.js';

class FakeFollower extends NodeEmitter implements TranscriptFollower {
  started = false;
  stopped = false;
  constructor(readonly file: string, readonly startOffset: number) {
    super();
  }
  start() {
    this.started = true;
  }
  stop() {
    this.stopped = true;
  }
}

const SID_M = '0e000016-0000-4000-8000-000000000000';

function mirrorManager() {
  const followers: FakeFollower[] = [];
  const mgr = new ClaudeCodeSessionManager({
    spawnFn: () => new FakeChild(),
    defaultCwd: '/work',
    followerFactory: (file, startOffset) => {
      const f = new FakeFollower(file, startOffset);
      followers.push(f);
      return f;
    },
  });
  return { mgr, followers };
}

describe('ClaudeCodeSessionManager mirrors', () => {
  it('seeds the history, announces itself as a mirror bound to its terminal, and follows the file from the seed offset', () => {
    const { mgr, followers } = mirrorManager();
    const id = mgr.createMirror('agent-1', {
      cwd: '/w',
      claudeSessionId: SID_M,
      terminalId: 'terminal-7',
      transcriptFile: '/home/x/.claude/projects/-w/' + SID_M + '.jsonl',
      seedEvents: [{ type: 'user', message: { role: 'user', content: 'hello' } }],
      seedTrimmed: false,
      inFlight: true,
      seedOffset: 1234,
    });
    expect(followers).toHaveLength(1);
    expect(followers[0].startOffset).toBe(1234);
    expect(followers[0].started).toBe(true);

    const replay = mgr.getReplay(id)!;
    expect(replay.kind).toBe('mirror');
    expect(replay.terminalId).toBe('terminal-7');
    expect(replay.events.map((e) => e.type)).toEqual(['runhq:session', 'user', 'runhq:history']);
    expect(replay.events[0]).toMatchObject({ kind: 'mirror', terminalId: 'terminal-7', claudeSessionId: SID_M });
    expect(replay.events[2]).toMatchObject({ type: 'runhq:history', inFlight: true });
    expect(mgr.getSession(id)).toMatchObject({ kind: 'mirror', terminalId: 'terminal-7', claudeSessionId: SID_M });
  });

  it('emits each appended transcript record as the event a live process would have produced', () => {
    const { mgr, followers } = mirrorManager();
    const id = mgr.createMirror('agent-1', {
      cwd: '/w', claudeSessionId: SID_M, terminalId: 't', transcriptFile: '/f', seedEvents: [], seedTrimmed: false, inFlight: false, seedOffset: 0,
    });
    const live: ClaudeStreamEvent[] = [];
    mgr.on('event', (instanceId: string, event: ClaudeStreamEvent) => {
      if (instanceId === id) live.push(event);
    });
    followers[0].emit('records', [
      { type: 'assistant', uuid: 'a1', message: { role: 'assistant', id: 'm1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } },
      { type: 'file-history-snapshot', snapshot: {} }, // bookkeeping, dropped
      { type: 'user', uuid: 'u1', isMeta: true, message: { role: 'user', content: 'injected' } }, // meta, dropped
    ]);
    expect(live.map((e) => e.type)).toEqual(['assistant']);
    expect((live[0].message as { stop_reason: string }).stop_reason).toBe('end_turn');
    // and it is in the replay for the next client
    expect(mgr.getReplay(id)!.events.filter((e) => e.type === 'assistant')).toHaveLength(1);
  });

  it('holds no lock — a real process can still attach to the conversation — and refuses input', () => {
    const { mgr } = mirrorManager();
    const id = mgr.createMirror('agent-1', {
      cwd: '/w', claudeSessionId: SID_M, terminalId: 't', transcriptFile: '/f', seedEvents: [], seedTrimmed: false, inFlight: false, seedOffset: 0,
    });
    expect(mgr.liveInstanceFor('/w', SID_M)).toBeUndefined();
    expect(mgr.write(id, 'hello')).toBe(false);
    expect(mgr.interrupt(id)).toBe(false);
    expect(mgr.mirrorsOf('/w', SID_M)).toEqual([id]);
    expect(() => mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w', resumeSessionId: SID_M })).not.toThrow();
  });

  it('stops following when closed', async () => {
    const { mgr, followers } = mirrorManager();
    const id = mgr.createMirror('agent-1', {
      cwd: '/w', claudeSessionId: SID_M, terminalId: 't', transcriptFile: '/f', seedEvents: [], seedTrimmed: false, inFlight: false, seedOffset: 0,
    });
    await mgr.close(id, 'test');
    expect(followers[0].stopped).toBe(true);
    expect(mgr.getSession(id)).toBeUndefined();
    // A late read from the follower must not resurrect the session.
    followers[0].emit('records', [{ type: 'user', message: { role: 'user', content: 'late' } }]);
    expect(mgr.getReplay(id)).toBeUndefined();
  });
});

describe('ClaudeCodeSessionManager pinned ids', () => {
  it('starts a NEW conversation under a caller-chosen id with --session-id, not --resume', () => {
    const { mgr, spawnFn } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w', sessionId: SID_M, terminalId: 'terminal-3' });
    const args = spawnFn.mock.calls[0][1];
    expect(args).toContain('--session-id');
    expect(args).toContain(SID_M);
    expect(args).not.toContain('--resume');
    expect(mgr.getSession(id)).toMatchObject({ claudeSessionId: SID_M, resumed: false, kind: 'process', terminalId: 'terminal-3' });
    expect(mgr.getReplay(id)!.events[0]).toMatchObject({ type: 'runhq:session', kind: 'process', terminalId: 'terminal-3' });
    expect(mgr.liveInstanceFor('/w', SID_M)).toBe(id);
  });
});

// ---------------------------------------------------------------------------
// Live settings: initialize, set_permission_mode, set_model, effort at spawn
// ---------------------------------------------------------------------------

/** A child that answers control requests the way claude 2.1.263 does. */
class ControlChild extends FakeChild {
  answers: Array<(request: { request_id: string; request: Record<string, unknown> }) => object | null> = [];
  constructor() {
    super();
    const original = this.stdin.write;
    this.stdin = {
      write: (chunk: string) => {
        original(chunk);
        const msg = JSON.parse(chunk) as { type: string; request_id?: string; request?: Record<string, unknown> };
        if (msg.type === 'control_request' && msg.request_id && msg.request) {
          const handler = this.answers.shift();
          const reply = handler ? handler({ request_id: msg.request_id, request: msg.request }) : { subtype: 'success', request_id: msg.request_id };
          if (reply) setTimeout(() => this.emitEvent({ type: 'control_response', response: reply }), 0);
        }
        return true;
      },
    };
  }
}

const tick = () => new Promise((r) => setTimeout(r, 5));
/** Wait for a condition the CLI's (fake, async) answers bring about, rather than guessing a delay. */
async function until(test: () => boolean, ms = 1000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!test()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await tick();
  }
}

describe('ClaudeCodeSessionManager settings', () => {
  it('asks the CLI to initialize and announces its model list and permission mode', async () => {
    const child = new ControlChild();
    child.answers.push(({ request_id, request }) => {
      expect(request.subtype).toBe('initialize');
      return { subtype: 'success', request_id, response: { models: [{ value: 'sonnet', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet', description: 'Efficient' }], current_permission_mode: 'default' } };
    });
    const { mgr } = makeManager({ children: [child] });
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w', effort: 'high' });
    await tick();
    const settings = mgr.getSettings(id)!;
    expect(settings).toEqual({ model: null, permissionMode: 'default', effort: 'high', models: [{ value: 'sonnet', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet', description: 'Efficient' }] });
    const events = mgr.getReplay(id)!.events;
    expect(events.filter((e) => e.type === 'runhq:settings').at(-1)).toMatchObject({ permissionMode: 'default', effort: 'high' });
    // The 30KB initialize payload is consumed, not replayed.
    expect(events.some((e) => e.type === 'control_response')).toBe(false);
  });

  it('asks for prompt suggestions in initialize only when the caller has a person to offer them to', async () => {
    const asked = new ControlChild();
    const headless = new ControlChild();
    const { mgr } = makeManager({ children: [asked, headless] });
    mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w', promptSuggestions: true });
    mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w2' });
    const initialize = (c: ControlChild) => c.writes.map((w) => JSON.parse(w)).find((m) => m.request?.subtype === 'initialize')?.request;
    await until(() => !!initialize(asked) && !!initialize(headless));
    expect(initialize(asked)).toEqual({ subtype: 'initialize', promptSuggestions: true });
    expect(initialize(headless)).toEqual({ subtype: 'initialize' });
  });

  it("offers a newer CLI's models to a conversation started on the old one, marked to restart", async () => {
    const OLD = [{ value: 'fable', resolvedModel: 'claude-fable-5-1', displayName: 'Fable', description: 'Fable 5.1' }];
    const NEW = [{ value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable', description: 'Fable 5.2' }];
    const before = new ControlChild();
    before.answers.push(({ request_id }) => ({ subtype: 'success', request_id, response: { models: OLD, current_permission_mode: 'default' } }));
    const after = new ControlChild();
    after.answers.push(({ request_id }) => ({ subtype: 'success', request_id, response: { models: NEW, current_permission_mode: 'default' } }));
    const { mgr } = makeManager({ children: [before, after] });
    const oldId = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w' });
    await until(() => mgr.getSettings(oldId)!.models.length === 1);

    mgr.modelsChanged(NEW);
    expect(mgr.getSettings(oldId)).toMatchObject({ models: NEW, modelsNeedRestart: true });
    expect(mgr.getReplay(oldId)!.events.filter((e) => e.type === 'runhq:settings').at(-1)).toMatchObject({ models: NEW, modelsNeedRestart: true });

    // A conversation started on the new CLI changes models live, as before.
    const newId = mgr.createSession('agent-2', { callSource: 'chat', cwd: '/w2' });
    await until(() => mgr.getSettings(newId)!.models.length === 1);
    expect(mgr.getSettings(newId)!.models).toEqual(NEW);
    expect(mgr.getSettings(newId)!.modelsNeedRestart).toBeUndefined();
  });

  it('ignores an update that reports no models', async () => {
    const child = new ControlChild();
    child.answers.push(({ request_id }) => ({ subtype: 'success', request_id, response: { models: [{ value: 'a', resolvedModel: 'a', displayName: 'A', description: '' }], current_permission_mode: 'default' } }));
    const { mgr } = makeManager({ children: [child] });
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w' });
    await until(() => mgr.getSettings(id)!.models.length === 1);
    mgr.modelsChanged([]);
    expect(mgr.getSettings(id)!.modelsNeedRestart).toBeUndefined();
  });

  it('reads the effort the CLI resolved (a settings.json effortLevel, say) when none was passed at spawn', async () => {
    // No --effort: the CLI runs at whatever its settings/model default say,
    // and only `get_settings` → applied.effort reports which (2.1.268).
    const child = new ControlChild();
    child.answers.push(({ request_id, request }) => {
      expect(request.subtype).toBe('initialize');
      return { subtype: 'success', request_id, response: { models: [], current_permission_mode: 'default' } };
    });
    child.answers.push(({ request_id, request }) => {
      expect(request).toEqual({ subtype: 'get_settings' });
      return { subtype: 'success', request_id, response: { effective: { effortLevel: 'high' }, applied: { model: 'claude-opus-5[1m]', effort: 'high', advisor: null, ultracode: false } } };
    });
    const { mgr } = makeManager({ children: [child] });
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w' });
    await until(() => mgr.getSettings(id)!.effort === 'high');
    const events = mgr.getReplay(id)!.events;
    expect(events.filter((e) => e.type === 'runhq:settings').at(-1)).toMatchObject({ permissionMode: 'default', effort: 'high' });
  });

  it('re-reads the effort after a model change — a model without effort reports none', async () => {
    const child = new ControlChild();
    child.answers.push(({ request_id }) => ({ subtype: 'success', request_id, response: { models: [], current_permission_mode: 'default' } }));
    child.answers.push(({ request_id }) => ({ subtype: 'success', request_id, response: { applied: { model: 'claude-opus-5[1m]', effort: 'high' } } }));
    const { mgr } = makeManager({ children: [child] });
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w' });
    await until(() => mgr.getSettings(id)!.effort === 'high');

    const live: ClaudeStreamEvent[] = [];
    mgr.on('event', (i: string, e: ClaudeStreamEvent) => { if (i === id && e.type === 'runhq:settings') live.push(e); });
    child.answers.push(({ request_id, request }) => {
      expect(request).toEqual({ subtype: 'set_model', model: 'haiku' });
      return { subtype: 'success', request_id };
    });
    child.answers.push(({ request_id, request }) => {
      expect(request).toEqual({ subtype: 'get_settings' });
      return { subtype: 'success', request_id, response: { applied: { model: 'claude-haiku-4-5-20251001', effort: null } } };
    });
    expect(await mgr.setModel(id, 'haiku')).toMatchObject({ model: 'haiku', effort: null });

    child.answers.push(({ request_id }) => ({ subtype: 'success', request_id }));
    child.answers.push(({ request_id }) => ({ subtype: 'success', request_id, response: { applied: { model: 'claude-sonnet-5', effort: 'high' } } }));
    expect(await mgr.setModel(id, 'sonnet')).toMatchObject({ model: 'sonnet', effort: 'high' });
    // One announcement per change, carrying model and effort together.
    expect(live.map((e) => [e.model, e.effort])).toEqual([['haiku', null], ['sonnet', 'high']]);
  });

  it('keeps the spawn-time effort when the CLI cannot report one (an older binary)', async () => {
    const child = new ControlChild();
    child.answers.push(({ request_id }) => ({ subtype: 'success', request_id, response: { models: [], current_permission_mode: 'default' } }));
    child.answers.push(({ request_id }) => ({ subtype: 'error', request_id, error: 'Unsupported control request subtype: get_settings' }));
    const { mgr } = makeManager({ children: [child] });
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w', effort: 'max' });
    await until(() => child.answers.length === 0);
    await tick();
    expect(mgr.getSettings(id)!.effort).toBe('max');
    // A malformed answer is not a level either.
    child.answers.push(({ request_id }) => ({ subtype: 'success', request_id }));
    child.answers.push(({ request_id }) => ({ subtype: 'success', request_id, response: { applied: { effort: 'ultracode' } } }));
    expect((await mgr.setModel(id, 'sonnet')).effort).toBe('max');
  });

  it('passes --effort at spawn — the one setting that cannot move live', () => {
    const { mgr, spawnFn } = makeManager({ children: [new ControlChild()] });
    mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w', effort: 'max', permissionMode: 'plan', model: 'opus' });
    expect(spawnFn.mock.calls[0][1]).toEqual(expect.arrayContaining(['--effort', 'max', '--permission-mode', 'plan', '--model', 'opus']));
  });

  it('a relaunch that names no effort continues at the one the conversation was last launched with', () => {
    // Picking High in the chat re-attaches with `--effort high`; the next
    // Restart / re-open after a server restart names none and used to come
    // back at the CLI's default.
    const settingsLedger = new MemoryConversationSettingsLedger();
    const children = [new ControlChild(), new ControlChild(), new ControlChild(), new ControlChild()];
    let spawned = 0;
    const spawnFn = vi.fn((_c: string, _a: string[]) => children[spawned++] as ClaudeChild);
    const mgr = new ClaudeCodeSessionManager({ spawnFn, defaultCwd: '/w', settingsLedger, newSessionId: () => SID_M });

    // A fresh conversation launched with no flag records nothing.
    const fresh = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w' });
    expect(settingsLedger.get(SID_M)).toEqual({ model: null, effort: null });
    children[0].exit(0);
    void mgr.close(fresh, 'test');

    const picked = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w', resumeSessionId: SID_M, effort: 'high' });
    children[1].exit(0);
    void mgr.close(picked, 'test');

    const relaunched = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w', resumeSessionId: SID_M });
    expect(spawnFn.mock.calls[2][1]).toEqual(expect.arrayContaining(['--resume', SID_M, '--effort', 'high']));
    // It is the launch effort too, so a hand-off to the terminal carries it on.
    expect(mgr.getSession(relaunched)?.launchEffort).toBe('high');
    children[2].exit(0);
    void mgr.close(relaunched, 'test');

    // A brand-new conversation is not anyone's continuation.
    mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w', sessionId: '99999999-0000-0000-0000-000000000000' });
    expect(spawnFn.mock.calls[3][1]).not.toContain('--effort');
  });

  it('a relaunch that names no model continues on the one the person last chose — at launch or live', async () => {
    // Restart, Continue and a rewind relaunch with no `--model`. The CLI's
    // resume restores the model of the transcript's last answer, so a model
    // picked live and not yet answered on (or one picked after the point a
    // rewind goes back to) was silently dropped.
    const settingsLedger = new MemoryConversationSettingsLedger();
    const children = [new ControlChild(), new ControlChild(), new ControlChild(), new ControlChild(), new ControlChild()];
    let spawned = 0;
    const spawnFn = vi.fn((_c: string, _a: string[]) => children[spawned++] as ClaudeChild);
    const mgr = new ClaudeCodeSessionManager({ spawnFn, defaultCwd: '/w', settingsLedger, newSessionId: () => SID_M });

    // Chosen when the conversation was started.
    const created = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w', model: 'haiku' });
    children[0].exit(0);
    void mgr.close(created, 'test');
    const restarted = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w', resumeSessionId: SID_M });
    expect(spawnFn.mock.calls[1][1]).toEqual(expect.arrayContaining(['--resume', SID_M, '--model', 'haiku']));
    expect(mgr.getSettings(restarted)?.model).toBe('haiku');

    // Chosen live: the next relaunch continues on it, effort untouched.
    await mgr.setModel(restarted, 'sonnet');
    children[1].exit(0);
    void mgr.close(restarted, 'test');
    const continued = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w', resumeSessionId: SID_M, effort: 'low' });
    expect(spawnFn.mock.calls[2][1]).toEqual(expect.arrayContaining(['--model', 'sonnet', '--effort', 'low']));
    expect(settingsLedger.get(SID_M)).toEqual({ model: 'sonnet', effort: 'low' });

    // A switch the CLI refused is no choice to come back on.
    children[2].answers.push(({ request_id }) => ({ subtype: 'error', request_id, error: 'Unknown model' }));
    await expect(mgr.setModel(continued, 'nonsense')).rejects.toThrow('Unknown model');
    expect(settingsLedger.get(SID_M).model).toBe('sonnet');
    children[2].exit(0);
    void mgr.close(continued, 'test');

    // A model named at relaunch wins, and is the one to continue on.
    mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w', resumeSessionId: SID_M, model: 'opus' });
    expect(spawnFn.mock.calls[3][1]).toEqual(expect.arrayContaining(['--model', 'opus']));
    expect(settingsLedger.get(SID_M).model).toBe('opus');

    // A brand-new conversation is not anyone's continuation.
    mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w', sessionId: '99999999-0000-0000-0000-000000000000' });
    expect(spawnFn.mock.calls[4][1]).not.toContain('--model');
  });

  it('changes the permission mode and model live, and tells every client', async () => {
    const child = new ControlChild();
    const { mgr } = makeManager({ children: [child] });
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w' });
    await tick();
    child.answers.push(({ request_id, request }) => {
      expect(request).toEqual({ subtype: 'set_permission_mode', mode: 'acceptEdits' });
      return { subtype: 'success', request_id, response: { mode: 'acceptEdits' } };
    });
    child.answers.push(({ request_id, request }) => {
      expect(request).toEqual({ subtype: 'set_model', model: 'sonnet' });
      return { subtype: 'success', request_id };
    });
    const live: ClaudeStreamEvent[] = [];
    mgr.on('event', (i: string, e: ClaudeStreamEvent) => { if (i === id && e.type === 'runhq:settings') live.push(e); });

    expect((await mgr.setPermissionMode(id, 'acceptEdits')).permissionMode).toBe('acceptEdits');
    expect((await mgr.setModel(id, 'sonnet')).model).toBe('sonnet');
    expect(live.map((e) => [e.permissionMode, e.model])).toEqual([['acceptEdits', null], ['acceptEdits', 'sonnet']]);
  });

  it('records the mode each process runs in — at spawn, and on every live change the transcript will not see', async () => {
    const recorded = new Map<string, { mode: string; setAt: number }>();
    const modeLedger = {
      get: (id: string) => recorded.get(id) ?? null,
      record: (id: string, mode: string, setAt: number) => void recorded.set(id, { mode, setAt }),
      forget: (id: string) => void recorded.delete(id),
    };
    const child = new ControlChild();
    child.answers.push(({ request_id }) => ({ subtype: 'success', request_id, response: { models: [], current_permission_mode: 'bypassPermissions' } }));
    const mgr = new ClaudeCodeSessionManager({ spawnFn: () => child as ClaudeChild, defaultCwd: '/w', modeLedger, newSessionId: () => 'conv-1' });
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w', permissionMode: 'bypassPermissions' });
    expect(mgr.recordedPermissionMode('conv-1')?.mode).toBe('bypassPermissions');
    await tick();
    const spawnedAt = mgr.recordedPermissionMode('conv-1')!.setAt;

    child.answers.push(({ request_id }) => ({ subtype: 'success', request_id }));
    await new Promise((r) => setTimeout(r, 2));
    await mgr.setPermissionMode(id, 'default');
    const after = mgr.recordedPermissionMode('conv-1')!;
    expect(after.mode).toBe('default');
    expect(after.setAt).toBeGreaterThan(spawnedAt);

    mgr.forgetPermissionMode('conv-1');
    expect(mgr.recordedPermissionMode('conv-1')).toBeNull();
  });

  it('surfaces the CLI\'s refusal instead of pretending the change took', async () => {
    const child = new ControlChild();
    const { mgr } = makeManager({ children: [child] });
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w' });
    await tick();
    child.answers.push(({ request_id }) => ({ subtype: 'error', request_id, error: 'Unsupported control request subtype: set_effort' }));
    await expect(mgr.control(id, { subtype: 'set_effort', effort: 'low' })).rejects.toThrow(/Unsupported control request/);
    expect(mgr.getSettings(id)!.effort).toBeNull();
  });

  it('follows a mode change the CLI reports on its own (a status line)', async () => {
    const child = new ControlChild();
    const { mgr } = makeManager({ children: [child] });
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w' });
    await tick();
    child.emitEvent({ type: 'system', subtype: 'status', permissionMode: 'plan', session_id: 'x' });
    expect(mgr.getSettings(id)!.permissionMode).toBe('plan');
  });

  it('refuses settings changes on a mirror and fails pending requests when the process exits', async () => {
    const child = new ControlChild();
    const { mgr } = makeManager({ children: [child] });
    const mirror = mgr.createMirror('agent-1', { cwd: '/w', claudeSessionId: SID_M, terminalId: 't', transcriptFile: '/f', seedEvents: [], seedTrimmed: false, inFlight: false, seedOffset: 0 });
    await expect(mgr.setModel(mirror, 'sonnet')).rejects.toThrow(/not a live process/);

    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w' });
    await tick();
    child.answers.push(() => null); // never answers
    const pending = mgr.control(id, { subtype: 'set_model', model: 'x' });
    child.exit(1);
    await expect(pending).rejects.toThrow(/exited/);
  });

  it('sends image blocks as a user turn', () => {
    const child = new ControlChild();
    const { mgr } = makeManager({ children: [child] });
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w' });
    mgr.write(id, [{ type: 'text', text: 'what is this' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }]);
    const turn = child.writes.map((w) => JSON.parse(w) as { type: string; message?: { content: unknown[] } }).find((m) => m.type === 'user')!;
    expect(turn.message!.content).toHaveLength(2);
    expect(turn.message!.content[1]).toMatchObject({ type: 'image' });
  });
});

/**
 * ↑ in the composer takes a queued message back, as it does in the terminal.
 * The CLI holds a message sent mid-turn in its own command queue and, asked
 * with `cancel_async_message`, drops it and answers `cancelled: true` — or
 * `false` once a turn has taken it up (measured on 2.1.300).
 */
describe('ClaudeCodeSessionManager — withdrawing a queued message', () => {
  async function running() {
    const child = new ControlChild();
    const { mgr } = makeManager({ children: [child] });
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w' });
    await tick();
    mgr.write(id, 'a long task');
    mgr.write(id, 'and then this');
    child.writes.length = 0;
    return { mgr, child, id };
  }

  it('asks the CLI to cancel it by the uuid it was sent under, and announces the withdrawal', async () => {
    const { mgr, child, id } = await running();
    child.answers.push(({ request_id, request }) => {
      expect(request).toEqual({ subtype: 'cancel_async_message', message_uuid: 'msg-1' });
      return { subtype: 'success', request_id, response: { cancelled: true } };
    });
    expect(await mgr.withdraw(id, 'msg-1')).toBe(true);
    expect(mgr.getReplay(id)!.events.at(-1)).toMatchObject({ type: 'runhq:withdrawn', uuid: 'msg-1' });
  });

  it('reports a message the CLI already took up as not withdrawn, and announces nothing', async () => {
    const { mgr, child, id } = await running();
    child.answers.push(({ request_id }) => ({ subtype: 'success', request_id, response: { cancelled: false } }));
    expect(await mgr.withdraw(id, 'msg-1')).toBe(false);
    expect(mgr.getReplay(id)!.events.some((e) => e.type === 'runhq:withdrawn')).toBe(false);
  });

  it('cannot withdraw from an exited process or an unknown session', async () => {
    const { mgr, child, id } = await running();
    child.exit(0);
    expect(await mgr.withdraw(id, 'msg-1')).toBe(false);
    expect(await mgr.withdraw('nope', 'msg-1')).toBe(false);
  });
});

/**
 * The CLI's interactive question. It reaches us as an inbound `can_use_tool`
 * control request and the turn is blocked until a `control_response` answers
 * it — see claudeSessions/questionAsk.ts for what the CLI actually does.
 */
describe('ClaudeCodeSessionManager — interactive questions', () => {
  const QUESTION_INPUT = {
    questions: [
      {
        question: 'What is your favourite colour?',
        header: 'Colour',
        options: [{ label: 'Blue', description: 'Cool' }, { label: 'Red', description: 'Warm' }],
        multiSelect: false,
      },
    ],
  };

  function askQuestion(child: FakeChild, toolUseId = 'toolu_q1', requestId = 'req-1') {
    child.emitEvent({
      type: 'control_request',
      request_id: requestId,
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        input: QUESTION_INPUT,
        tool_use_id: toolUseId,
        requires_user_interaction: true,
      },
    });
  }

  /** The last control_response written to the CLI's stdin, parsed. */
  function lastResponse(child: FakeChild): any {
    const lines = child.writes.map((w) => JSON.parse(w)).filter((m) => m.type === 'control_response');
    return lines[lines.length - 1];
  }

  it('passes the CLI the flag that makes the question tool available at all', () => {
    const { mgr, spawnFn } = makeManager();
    mgr.createSession('agent-1', { callSource: 'chat' });
    const args = spawnFn.mock.calls[0][1];
    expect(args).toEqual(expect.arrayContaining(['--permission-prompt-tool', 'stdio']));
  });

  it('announces a question as runhq:ask and never leaks the raw control_request', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    askQuestion(child);

    const events = mgr.getReplay(id)!.events;
    expect(events.some((e) => e.type === 'control_request')).toBe(false);
    expect(events.find((e) => e.type === 'runhq:ask')).toMatchObject({
      toolUseId: 'toolu_q1',
      toolName: 'AskUserQuestion',
    });
    expect(mgr.hasPendingAsk(id)).toBe(true);
  });

  it('answers with the chosen labels merged into the tool input', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    askQuestion(child);

    expect(mgr.answerAsk(id, 'toolu_q1', { answers: { 'What is your favourite colour?': ['Blue'] } })).toBe(true);
    const response = lastResponse(child);
    expect(response.response.request_id).toBe('req-1');
    expect(response.response.response).toEqual({
      behavior: 'allow',
      updatedInput: { ...QUESTION_INPUT, answers: { 'What is your favourite colour?': ['Blue'] } },
    });
    expect(mgr.hasPendingAsk(id)).toBe(false);
    // An answer is announced by the conversation — the CLI's own tool_result —
    // not by a synthetic event that would land a beat earlier and make the
    // question read as abandoned in between.
    expect(mgr.getReplay(id)!.events.some((e) => e.type === 'runhq:ask_resolved')).toBe(false);
  });

  it('answers the only open question when the caller does not name one', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    askQuestion(child);
    expect(mgr.answerAsk(id, null, { response: 'you pick' })).toBe(true);
    expect(lastResponse(child).response.response.updatedInput.response).toBe('you pick');
  });

  it('refuses to guess which question an unnamed answer belongs to', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    askQuestion(child, 'toolu_q1', 'req-1');
    askQuestion(child, 'toolu_q2', 'req-2');
    expect(mgr.answerAsk(id, null, { response: 'yes' })).toBe(false);
    expect(mgr.hasPendingAsk(id, 'toolu_q1')).toBe(true);
    expect(mgr.hasPendingAsk(id, 'toolu_q2')).toBe(true);
  });

  it('denies the same question twice — an answer is delivered once', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    askQuestion(child);
    expect(mgr.answerAsk(id, 'toolu_q1', { answers: {} })).toBe(true);
    expect(mgr.answerAsk(id, 'toolu_q1', { answers: {} })).toBe(false);
    expect(child.writes.map((w) => JSON.parse(w)).filter((m) => m.type === 'control_response')).toHaveLength(1);
  });

  it('dismissing tells the model the question was closed, not that it failed to reach anyone', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    askQuestion(child);
    expect(mgr.answerAsk(id, 'toolu_q1', 'dismiss')).toBe(true);
    expect(lastResponse(child).response.response).toMatchObject({ behavior: 'deny' });
    expect(lastResponse(child).response.response.message).toMatch(/dismissed/i);
    // Nothing will answer this one, so the chat is told to stop offering it.
    expect(mgr.getReplay(id)!.events.find((e) => e.type === 'runhq:ask_resolved')).toMatchObject({ toolUseId: 'toolu_q1' });
  });

  it('refuses a permission ask for any other tool on the spot, so the turn cannot hang', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    child.emitEvent({
      type: 'control_request',
      request_id: 'req-bash',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'curl x' }, tool_use_id: 'toolu_b1' },
    });
    const response = lastResponse(child);
    expect(response.response.request_id).toBe('req-bash');
    expect(response.response.response.behavior).toBe('deny');
    expect(response.response.response.message).toContain('Bash');
    // Nothing is offered to the user: this surface has no permission UI.
    expect(mgr.getReplay(id)!.events.some((e) => e.type === 'runhq:ask')).toBe(false);
    expect(mgr.hasPendingAsk(id)).toBe(false);
  });

  it('stops offering a question once the turn it belongs to ends', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    askQuestion(child);
    // An interrupt ends the turn: the CLI files its own rejection and results.
    child.emitEvent({ type: 'result', subtype: 'error_during_execution', is_error: true });
    expect(mgr.hasPendingAsk(id)).toBe(false);
    expect(mgr.getReplay(id)!.events.filter((e) => e.type === 'runhq:ask_resolved')).toHaveLength(1);
    expect(mgr.answerAsk(id, 'toolu_q1', { answers: {} })).toBe(false);
  });

  it('stops offering a question when the process dies under it', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    askQuestion(child);
    child.exit(1);
    expect(mgr.hasPendingAsk(id)).toBe(false);
    expect(mgr.getReplay(id)!.events.some((e) => e.type === 'runhq:ask_resolved')).toBe(true);
  });
});

/**
 * What a session is doing, for the job monitor. A job whose coder is one of
 * these processes has no terminal to watch; this is the stream's own account
 * of output, a turn in flight, a question it is blocked on, and the tail of
 * the conversation. See JobActivityMonitor's `coderChats`.
 */
describe('ClaudeCodeSessionManager — activity for the job monitor', () => {
  const QUESTION = {
    subtype: 'can_use_tool',
    tool_name: 'AskUserQuestion',
    input: { questions: [{ question: 'Which colour scheme?', header: 'Colour', options: [{ label: 'Dark', description: '' }], multiSelect: false }] },
    tool_use_id: 'toolu_q1',
    requires_user_interaction: true,
  };

  it('stamps output when the CLI writes, not when we do', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    expect(mgr.activity(id)!.lastOutputAt).toBe(0);

    mgr.write(id, 'hello');
    expect(mgr.activity(id)!.lastOutputAt).toBe(0);

    child.emitEvent({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'hi' }] } });
    expect(mgr.activity(id)!.lastOutputAt).toBeGreaterThan(0);
  });

  it('does not stamp output for the answers to its own control requests', async () => {
    // Opening a job's chat launches its coder, and the launch asks the CLI to
    // `initialize` (then `get_settings`). Those answers are our plumbing, not
    // the coder doing anything — stamped as output, the monitor read a job
    // that was merely OPENED as working, and leaving rest un-archived it.
    const child = new ControlChild();
    const { mgr } = makeManager({ children: [child] });
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w' });
    await until(() => child.writes.some((w) => JSON.parse(w).request?.subtype === 'get_settings'));
    await tick();
    expect(child.writes.some((w) => JSON.parse(w).request?.subtype === 'initialize')).toBe(true);
    expect(mgr.activity(id)!.lastOutputAt).toBe(0);

    child.emitEvent({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'hi' }] } });
    expect(mgr.activity(id)!.lastOutputAt).toBeGreaterThan(0);
  });

  it('passes the CLI\'s suggested next prompt to viewers without reading it as the coder at work', () => {
    // `prompt_suggestion` lands seconds after the turn's `result` (2.1.331):
    // a guess at what the person says next, not output of the turn.
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', promptSuggestions: true });
    child.emitEvent({ type: 'prompt_suggestion', suggestion: 'run the tests', uuid: 'u1', session_id: 's1' });
    expect(mgr.activity(id)!.lastOutputAt).toBe(0);
    expect(mgr.getReplay(id)!.events.find((e) => e.type === 'prompt_suggestion')).toMatchObject({ suggestion: 'run the tests' });
  });

  it('stamps a tool call when the CLI starts one, and only then', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    mgr.write(id, 'run the tests');
    child.emitEvent({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Running them.' }] } });
    expect(mgr.activity(id)!.lastToolCallAt).toBe(0);

    child.emitEvent({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm test' } }] } });
    const stamped = mgr.activity(id)!.lastToolCallAt;
    expect(stamped).toBeGreaterThan(0);

    child.emitEvent({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } });
    child.emitEvent({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'All green.' }] } });
    expect(mgr.activity(id)!.lastToolCallAt).toBe(stamped);
  });

  it('holds a turn in flight from the send until the CLI reports its result', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    expect(mgr.activity(id)!.inFlight).toBe(false);

    mgr.write(id, 'run the tests');
    expect(mgr.activity(id)!.inFlight).toBe(true);
    child.emitEvent({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm test' } }] } });
    expect(mgr.activity(id)!.inFlight).toBe(true);

    child.emitEvent({ type: 'result', subtype: 'success', is_error: false, result: 'done' });
    expect(mgr.activity(id)!.inFlight).toBe(false);
  });

  it('is in flight again when the CLI takes up a queued message after the previous result', () => {
    // Codex review: a message queued mid-turn becomes the next turn with no
    // write() of its own — the CLI's echo of it is what starts the turn.
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    mgr.write(id, 'first');
    mgr.write(id, 'second (queued)');
    child.emitEvent({ type: 'result', subtype: 'success', is_error: false, result: 'done with first' });
    expect(mgr.activity(id)!.inFlight).toBe(false);
    child.emitEvent({ type: 'user', uuid: 'msg-1', isReplay: true, message: { role: 'user', content: 'second (queued)' } });
    expect(mgr.activity(id)!.inFlight).toBe(true);
    child.emitEvent({ type: 'assistant', message: { id: 'm2', content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'pnpm test' } }] } });
    expect(mgr.activity(id)!.inFlight).toBe(true);
  });

  it('counts the subagents still running after the turn that launched them has ended', () => {
    // Verbatim order from claude 2.1.280: the turn that launches a background
    // Agent reports its `result` at once, while the CLI keeps listing the
    // subagent in `background_tasks_changed` until it finishes. The turn is
    // over; the work is not.
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    expect(mgr.activity(id)!.backgroundAgents).toBe(0);

    mgr.write(id, 'research this in the background');
    child.emitEvent({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Agent', input: { run_in_background: true } }] } });
    child.emitEvent({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'a1', task_type: 'local_agent', description: 'Research' }] });
    child.emitEvent({ type: 'result', subtype: 'success', is_error: false, result: 'Launched' });
    expect(mgr.activity(id)).toMatchObject({ inFlight: false, backgroundAgents: 1 });

    child.emitEvent({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
    expect(mgr.activity(id)!.backgroundAgents).toBe(0);
  });

  it('counts every kind of agent the coder is waiting on — a subagent, a workflow, a remote agent', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    child.emitEvent({ type: 'system', subtype: 'background_tasks_changed', tasks: [
      { task_id: 'a1', task_type: 'local_agent', description: 'Research' },
      { task_id: 'w1', task_type: 'local_workflow', description: 'Review changes' },
      { task_id: 'r1', task_type: 'remote_agent', description: 'Cloud review' },
    ] });
    expect(mgr.activity(id)!.backgroundAgents).toBe(3);
  });

  it('does not count work that runs for as long as it likes — a backgrounded command, a watcher, an ambient task', () => {
    // A dev server, a Monitor, a websocket watcher, an idle teammate: the
    // CLI lists them for as long as they live, and none is the coder working.
    // `ambient` is the CLI's own "not activity; exclude from activity
    // indicators" flag (2.1.280 schema).
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    child.emitEvent({ type: 'system', subtype: 'background_tasks_changed', tasks: [
      { task_id: 'b1', task_type: 'local_bash', description: 'pnpm dev' },
      { task_id: 'm1', task_type: 'monitor_mcp', description: 'watch logs' },
      { task_id: 'm2', task_type: 'monitor_ws', description: 'watch socket' },
      { task_id: 't1', task_type: 'in_process_teammate', description: 'teammate' },
      { task_id: 'a1', task_type: 'local_agent', description: 'ambient helper', ambient: true },
    ] });
    expect(mgr.activity(id)!.backgroundAgents).toBe(0);
  });

  it('has no subagents running once the process has exited', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    child.emitEvent({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'a1', task_type: 'local_agent', description: 'Research' }] });
    child.exit(1);
    expect(mgr.activity(id)!.backgroundAgents).toBe(0);
  });

  it('ends the turn when the process exits', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    mgr.write(id, 'run the tests');
    child.exit(1);
    expect(mgr.activity(id)!.inFlight).toBe(false);
  });

  it('lists the question the turn is blocked on until it is answered', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    mgr.write(id, 'pick a colour');
    child.emitEvent({ type: 'control_request', request_id: 'req-1', request: QUESTION });
    expect(mgr.activity(id)!.openQuestions).toEqual(['Which colour scheme?']);

    mgr.answerAsk(id, 'toolu_q1', { answers: { 'Which colour scheme?': 'Dark' } });
    expect(mgr.activity(id)!.openQuestions).toEqual([]);
  });

  it('tells the conversation in turns: what was said, without tool traffic or thinking', () => {
    const { mgr, child } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    mgr.write(id, 'Fix the login redirect loop');
    child.emitEvent({ type: 'user', uuid: 'msg-0', isReplay: true, message: { role: 'user', content: 'Fix the login redirect loop' } });
    // One reply, three events, one message id — as the CLI emits it.
    child.emitEvent({ type: 'assistant', message: { id: 'm1', content: [{ type: 'thinking', thinking: 'hmm' }] } });
    child.emitEvent({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Looking at the redirect.' }] } });
    child.emitEvent({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'auth.ts' } }] } });
    child.emitEvent({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'export function redirect() {}' }] } });
    child.emitEvent({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'Fixed. Want me to open a PR?' }] } });
    child.emitEvent({ type: 'result', subtype: 'success', is_error: false, result: 'Fixed. Want me to open a PR?' });

    expect(mgr.activity(id)!.recentTurns).toEqual([
      { role: 'user', content: 'Fix the login redirect loop' },
      { role: 'assistant', content: 'Looking at the redirect.' },
      { role: 'assistant', content: 'Fixed. Want me to open a PR?' },
    ]);
  });

  it('does not count a message it announced itself as said until the CLI echoes it', () => {
    const { mgr } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    mgr.write(id, 'hello');
    expect(mgr.activity(id)!.recentTurns).toEqual([]);
  });

  it('is undefined for a session it does not have', () => {
    const { mgr } = makeManager();
    expect(mgr.activity('nope')).toBeUndefined();
  });
});


/**
 * Why a process ended is the one thing a dead chat cannot explain after the
 * fact — a coder that vanished mid-turn used to leave no record beyond
 * `runhq:exited`. The end of every process now says whether the server closed
 * it (and why) or it died on its own (with what code/signal and stderr).
 */
describe('ClaudeCodeSessionManager — how a process ended', () => {
  it('a process the server closes ends with the reason it was closed for — and still says whose it was', async () => {
    // Codex review: close() forgets the session before the exit fires, so the
    // end record has to carry the identity itself.
    const { mgr, child } = makeManager();
    const ends: unknown[] = [];
    mgr.on('exit', (_id, end) => ends.push(end));
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w', sessionId: '11111111-2222-3333-4444-555555555555' });
    const closing = mgr.close(id, 'the user closed the tab');
    child.exit(null, 'SIGTERM');
    await closing;
    expect(mgr.getSession(id)).toBeUndefined();
    expect(ends).toEqual([{ agentId: 'agent-1', claudeSessionId: '11111111-2222-3333-4444-555555555555', code: null, signal: 'SIGTERM', reason: 'the user closed the tab', stderr: '' }]);
  });

  it('a process that dies on its own ends with no reason, its exit code/signal, and its stderr', () => {
    const { mgr, child } = makeManager();
    const ends: unknown[] = [];
    mgr.on('exit', (_id, end) => ends.push(end));
    const id = mgr.createSession('agent-1', { callSource: 'chat' });
    child.emitEvent({ type: 'system', subtype: 'init', session_id: 'cs-1', model: 'opus' });
    child.emitStderr('FATAL: something went wrong\n');
    child.exit(1, null);
    expect(ends).toEqual([{ agentId: 'agent-1', claudeSessionId: expect.any(String), code: 1, signal: null, reason: null, stderr: 'FATAL: something went wrong' }]);
    expect(mgr.getReplay(id)!.events.find((e) => e.type === 'runhq:exited')).toMatchObject({ code: 1, signal: null, reason: null });
  });
});


/**
 * A conversation's identity is (directory, session id) — and the directory is
 * the one the CLI sees, which is the RESOLVED path (the CLI files transcripts
 * under `realpath(cwd)`). A workspace reaches every worktree by two names
 * (`/root/worktrees/x` → `/app/data/home/worktrees/x`); the job row stores one,
 * the chat surface resolves to the other. Two names must not make two
 * conversations, or a second writer slips onto a transcript the first still
 * holds, and a lookup by the other name finds nobody.
 */
const TWO_NAMES_SID = '0e000017-0000-4000-8000-000000000000';

describe('ClaudeCodeSessionManager — one directory reached by two names', () => {
  let root: string;
  let real: string;
  let link: string;

  beforeEach(() => {
    root = fsForPaths.mkdtempSync(pathForPaths.join(osForPaths.tmpdir(), 'cc-mgr-names-'));
    fsForPaths.mkdirSync(pathForPaths.join(root, 'data', 'wt'), { recursive: true });
    // As the OS resolves it — the tmp root may itself be a symlink (macOS /var).
    real = fsForPaths.realpathSync(pathForPaths.join(root, 'data', 'wt'));
    fsForPaths.symlinkSync(pathForPaths.join(root, 'data'), pathForPaths.join(root, 'root'));
    link = pathForPaths.join(root, 'root', 'wt');
  });
  afterEach(() => {
    fsForPaths.rmSync(root, { recursive: true, force: true });
  });

  it('a process attached by the resolved path is the live owner when asked by the symlink, and vice versa', () => {
    const { mgr } = makeManager({ children: [new FakeChild(), new FakeChild()] });
    const byReal = mgr.createSession('agent-1', { callSource: 'chat', cwd: real, resumeSessionId: TWO_NAMES_SID });
    expect(mgr.liveInstanceFor(link, TWO_NAMES_SID)).toBe(byReal);
    mgr.close(byReal, 'test');

    const byLink = mgr.createSession('agent-1', { callSource: 'chat', cwd: link, resumeSessionId: TWO_NAMES_SID });
    expect(mgr.liveInstanceFor(real, TWO_NAMES_SID)).toBe(byLink);
  });

  it('refuses a second process on the conversation under the other name', () => {
    const { mgr } = makeManager({ children: [new FakeChild(), new FakeChild()] });
    mgr.createSession('agent-1', { callSource: 'chat', cwd: real, resumeSessionId: TWO_NAMES_SID });
    expect(() => mgr.createSession('agent-1', { callSource: 'chat', cwd: link, resumeSessionId: TWO_NAMES_SID })).toThrow(ClaudeSessionBusyError);
  });

  it('runs the process in, and reports, the directory as the CLI sees it', () => {
    const { mgr, spawnFn } = makeManager();
    const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: link, resumeSessionId: TWO_NAMES_SID });
    expect(spawnFn.mock.calls[0][2].cwd).toBe(real);
    expect(mgr.getReplay(id)?.cwd).toBe(real);
    expect(mgr.getReplay(id)?.events[0]).toMatchObject({ type: 'runhq:session', cwd: real });
  });

  it('mirrors of a conversation are found under either name', () => {
    const { mgr } = mirrorManager();
    const id = mgr.createMirror('agent-1', {
      cwd: link, claudeSessionId: SID_M, terminalId: 't', transcriptFile: '/f', seedEvents: [], seedTrimmed: false, inFlight: false, seedOffset: 0,
    });
    expect(mgr.mirrorsOf(real, SID_M)).toEqual([id]);
  });
});

/**
 * A chat room's agent runs as a session with the assistant's tools (an MCP
 * shim), a system prompt and a built-in allowlist — options that only make
 * sense at spawn and must not disturb the flags the chat surface relies on.
 */
describe('ClaudeCodeSessionManager — MCP servers, system prompt and tool lists at spawn', () => {
  const shim = { command: '/usr/bin/node', args: ['/srv/dist/shim.js'], env: { RUNHQ_ASSISTANT_TOKEN: 't' } };

  it('registers the MCP servers inline and strictly, appends the system prompt, and puts the variadic tool flags last in order', () => {
    const { mgr } = makeManager();
    const args = mgr.buildArgs({
      callSource: 'chat',
      sessionId: 'sid',
      resumed: false,
      model: 'opus',
      permissionMode: 'default',
      mcpServers: { runhq: shim },
      appendSystemPrompt: 'You are Suha.',
      allowedTools: ['mcp__runhq', 'WebSearch'],
      tools: ['Read', 'Grep', 'WebSearch'],
    });
    const at = (flag: string) => args.indexOf(flag);
    expect(args.slice(at('--mcp-config'), at('--mcp-config') + 3)).toEqual(['--mcp-config', JSON.stringify({ mcpServers: { runhq: shim } }), '--strict-mcp-config']);
    expect(args.slice(at('--append-system-prompt'), at('--append-system-prompt') + 2)).toEqual(['--append-system-prompt', 'You are Suha.']);
    // The two variadics are the tail, `--allowedTools` first so `--tools` terminates it.
    expect(args.slice(at('--allowedTools'))).toEqual(['--allowedTools', 'mcp__runhq', 'WebSearch', '--tools', 'Read', 'Grep', 'WebSearch']);
    // Everything single-valued still comes before them (a model name after `--tools` would be eaten as a tool).
    expect(at('--model')).toBeLessThan(at('--allowedTools'));
    expect(at('--session-id')).toBeLessThan(at('--allowedTools'));
  });

  it('lets the chat switch to Bypass live — without starting in it — unless the caller fixes the posture', () => {
    const { mgr } = makeManager();
    const chat = mgr.buildArgs({ callSource: 'chat', sessionId: 'sid', resumed: false, permissionMode: 'default' });
    expect(chat).toContain('--allow-dangerously-skip-permissions');
    expect(chat).not.toContain('--dangerously-skip-permissions');
    expect(chat.slice(chat.indexOf('--permission-mode'), chat.indexOf('--permission-mode') + 2)).toEqual(['--permission-mode', 'default']);
    const fixed = mgr.buildArgs({ callSource: 'chat', sessionId: 'sid', resumed: false, permissionMode: 'default', bypassPermissionsSwitchable: false });
    expect(fixed).not.toContain('--allow-dangerously-skip-permissions');
  });

  it('refused tools ride their own variadic flag, terminated by the next one (R104)', () => {
    const { mgr } = makeManager();
    const args = mgr.buildArgs({ callSource: 'chat', sessionId: 'sid', resumed: false, disallowedTools: ['WebSearch', 'WebFetch'], allowedTools: ['mcp__runhq'], tools: ['Read'] });
    const at = (flag: string) => args.indexOf(flag);
    expect(args.slice(at('--disallowedTools'))).toEqual(['--disallowedTools', 'WebSearch', 'WebFetch', '--allowedTools', 'mcp__runhq', '--tools', 'Read']);
  });

  it('an empty tool list switches every built-in off (`--tools ""`), and no list leaves the CLI\'s default', () => {
    const { mgr } = makeManager();
    const none = mgr.buildArgs({ callSource: 'chat', sessionId: 'sid', resumed: false, tools: [] });
    expect(none.slice(-2)).toEqual(['--tools', '']);
    const unset = mgr.buildArgs({ callSource: 'chat', sessionId: 'sid', resumed: false });
    expect(unset).not.toContain('--tools');
    expect(unset).not.toContain('--allowedTools');
    expect(unset).not.toContain('--mcp-config');
    expect(unset).not.toContain('--append-system-prompt');
  });

  it('spawns with those flags: the child sees them, not just buildArgs', () => {
    const { mgr, spawnFn } = makeManager();
    mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w', mcpServers: { runhq: shim }, allowedTools: ['mcp__runhq'], tools: [] });
    const args = spawnFn.mock.calls[0][1];
    expect(args).toContain('--strict-mcp-config');
    expect(args.slice(-4)).toEqual(['--allowedTools', 'mcp__runhq', '--tools', '']);
  });
});

describe('ClaudeCodeSessionManager — a message refused for want of a sign-in', () => {
  /** Close as the pane's restart does; the child exits on the SIGTERM, as the real CLI does. */
  async function restart(mgr: ClaudeCodeSessionManager, id: string, child: FakeChild) {
    const closed = mgr.close(id, 'restart');
    child.exit(0);
    await closed;
  }
  /** The user turns a process was sent, in order (stdin also carries control requests). */
  const userTurns = (child: FakeChild) =>
    child.writes.map((w) => JSON.parse(w)).filter((m) => m.type === 'user').map((m) => m.message.content);
  /** The refusal as the transcript seeds it back (claude 2.1.299 files it tagged). */
  const seededRefusal = [
    { type: 'user', uuid: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'Build a todo app' }] } },
    { type: 'assistant', error: 'authentication_failed', message: { id: 'syn', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'Failed to authenticate: OAuth session expired and could not be refreshed' }] } },
  ];

  it('is sent again by the process that resumes the conversation (the sign-in restart, a job Resume)', () => {
    const { mgr, child } = makeManager();
    const events: ClaudeStreamEvent[] = [];
    mgr.on('event', (_id: string, event: ClaudeStreamEvent) => events.push(event));
    mgr.createSession('agent-1', {
      callSource: 'chat',
      cwd: '/proj',
      resumeSessionId: '11111111-2222-3333-4444-000000000009',
      seedEvents: seededRefusal,
      refusedForSignIn: [[{ type: 'text', text: 'Build a todo app' }]],
    });

    expect(userTurns(child)).toEqual([[{ type: 'text', text: 'Build a todo app' }]]);
    // The gate opens in the new process's own stream, after the replayed refusal.
    const types = events.map((e) => e.type);
    expect(types.indexOf('runhq:auth_ok')).toBeGreaterThan(types.lastIndexOf('assistant'));
    expect(types.indexOf('runhq:auth_ok')).toBeLessThan(types.indexOf('runhq:queued'));
  });

  it('sends nothing and opens no gate when nothing was refused', () => {
    const { mgr, child } = makeManager();
    const events: ClaudeStreamEvent[] = [];
    mgr.on('event', (_id: string, event: ClaudeStreamEvent) => events.push(event));
    mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj', resumeSessionId: '11111111-2222-3333-4444-000000000009', seedEvents: [], refusedForSignIn: [] });
    expect(userTurns(child)).toEqual([]);
    expect(events.map((e) => e.type)).not.toContain('runhq:auth_ok');
  });

  it('only on a resume: a new conversation has no transcript to have been refused in', () => {
    const { mgr, child } = makeManager();
    mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj', refusedForSignIn: ['stale'] });
    expect(userTurns(child)).toEqual([]);
  });

  it('marks the session signed out when a turn is refused because the login expired and could not be refreshed', async () => {
    // Captured from claude 2.1.294 with an expired access token and a dead
    // refresh token: no request was sent, so the result has no 401 and no
    // "/login" — only the failure message's `authentication_failed` tag says so.
    const { mgr, child } = makeManager();
    const a = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });
    mgr.write(a, 'hi');
    child.emitEvent({ type: 'system', subtype: 'init', session_id: '11111111-2222-3333-4444-000000000000', apiKeySource: 'none' });
    const text = 'Failed to authenticate: OAuth session expired and could not be refreshed';
    child.emitEvent({ type: 'assistant', message: { id: 'syn', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] }, error: 'authentication_failed', is_api_error_message: true });
    child.emitEvent({ type: 'result', subtype: 'success', is_error: true, api_error_status: null, terminal_reason: 'api_error', result: text });
    expect(mgr.getReplay(a)!.authRequired).toBe(true);
    await restart(mgr, a, child);
  });

  it('marks the session signed out when the API refuses the turn with a 401', () => {
    const { mgr, child } = makeManager();
    const a = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });
    mgr.write(a, 'second task');
    const text = 'Failed to authenticate. API Error: 401 OAuth access token is invalid.';
    child.emitEvent({ type: 'assistant', message: { id: 'syn', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] }, error: 'authentication_failed' });
    child.emitEvent({ type: 'result', subtype: 'success', is_error: true, api_error_status: 401, result: text });
    expect(mgr.getReplay(a)!.authRequired).toBe(true);
  });

  it('does not mark it signed out for any other failure', () => {
    const { mgr, child } = makeManager();
    const a = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/proj' });
    mgr.write(a, 'two');
    child.emitEvent({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Overloaded' });
    expect(mgr.getReplay(a)!.authRequired).toBe(false);
  });
});

/**
 * RunHQ Community (agentSafety/coderLaunchSafety.ts): `--dangerously-skip-permissions`,
 * `--permission-mode bypassPermissions` and `--allow-dangerously-skip-permissions`
 * are never passed to a claude that is not inside a sandbox, and the CLI is told
 * to refuse bypass itself (disableBypassPermissionsMode).
 */
describe('ClaudeCodeSessionManager — edition coder-launch safety', () => {
  const community = coderLaunchSafety({ bypass: 'only-when-confined' }, { gitPushProtected: true, deploy: true, sandboxEscape: true, newEgressHost: true });
  const gate = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'gate' }] }] } };
  const make = (config: Partial<ConstructorParameters<typeof ClaudeCodeSessionManager>[0]> = {}) =>
    new ClaudeCodeSessionManager({ spawnFn: vi.fn(), defaultCwd: '/work', ...config });
  const confinement = { wrap: (s: { command: string; args: string[]; cwd: string }) => s, adopt: <T,>(c: T) => c, confinesAgent: true };
  const BYPASS_FLAGS = ['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', 'bypassPermissions'];

  it('unconfined: no bypass flag of any spelling; starts in default mode; the CLI refuses bypass and carries the gate hook', () => {
    const mgr = make({ coderSafety: community, coderGateSettings: () => gate });
    const args = mgr.buildArgs({ callSource: 'chat', sessionId: 'sid', resumed: false, permissionMode: 'bypassPermissions' });
    for (const flag of BYPASS_FLAGS) expect(args).not.toContain(flag);
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('default');
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    expect(settings.permissions).toEqual({ disableBypassPermissionsMode: 'disable' });
    expect(settings.hooks).toEqual(gate.hooks);
  });

  it('confined: bypass stays (the sandbox is the boundary), and the gate hook still applies', () => {
    const mgr = make({ coderSafety: community, coderGateSettings: () => gate });
    const args = mgr.buildArgs({ callSource: 'chat', sessionId: 'sid', resumed: false, permissionMode: 'bypassPermissions', confinement });
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('bypassPermissions');
    expect(args).toContain('--allow-dangerously-skip-permissions');
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    expect(settings.permissions).toBeUndefined();
    expect(settings.hooks).toEqual(gate.hooks);
  });

  it('wrapped under a container boundary only: still no bypass — the container does not keep the CLI from the server\'s own data', () => {
    const mgr = make({ coderSafety: community, coderGateSettings: () => gate });
    const hostOnly = { ...confinement, confinesAgent: false };
    const args = mgr.buildArgs({ callSource: 'chat', sessionId: 'sid', resumed: false, permissionMode: 'bypassPermissions', confinement: hostOnly });
    for (const flag of BYPASS_FLAGS) expect(args).not.toContain(flag);
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('default');
    expect(JSON.parse(args[args.indexOf('--settings') + 1]).permissions).toEqual({ disableBypassPermissionsMode: 'disable' });
  });

  it('switching a live session into bypass needs a sandbox that confines the agent — a container boundary is refused', async () => {
    const live = async (confinesAgent: boolean) => {
      const child = new ControlChild();
      const mgr = new ClaudeCodeSessionManager({ spawnFn: vi.fn(() => child as unknown as ClaudeChild), defaultCwd: '/work', coderSafety: community });
      const id = mgr.createSession('agent-1', { callSource: 'chat', cwd: '/w', confinement: { ...confinement, confinesAgent } });
      await tick();
      child.answers.push(({ request_id }) => ({ subtype: 'success', request_id, response: { mode: 'bypassPermissions' } }));
      return mgr.setPermissionMode(id, 'bypassPermissions');
    };
    await expect(live(false)).rejects.toThrow(/sandbox/);
    expect((await live(true)).permissionMode).toBe('bypassPermissions');
  });

  it('Cloud (no policy wired): unchanged', () => {
    const args = make().buildArgs({ callSource: 'chat', sessionId: 'sid', resumed: false, permissionMode: 'bypassPermissions' });
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('bypassPermissions');
    expect(args).toContain('--allow-dangerously-skip-permissions');
    expect(args).not.toContain('--settings');
  });
});
