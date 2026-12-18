import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { ClaudeSessionBusyError, type ClaudeSessionInfo, type ClaudeStreamEvent, type CreateClaudeSessionOptions } from '../../services/ClaudeCodeSessionManager.js';
import type { ClaudeUserContentBlock } from '../../services/claudeSessions/sessionSettings.js';
import { READONLY_CLAUDE_TOOLS } from '../../services/headlessCoder.js';
import { TurnRegistry } from '../mcp/TurnRegistry.js';
import type { AssistantTraceEvent } from '@runhq/server-protocol';
import { ClaudeSessionEngine, CHAT_CLAUDE_WEB_TOOLS, type ClaudeSessionEngineDeps } from './ClaudeSessionEngine.js';
import type { EngineTurn } from './AssistantEngine.js';

/**
 * The session manager as the engine sees it: `createSession` records its
 * options and returns an instance id; `write` records the user turn; the
 * test drives the CLI's side by emitting `event` / `exit` on the emitter,
 * exactly as the real manager does.
 */
class FakeManager extends EventEmitter {
  created: Array<{ agentId: string; options: CreateClaudeSessionOptions; instanceId: string }> = [];
  writes: Array<{ instanceId: string; content: string | ClaudeUserContentBlock[] }> = [];
  closed: Array<{ instanceId: string; reason: string }> = [];
  dismissed: Array<{ instanceId: string; toolUseId: string | null }> = [];
  /** Conversations some OTHER surface holds: (cwd, claudeSessionId) → instance id. */
  heldElsewhere = new Map<string, string>();
  exited = new Set<string>();
  writeOk = true;
  private next = 1;

  createSession(agentId: string, options: CreateClaudeSessionOptions): string {
    const id = options.resumeSessionId ?? options.sessionId ?? 'minted';
    const holder = this.heldElsewhere.get(`${options.cwd}|${id}`);
    if (holder) throw new ClaudeSessionBusyError(id, holder);
    const instanceId = `claude-${this.next++}`;
    this.created.push({ agentId, options, instanceId });
    return instanceId;
  }
  getSession(instanceId: string): ClaudeSessionInfo | undefined {
    const created = this.created.find((c) => c.instanceId === instanceId);
    if (!created) return undefined;
    return { id: instanceId, exited: this.exited.has(instanceId), kind: 'process', cwd: created.options.cwd ?? '' } as ClaudeSessionInfo;
  }
  liveInstanceFor(cwd: string, claudeSessionId: string): string | undefined {
    return this.heldElsewhere.get(`${cwd}|${claudeSessionId}`);
  }
  write(instanceId: string, content: string | ClaudeUserContentBlock[]): boolean {
    if (!this.writeOk) return false;
    this.writes.push({ instanceId, content });
    return true;
  }
  close(instanceId: string, reason: string): Promise<void> {
    this.closed.push({ instanceId, reason });
    return Promise.resolve();
  }
  answerAsk(instanceId: string, toolUseId: string | null): boolean {
    this.dismissed.push({ instanceId, toolUseId });
    return true;
  }

  /** The CLI speaks: an event on this instance, stamped the way the manager stamps them. */
  say(instanceId: string, event: ClaudeStreamEvent): void {
    this.emit('event', instanceId, { ...event, runhqSeq: 0, runhqAt: 1 });
  }
  /** The CLI's exit, as the manager reports it (after its own `runhq:exited` synthetic). */
  die(instanceId: string, stderr = '', code: number | null = 1): void {
    this.exited.add(instanceId);
    this.emit('event', instanceId, { type: 'runhq:exited', code, signal: null, reason: null });
    this.emit('exit', instanceId, { agentId: 'ag1', claudeSessionId: 'x', code, signal: null, reason: null, stderr });
  }
}

const INIT: ClaudeStreamEvent = { type: 'system', subtype: 'init', session_id: 'sid', model: 'opus' };
const assistant = (content: unknown[]): ClaudeStreamEvent => ({ type: 'assistant', message: { role: 'assistant', content } });
const RESULT: ClaudeStreamEvent = { type: 'result', subtype: 'success', is_error: false, result: 'Two tasks are open.' };

function turnWith(overrides: Partial<EngineTurn> = {}): EngineTurn & { emitted: AssistantTraceEvent[]; remembered: string[] } {
  const emitted: AssistantTraceEvent[] = [];
  const remembered: string[] = [];
  return {
    turnId: 'turn1',
    system: 'You are Suha.',
    messages: [{ role: 'user', content: 'what is open?' }],
    tools: [],
    call: vi.fn().mockResolvedValue({ ok: true, result: null }),
    emit: (event) => emitted.push(event),
    attachments: [],
    sessionId: null,
    rememberSession: (id) => remembered.push(id),
    cwd: '/work/project',
    signal: new AbortController().signal,
    ...overrides,
    emitted,
    remembered,
  };
}

function makeEngine(manager: FakeManager, overrides: Partial<ClaudeSessionEngineDeps> = {}) {
  const registry = new TurnRegistry();
  const engine = new ClaudeSessionEngine({
    manager,
    agentId: 'ag1',
    model: 'opus',
    registry,
    serverUrl: 'http://127.0.0.1:3001',
    shimPath: '/srv/dist/assistant/mcp/stdioBridge.js',
    fallbackCwd: '/srv/data',
    timeoutMs: 5_000,
    newSessionId: () => 'session-uuid-1',
    ...overrides,
  });
  return { engine, registry };
}

/** Lets the engine's `run` get past reading attachments and subscribing before the CLI speaks. */
const settled = () => new Promise((r) => setTimeout(r, 0));

/** A complete, successful CLI turn: init, a tool round, the answer, the result. */
function completeTurn(manager: FakeManager, instanceId: string) {
  manager.say(instanceId, INIT);
  manager.say(instanceId, assistant([{ type: 'tool_use', id: 'tu1', name: 'mcp__runhq__list_tasks', input: {} }]));
  manager.say(instanceId, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: '[]' }] } });
  manager.say(instanceId, { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Two' } } });
  manager.say(instanceId, assistant([{ type: 'text', text: 'Two tasks are open.' }]));
  manager.say(instanceId, RESULT);
}

describe('ClaudeSessionEngine — an unattended turn owns its session (R103, R104)', () => {
  it('N unattended turns spawn N processes and close all N: none is left live', async () => {
    const manager = new FakeManager();
    let n = 0;
    const { engine } = makeEngine(manager, { newSessionId: () => `fresh-${++n}` });
    for (let i = 0; i < 3; i += 1) {
      const run = engine.run(turnWith({ unattended: true }));
      await settled();
      completeTurn(manager, manager.created[i]!.instanceId);
      await run;
    }
    expect(manager.created).toHaveLength(3);
    expect(manager.closed.map((c) => c.instanceId).sort()).toEqual(manager.created.map((c) => c.instanceId).sort());
    const live = manager.created.filter((c) => !manager.closed.some((x) => x.instanceId === c.instanceId));
    expect(live).toEqual([]);
  });

  it('a turn that fails mid-way still closes its process', async () => {
    const manager = new FakeManager();
    const { engine } = makeEngine(manager);
    const run = engine.run(turnWith({ unattended: true }));
    await settled();
    const { instanceId } = manager.created[0]!;
    manager.say(instanceId, INIT);
    manager.say(instanceId, { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom' });
    await expect(run).rejects.toThrow();
    expect(manager.closed.map((c) => c.instanceId)).toContain(instanceId);
  });

  it("closes only the processes it started: a person's turn in another room, started meanwhile, answers (R134, N-4)", async () => {
    const manager = new FakeManager();
    let n = 0;
    const { engine } = makeEngine(manager, { newSessionId: () => `s-${++n}` });
    const quiet = engine.run(turnWith({ unattended: true, turnId: 'auto' }));
    await settled();
    const person = engine.run(turnWith({ turnId: 'person', sessionId: null }));
    await settled();
    expect(manager.created).toHaveLength(2);
    const [automationProc, personProc] = manager.created.map((c) => c.instanceId);
    completeTurn(manager, automationProc!);
    await quiet;
    expect(manager.closed.map((c) => c.instanceId)).toEqual([automationProc]);
    completeTurn(manager, personProc!);
    await expect(person).resolves.toMatchObject({ reply: 'Two tasks are open.' });
    expect(manager.closed.map((c) => c.instanceId)).toEqual([automationProc]);
  });

  it('an attended turn keeps its process for the room to resume', async () => {
    const manager = new FakeManager();
    const { engine } = makeEngine(manager);
    const run = engine.run(turnWith());
    await settled();
    completeTurn(manager, manager.created[0]!.instanceId);
    await run;
    expect(manager.closed).toEqual([]);
  });

  it('gets no web tools: not pre-approved, not available, and disallowed; an attended turn keeps them', async () => {
    const manager = new FakeManager();
    const { engine } = makeEngine(manager);
    const run = engine.run(turnWith({ unattended: true }));
    await settled();
    const { options, instanceId } = manager.created[0]!;
    expect(options.allowedTools).toEqual(['mcp__runhq']);
    expect(options.tools).toEqual([...READONLY_CLAUDE_TOOLS]);
    expect(options.disallowedTools).toEqual([...CHAT_CLAUDE_WEB_TOOLS]);
    // …and can never be switched to Bypass, which would skip those refusals.
    expect(options.bypassPermissionsSwitchable).toBe(false);
    completeTurn(manager, instanceId);
    await run;

    const attended = new FakeManager();
    const { engine: e2 } = makeEngine(attended);
    const r2 = e2.run(turnWith());
    await settled();
    expect(attended.created[0]!.options.allowedTools).toEqual(['mcp__runhq', ...CHAT_CLAUDE_WEB_TOOLS]);
    expect(attended.created[0]!.options.disallowedTools).toBeUndefined();
    completeTurn(attended, attended.created[0]!.instanceId);
    await r2;
  });
});

describe('ClaudeSessionEngine', () => {
  it('starts a session for a room with no conversation: the shim, the prompt, the allowlists, the model — and remembers the id', async () => {
    const manager = new FakeManager();
    const { engine, registry } = makeEngine(manager);
    const turn = turnWith();

    const run = engine.run(turn);
    await settled();
    expect(manager.created).toHaveLength(1);
    const { agentId, options, instanceId } = manager.created[0];
    expect(agentId).toBe('ag1');
    expect(options.cwd).toBe('/work/project');
    // A fresh conversation is pinned to the id the engine minted — the lane's handle.
    expect(options.sessionId).toBe('session-uuid-1');
    expect(options.resumeSessionId).toBeUndefined();
    expect(options.appendSystemPrompt).toBe('You are Suha.');
    expect(options.model).toBe('opus');
    expect(options.permissionMode).toBe('default');
    expect(options.allowedTools).toEqual(['mcp__runhq', ...CHAT_CLAUDE_WEB_TOOLS]);
    expect(options.tools).toEqual([...READONLY_CLAUDE_TOOLS, ...CHAT_CLAUDE_WEB_TOOLS]);
    const shim = options.mcpServers!.runhq;
    expect(shim.command).toBe(process.execPath);
    expect(shim.args).toEqual(['/srv/dist/assistant/mcp/stdioBridge.js']);
    expect(shim.env).toMatchObject({ RUNHQ_ASSISTANT_URL: 'http://127.0.0.1:3001', RUNHQ_ASSISTANT_TURN: 'session-uuid-1' });
    expect(shim.env!.RUNHQ_ASSISTANT_TOKEN).toMatch(/^[0-9a-f]{64}$/);
    // The room remembers the conversation as soon as the process exists.
    expect(turn.remembered).toEqual(['session-uuid-1']);
    // While the turn runs, the credential in the shim's env resolves to THIS turn.
    expect(registry.get(shim.env!.RUNHQ_ASSISTANT_TURN, shim.env!.RUNHQ_ASSISTANT_TOKEN)).toBe(turn);

    completeTurn(manager, instanceId);
    const { reply } = await run;
    expect(reply).toBe('Two tasks are open.');
    // …and to nothing once it is over.
    expect(registry.get(shim.env!.RUNHQ_ASSISTANT_TURN, shim.env!.RUNHQ_ASSISTANT_TOKEN)).toBeNull();
  });

  it('sends the user turn as text plus the attached images, read from disk as base64', async () => {
    const manager = new FakeManager();
    const readFile = vi.fn(async (path: string) => Buffer.from(`bytes of ${path}`));
    const { engine } = makeEngine(manager, { readFile });
    const turn = turnWith({
      messages: [{ role: 'user', content: 'Room transcript…\n\nMessage from alice: what is this?' }],
      attachments: [{ path: '/data/chat/uploads/c1/a.png', mediaType: 'image/png' }, { path: '/data/chat/uploads/c1/b.jpg', mediaType: 'image/jpeg' }],
    });
    const run = engine.run(turn);
    await settled();
    expect(manager.writes).toHaveLength(1);
    expect(manager.writes[0].content).toEqual([
      { type: 'text', text: 'Room transcript…\n\nMessage from alice: what is this?' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from('bytes of /data/chat/uploads/c1/a.png').toString('base64') } },
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: Buffer.from('bytes of /data/chat/uploads/c1/b.jpg').toString('base64') } },
    ]);
    completeTurn(manager, manager.created[0].instanceId);
    await run;
  });

  it("forwards the CLI's own events to the trace, in order, and keeps the manager's bookkeeping out of it", async () => {
    const manager = new FakeManager();
    const { engine } = makeEngine(manager);
    const turn = turnWith();
    const run = engine.run(turn);
    await settled();
    const id = manager.created[0].instanceId;
    manager.say(id, { type: 'runhq:session', claudeSessionId: 'session-uuid-1' });
    manager.say(id, { type: 'runhq:settings', model: 'opus' });
    manager.say(id, { type: 'runhq:queued', uuid: 'm1' });
    completeTurn(manager, id);
    await run;
    expect(turn.emitted.map((e) => e.type)).toEqual(['system', 'assistant', 'user', 'stream_event', 'assistant', 'result']);
    expect(turn.emitted[1]).toMatchObject({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__runhq__list_tasks' }] } });
  });

  it('ignores events of other instances', async () => {
    const manager = new FakeManager();
    const { engine } = makeEngine(manager);
    const turn = turnWith();
    const run = engine.run(turn);
    await settled();
    const id = manager.created[0].instanceId;
    manager.say('claude-99', assistant([{ type: 'text', text: 'someone else' }]));
    manager.say('claude-99', RESULT);
    expect(turn.emitted).toEqual([]);
    completeTurn(manager, id);
    expect((await run).reply).toBe('Two tasks are open.');
  });

  it("falls back to the result envelope's text when no assistant text block was seen", async () => {
    const manager = new FakeManager();
    const { engine } = makeEngine(manager);
    const run = engine.run(turnWith());
    await settled();
    const id = manager.created[0].instanceId;
    manager.say(id, INIT);
    manager.say(id, { type: 'result', subtype: 'success', is_error: false, result: '  from the envelope ' });
    expect((await run).reply).toBe('from the envelope');
  });

  it('reuses the live process for the next turn of the same conversation: no respawn, the lane re-opened, only the new message sent', async () => {
    const manager = new FakeManager();
    const { engine, registry } = makeEngine(manager);
    const first = turnWith();
    const run1 = engine.run(first);
    await settled();
    const id = manager.created[0].instanceId;
    completeTurn(manager, id);
    await run1;

    const second = turnWith({ turnId: 'turn2', sessionId: 'session-uuid-1', messages: [{ role: 'user', content: 'and now?' }] });
    const run2 = engine.run(second);
    await settled();
    expect(manager.created).toHaveLength(1);
    expect(manager.writes).toHaveLength(2);
    expect(manager.writes[1]).toEqual({ instanceId: id, content: [{ type: 'text', text: 'and now?' }] });
    // The same credential now names the second turn.
    const env = manager.created[0].options.mcpServers!.runhq.env!;
    expect(registry.get(env.RUNHQ_ASSISTANT_TURN, env.RUNHQ_ASSISTANT_TOKEN)).toBe(second);
    // Nothing to remember: the room already has this id.
    expect(second.remembered).toEqual([]);
    manager.say(id, assistant([{ type: 'text', text: 'Still two.' }]));
    manager.say(id, RESULT);
    expect((await run2).reply).toBe('Still two.');
    expect(second.emitted.map((e) => e.type)).toEqual(['assistant', 'result']);
  });

  it('resumes a stored conversation in a new process when none is live (a restart), under a new credential', async () => {
    const manager = new FakeManager();
    const { engine } = makeEngine(manager);
    const turn = turnWith({ sessionId: 'stored-session' });
    const run = engine.run(turn);
    await settled();
    const { options, instanceId } = manager.created[0];
    expect(options.resumeSessionId).toBe('stored-session');
    expect(options.sessionId).toBeUndefined();
    expect(options.mcpServers!.runhq.env!.RUNHQ_ASSISTANT_TURN).toBe('stored-session');
    expect(turn.remembered).toEqual([]);
    completeTurn(manager, instanceId);
    await run;
  });

  it('serialises turns on one process: a second question waits for the first answer instead of interleaving', async () => {
    const manager = new FakeManager();
    const { engine } = makeEngine(manager);
    const a = turnWith({ turnId: 'a' });
    const runA = engine.run(a);
    await settled();
    const id = manager.created[0].instanceId;
    const b = turnWith({ turnId: 'b', sessionId: 'session-uuid-1', messages: [{ role: 'user', content: 'second' }] });
    const runB = engine.run(b);
    await settled();
    // Only the first question has been sent.
    expect(manager.writes).toHaveLength(1);
    manager.say(id, assistant([{ type: 'text', text: 'answer a' }]));
    manager.say(id, RESULT);
    expect((await runA).reply).toBe('answer a');
    await settled();
    expect(manager.writes).toHaveLength(2);
    expect(manager.writes[1].content).toEqual([{ type: 'text', text: 'second' }]);
    manager.say(id, assistant([{ type: 'text', text: 'answer b' }]));
    manager.say(id, RESULT);
    expect((await runB).reply).toBe('answer b');
    // Each turn saw only its own events.
    expect(a.emitted.map((e) => e.type)).toEqual(['assistant', 'result']);
    expect(b.emitted.map((e) => e.type)).toEqual(['assistant', 'result']);
  });

  it('starts the room over, once, when the stored conversation cannot be resumed (the process dies before init)', async () => {
    const manager = new FakeManager();
    const { engine } = makeEngine(manager);
    const turn = turnWith({ sessionId: 'gone-session' });
    const run = engine.run(turn);
    await settled();
    const dead = manager.created[0].instanceId;
    // What claude 2.1.276 does for `--resume <unknown>`: an error result, no init, then exit.
    manager.say(dead, { type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0 });
    await settled();
    manager.die(dead, 'No conversation found with session ID: gone-session');
    await settled();
    expect(manager.created).toHaveLength(2);
    const fresh = manager.created[1];
    expect(fresh.options.sessionId).toBe('session-uuid-1');
    expect(fresh.options.resumeSessionId).toBeUndefined();
    expect(turn.remembered).toEqual(['session-uuid-1']);
    expect(manager.closed.map((c) => c.instanceId)).toContain(dead);
    completeTurn(manager, fresh.instanceId);
    expect((await run).reply).toBe('Two tasks are open.');
  });

  it('does not start over when a FRESH session fails, or when the failure is a missing login', async () => {
    const manager = new FakeManager();
    const { engine } = makeEngine(manager);
    const run = engine.run(turnWith());
    await settled();
    const id = manager.created[0].instanceId;
    manager.say(id, { type: 'runhq:auth_required', message: 'Claude Code is not logged in.' });
    manager.die(id, 'Please run claude auth login');
    await expect(run).rejects.toThrow(/not logged in/);
    expect(manager.created).toHaveLength(1);

    const resumed = engine.run(turnWith({ sessionId: 'stored' }));
    await settled();
    const id2 = manager.created[1].instanceId;
    manager.say(id2, { type: 'runhq:auth_required', message: 'Claude Code is not logged in.' });
    manager.die(id2);
    await expect(resumed).rejects.toThrow(/not logged in/);
    expect(manager.created).toHaveLength(2);
  });

  it("fails the turn with the CLI's words when the result is an error, and keeps the process for the next turn", async () => {
    const manager = new FakeManager();
    const { engine } = makeEngine(manager);
    const run = engine.run(turnWith());
    await settled();
    const id = manager.created[0].instanceId;
    manager.say(id, INIT);
    manager.say(id, { type: 'result', subtype: 'error_max_turns', is_error: true, result: 'Reached max turns' });
    await expect(run).rejects.toThrow('Reached max turns');
    expect(manager.closed).toEqual([]);
  });

  it('rejects when the process exits before answering, quoting stderr', async () => {
    const manager = new FakeManager();
    const { engine } = makeEngine(manager);
    const run = engine.run(turnWith());
    await settled();
    const id = manager.created[0].instanceId;
    manager.say(id, INIT);
    manager.die(id, 'segfault-ish');
    await expect(run).rejects.toThrow(/exited before answering: segfault-ish/);
    // The dead record is closed so the next turn resumes in a new process.
    expect(manager.closed).toEqual([{ instanceId: id, reason: 'chat session ended' }]);
    const again = engine.run(turnWith({ turnId: 'turn2', sessionId: 'session-uuid-1' }));
    await settled();
    expect(manager.created).toHaveLength(2);
    expect(manager.created[1].options.resumeSessionId).toBe('session-uuid-1');
    completeTurn(manager, manager.created[1].instanceId);
    await again;
  });

  it('ends the process on timeout and on abort — the next turn resumes from disk', async () => {
    vi.useFakeTimers();
    try {
      const manager = new FakeManager();
      const { engine, registry } = makeEngine(manager, { timeoutMs: 1_000 });
      const turn = turnWith();
      const run = engine.run(turn);
      await vi.advanceTimersByTimeAsync(0);
      const id = manager.created[0].instanceId;
      const env = manager.created[0].options.mcpServers!.runhq.env!;
      const failed = expect(run).rejects.toThrow(/did not finish within 1s/);
      await vi.advanceTimersByTimeAsync(1_000);
      await failed;
      expect(manager.closed).toEqual([{ instanceId: id, reason: 'turn timed out' }]);
      expect(registry.get(env.RUNHQ_ASSISTANT_TURN, env.RUNHQ_ASSISTANT_TOKEN)).toBeNull();

      const ac = new AbortController();
      const aborted = engine.run(turnWith({ turnId: 'turn2', sessionId: 'session-uuid-1', signal: ac.signal }));
      await vi.advanceTimersByTimeAsync(0);
      expect(manager.created).toHaveLength(2);
      const cancelled = expect(aborted).rejects.toThrow(/cancelled/);
      ac.abort();
      await cancelled;
      expect(manager.closed[1]).toEqual({ instanceId: manager.created[1].instanceId, reason: 'turn cancelled' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('dismisses a question the CLI blocks on — nobody in a room turn can answer it', async () => {
    const manager = new FakeManager();
    const { engine } = makeEngine(manager);
    const run = engine.run(turnWith());
    await settled();
    const id = manager.created[0].instanceId;
    manager.say(id, { type: 'runhq:ask', toolUseId: 'q1', toolName: 'AskUserQuestion' });
    expect(manager.dismissed).toEqual([{ instanceId: id, toolUseId: 'q1' }]);
    completeTurn(manager, id);
    await run;
  });

  it('refuses to run when another surface holds the conversation', async () => {
    const manager = new FakeManager();
    manager.heldElsewhere.set('/work/project|stored', 'claude-7');
    const { engine } = makeEngine(manager);
    await expect(engine.run(turnWith({ sessionId: 'stored' }))).rejects.toThrow(/open elsewhere \(claude-7\)/);
    expect(manager.created).toHaveLength(0);
  });

  it('gives a room without a project no built-in tools and no web, but still the MCP tools, in the fallback dir', async () => {
    const manager = new FakeManager();
    const { engine } = makeEngine(manager);
    const run = engine.run(turnWith({ cwd: null }));
    await settled();
    const { options } = manager.created[0];
    expect(options.cwd).toBe('/srv/data');
    expect(options.tools).toEqual([]);
    expect(options.allowedTools).toEqual(['mcp__runhq']);
    completeTurn(manager, manager.created[0].instanceId);
    await run;
  });

  it('rejects when the manager will not take the message', async () => {
    const manager = new FakeManager();
    manager.writeOk = false;
    const { engine, registry } = makeEngine(manager);
    await expect(engine.run(turnWith())).rejects.toThrow(/not accepting input/);
    expect(registry.get('session-uuid-1', manager.created[0].options.mcpServers!.runhq.env!.RUNHQ_ASSISTANT_TOKEN)).toBeNull();
  });
});
