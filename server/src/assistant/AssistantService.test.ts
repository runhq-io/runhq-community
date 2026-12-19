import { buildModules } from './modules/index.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../db/schema.js';
import type { ClaudeResponse, Message } from '@runhq/server-runtime';
import { CreditLimitError } from '@runhq/server-runtime';
import type { AssistantServerMessage, AssistantTraceEvent, ChatChannelMessage } from '@runhq/server-protocol';
import { AssistantService, MAX_TOOL_CALLS, MAX_TOOL_ROUNDS, MAX_TURN_IMAGES, type AssistantModelClient } from './AssistantService.js';
import { NoChatAgentError, type ChatAgent } from './AgentOptions.js';
import { AssistantStore } from './AssistantStore.js';
import { TurnTraceStore } from './TurnTraceStore.js';
import { AssistantToolRegistry, type AssistantWorkspaceReads } from './AssistantToolRegistry.js';
import { ClientToolBridge } from './ClientToolBridge.js';
import { ApiEngine } from './engines/ApiEngine.js';
import { TOO_MANY_STEPS, type AssistantEngine, type EngineTurn } from './engines/AssistantEngine.js';

// --- fixtures ---------------------------------------------------------------

function makeDb() {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE assistant_messages (
      id TEXT PRIMARY KEY, server_id TEXT NOT NULL, user_id TEXT NOT NULL,
      role TEXT NOT NULL, content TEXT NOT NULL, metadata TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE assistant_turns (
      turn_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, agent_id TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE assistant_turn_events (
      turn_id TEXT NOT NULL, channel_id TEXT NOT NULL, seq INTEGER NOT NULL, event TEXT NOT NULL,
      created_at INTEGER NOT NULL, PRIMARY KEY (turn_id, seq));
  `);
  return drizzle(sqlite, { schema });
}

const reads: AssistantWorkspaceReads = {
  serverName: () => 'Acme',
  listProjects: () => [{ id: 'p1', serverId: 's1', name: 'Widget', baseBranch: 'main', github: null } as any],
  getProject: (id) => (id === 'p1' ? ({ id: 'p1', name: 'Widget' } as any) : null),
  listTasks: async () => [{ id: 't1', title: 'Fix login', status: 'pending', projectId: 'p1', channelId: 'todo1', createdAt: 1 } as any],
  listJobs: () => [],
  getChannel: (id) => (id === 'room1' ? ({ id: 'room1', name: 'general', projectId: 'p1' } as any) : null),
  roomMessages: () => [],
  memberName: (id) => (id === 'u2' ? 'bob' : undefined),
  hasServerPermission: () => true,
  hasChannelPermission: () => true,
};

function textReply(text: string): ClaudeResponse {
  return { content: [{ type: 'text', text }], stop_reason: 'end_turn' };
}

function toolCall(id: string, name: string, input: Record<string, unknown>, text?: string): ClaudeResponse {
  return {
    content: [...(text ? [{ type: 'text' as const, text }] : []), { type: 'tool_use', id, name, input }],
    stop_reason: 'tool_use',
  };
}

/** The server's default agent, as the harness runs every turn as: an API agent with no persona. */
const SUHA: ChatAgent = { id: 'ag_suha', name: 'Suha', character: 'woman', systemPrompt: null, model: null, starterTemplate: 'general' };
/** A coder agent with a persona of its own. */
const REX: ChatAgent = { id: 'ag_rex', name: 'Rex', character: 'man', systemPrompt: 'You are terse and always cite the tool you used.', model: 'claude-opus-5', starterTemplate: 'claude-code' };

interface Harness {
  service: AssistantService;
  store: AssistantStore;
  traces: TurnTraceStore;
  bridge: ClientToolBridge;
  model: AssistantModelClient;
  calls: Array<{ system: string; messages: Message[]; tools: unknown[] }>;
  sent: AssistantServerMessage[];
  toClient: Array<{ clientId: string; message: AssistantServerMessage }>;
  posted: Array<{ channelId: string; agent: { id: string; name: string }; content: string; metadata: Record<string, unknown> }>;
  typing: Array<[string, { id: string; name: string }, boolean]>;
  roomMessages: ChatChannelMessage[];
  /** Everything the room was told about a turn's process, in arrival order: trace events and the close. */
  roomTrace: Array<{ channelId: string; turnId: string; agentId: string; seq: number; event: AssistantTraceEvent } | { channelId: string; turnId: string; end: true }>;
  /** What each room was told to remember as its engine session. */
  remembered: Array<[string, string]>;
  /** Uploads the resolver knows about, keyed `<channelId>/<file>`. */
  uploads: Map<string, { path: string; mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' }>;
  /** Every resolver call, so a test can assert which markers were looked up. */
  resolved: Array<[string, string]>;
  room: { assistantSessionId: string | null };
}

/** What a turn asked the brief builder for, so a test can assert the project it resolved. */
type BriefAsk = { projectId: string; caller: { userId: string }; authToken: string | null };

function makeHarness(
  responses: Array<ClaudeResponse | Error>,
  opts: { clientConnected?: boolean; projectBrief?: (ask: BriefAsk) => Promise<string | null> } = {},
): Harness {
  const calls: Harness['calls'] = [];
  const sent: AssistantServerMessage[] = [];
  const toClient: Harness['toClient'] = [];
  const posted: Harness['posted'] = [];
  const typing: Harness['typing'] = [];
  const roomMessages: ChatChannelMessage[] = [];
  const roomTrace: Harness['roomTrace'] = [];
  const remembered: Harness['remembered'] = [];
  const uploads: Harness['uploads'] = new Map();
  const resolved: Harness['resolved'] = [];
  const room = { assistantSessionId: null as string | null };
  const queue = [...responses];
  const db = makeDb();
  const store = new AssistantStore(db, 's1');
  const traces = new TurnTraceStore(db);
  const bridge = new ClientToolBridge({
    sendToClient: (clientId, message) => {
      if (opts.clientConnected === false) return false;
      toClient.push({ clientId, message });
      return true;
    },
    timeoutMs: 200,
  });
  const model: AssistantModelClient = {
    callWithTools: async (params) => {
      calls.push({ system: params.system, messages: params.messages.map((m) => ({ ...m })), tools: params.tools });
      const next = queue.shift();
      if (!next) throw new Error('fake model: no more responses');
      if (next instanceof Error) throw next;
      return next;
    },
  };
  const service = new AssistantService({
    serverId: 's1',
    serverName: () => 'Acme',
    engineFor: async () => ({ engine: new ApiEngine({ model, maxRounds: MAX_TOOL_ROUNDS }), agent: SUHA, note: null, cwd: null }),
    tools: new AssistantToolRegistry({ ...reads, roomMessages: () => roomMessages }, {
      serverId: 's1',
      // The deploy module reads the project row; the fake project carries one
      // environment so the room-turn test can list it.
      modules: buildModules({ projectService: { get: (id) => (id === 'p1' ? ({ id: 'p1', name: 'Widget', deployConfig: { environments: [{ id: 'e1', name: 'staging', branch: 'main', command: 'deploy', onDeploySuccess: 'none' }] } } as any) : null) } }),
    }),
    moduleDescriptions: () => '- tasks: (test modules)',
    ...(opts.projectBrief ? { projectBrief: opts.projectBrief } : {}),
    bridge,
    store,
    traces,
    room: {
      get: (id) => { const ch = reads.getChannel(id); return ch ? { ...ch, assistantSessionId: room.assistantSessionId } as any : ch; },
      recentMessages: () => roomMessages,
      memberName: reads.memberName,
      post: (channelId, agent, content, metadata) => posted.push({ channelId, agent, content, metadata }),
      typing: (channelId, agent, on) => typing.push([channelId, agent, on]),
      trace: (channelId, trace) => roomTrace.push({ channelId, ...trace }),
      traceEnd: (channelId, turnId) => roomTrace.push({ channelId, turnId, end: true }),
      rememberSession: (channelId, sessionId) => { remembered.push([channelId, sessionId]); room.assistantSessionId = sessionId; },
      resolveUpload: (channelId, filename) => { resolved.push([channelId, filename]); return uploads.get(`${channelId}/${filename}`) ?? null; },
    },
    isAdmin: () => false,
    sendToUser: (_userId, message) => sent.push(message),
  });
  return { service, store, traces, bridge, model, calls, sent, toClient, posted, typing, roomMessages, roomTrace, remembered, uploads, resolved, room };
}

const requester = { clientId: 'c1', userId: 'u1', userName: 'Ada', isOwner: false, authToken: 'tok' };

// Silenced per test and restored after it, so a test counting console.error
// calls sees only its own.
beforeEach(() => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  return () => consoleError.mockRestore();
});

// --- direct turns -------------------------------------------------------------

describe('AssistantService — the action log separates reads from changes', () => {
  it('marks a read tool `readOnly` so the reply\'s chips can show only what changed', async () => {
    const h = makeHarness([toolCall('c1', 'list_jobs', {}), textReply('Two jobs are running.')]);
    const r = await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'what is running?' });
    expect(r.actions).toHaveLength(1);
    expect(r.actions[0]).toMatchObject({ tool: 'list_jobs', ok: true, readOnly: true });
  });
});

describe('AssistantService — direct (dock) turns', () => {
  it('persists the user message, runs the model, persists and delivers the reply', async () => {
    const h = makeHarness([textReply('Invite from Server settings › Team.')]);
    const result = await h.service.runTurn({ requester, source: { kind: 'direct', context: { view: { kind: 'project_tab', projectId: 'p1', tab: 'jobs' } } }, text: 'how do I add users?' });

    expect(result.status).toBe('done');
    expect(result.reply).toBe('Invite from Server settings › Team.');
    expect(h.store.list('u1').map((m) => [m.role, m.content])).toEqual([
      ['user', 'how do I add users?'],
      ['assistant', 'Invite from Server settings › Team.'],
    ]);
    const types = h.sent.map((m) => m.type);
    expect(types).toEqual(['assistant:message', 'assistant:status', 'assistant:message', 'assistant:status']);
    expect(h.sent[1]).toMatchObject({ type: 'assistant:status', status: 'thinking' });
    expect(h.sent[3]).toMatchObject({ type: 'assistant:status', status: 'done' });
    // The situation reaches the prompt.
    expect(h.calls[0].system).toContain('the jobs tab of project (id p1)');
    expect(h.calls[0].system).toContain('the jobs tab');
    // The transcript ends with this turn's user message.
    expect(h.calls[0].messages).toEqual([{ role: 'user', content: 'how do I add users?' }]);
  });

  it('feeds prior turns to the model, folded into alternating roles', async () => {
    const h = makeHarness([textReply('first'), textReply('second')]);
    await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'one' });
    await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'two' });
    expect(h.calls[1].messages).toEqual([
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'first' },
      { role: 'user', content: 'two' },
    ]);
  });

  it('runs a server tool on the server and records the action', async () => {
    const h = makeHarness([
      toolCall('tu1', 'list_tasks', { projectId: 'p1' }),
      textReply('You have one open task: Fix login.'),
    ]);
    const result = await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'what is open?' });

    // `readOnly` marks it a READ: the reply's chips show what CHANGED, and this did not.
    expect(result.actions).toEqual([{ tool: 'list_tasks', summary: 'Listed 1 task', ok: true, readOnly: true }]);
    expect(h.toClient).toHaveLength(0);
    // The tool result went back to the model as a tool_result block.
    const second = h.calls[1].messages;
    expect(second[second.length - 1]).toMatchObject({ role: 'user' });
    const blocks = second[second.length - 1].content as any[];
    expect(blocks[0]).toMatchObject({ type: 'tool_result', tool_use_id: 'tu1' });
    expect(JSON.parse(blocks[0].content).tasks[0].title).toBe('Fix login');
    // Actions land on the persisted reply.
    const stored = h.store.list('u1');
    expect(stored[1].actions).toEqual(result.actions);
  });

  it('bridges a client tool to the requesting client and waits for its result', async () => {
    const h = makeHarness([
      toolCall('tu1', 'navigate', { target: { kind: 'server_settings', section: 'team' } }, 'Opening it for you.'),
      textReply('Done — Team is open.'),
    ]);
    const turn = h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'take me to team' });
    // Wait for the bridge to send the call.
    await vi.waitFor(() => expect(h.toClient).toHaveLength(1));
    const call = h.toClient[0];
    expect(call.clientId).toBe('c1');
    expect(call.message).toMatchObject({ type: 'assistant:tool_call', name: 'navigate', input: { target: { kind: 'server_settings', section: 'team' } } });
    // The bridge id is the service's, not the model's: an engine's own ids
    // never reach this side. It only has to be unique within the turn.
    const { turnId, toolUseId } = call.message as { turnId: string; toolUseId: string };
    expect(h.service.resolveClientTool(turnId, 'tu1', true, {})).toBe(false);
    expect(h.service.resolveClientTool(turnId, toolUseId, true, { summary: 'Opened Server settings › Team', path: '/x' })).toBe(true);

    const result = await turn;
    expect(result.actions).toEqual([{ tool: 'navigate', summary: 'Opened Server settings › Team', ok: true }]);
    expect(h.sent.some((m) => m.type === 'assistant:status' && m.status === 'tool' && m.label === 'Opening the page')).toBe(true);
  });

  it('status labels and action summaries come from tool metadata, not a switch', async () => {
    const h = makeHarness([toolCall('c1', 'create_task', { projectId: 'p1', title: 'Fix' }), textReply('done')]);
    const p = h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'go' });
    await vi.waitFor(() => expect(h.toClient).toHaveLength(1));
    const { turnId, toolUseId } = h.toClient[0].message as { turnId: string; toolUseId: string };
    h.service.resolveClientTool(turnId, toolUseId, true, { summary: 'Created task "Fix"', taskId: 't9' });
    const r = await p;
    expect(h.sent.find((m) => m.type === 'assistant:status' && m.status === 'tool')).toMatchObject({ label: 'Creating a task' });
    expect(r.actions[0].summary).toBe('Created task "Fix"');
  });

  it('carries the surface a client tool acted on onto the action, narrowed', async () => {
    const h = makeHarness([
      toolCall('c1', 'create_task', { projectId: 'p1', title: 'Fix' }),
      toolCall('c2', 'create_job', { projectId: 'p1', prompt: 'go' }),
      textReply('done'),
    ]);
    const p = h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'go' });
    await vi.waitFor(() => expect(h.toClient).toHaveLength(1));
    const first = h.toClient[0].message as { turnId: string; toolUseId: string };
    h.service.resolveClientTool(first.turnId, first.toolUseId, true, {
      summary: 'Created task "Fix"', taskId: 't9', target: { kind: 'task', projectId: 'p1', taskId: 't9' },
    });
    await vi.waitFor(() => expect(h.toClient).toHaveLength(2));
    const second = h.toClient[1].message as { turnId: string; toolUseId: string };
    // A surface arrives from a browser like any other result field, so a
    // shape the protocol does not know is simply not carried.
    h.service.resolveClientTool(second.turnId, second.toolUseId, true, {
      summary: 'Started a coding agent', target: { kind: 'somewhere_else', jobId: 'j1' },
    });
    const r = await p;
    expect(r.actions[0].target).toEqual({ kind: 'task', projectId: 'p1', taskId: 't9' });
    expect(r.actions[1].target).toBeUndefined();
  });

  it('does not carry a target from a FAILED client tool — it changed nothing to go to', async () => {
    const h = makeHarness([toolCall('c1', 'create_task', { projectId: 'p1', title: 'Fix' }), textReply('done')]);
    const p = h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'go' });
    await vi.waitFor(() => expect(h.toClient).toHaveLength(1));
    const { turnId, toolUseId } = h.toClient[0].message as { turnId: string; toolUseId: string };
    h.service.resolveClientTool(turnId, toolUseId, false, { error: 'refused', target: { kind: 'task', projectId: 'p1', taskId: 't9' } });
    const r = await p;
    expect(r.actions[0].target).toBeUndefined();
  });

  it('a client result without a summary falls back to the tool label; a failure names the tool', async () => {
    const h = makeHarness([
      toolCall('c1', 'open_new_project', {}),
      toolCall('c2', 'deploy_project', { projectId: 'p1', environmentId: 'e1' }),
      textReply('done'),
    ]);
    const p = h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'go' });
    await vi.waitFor(() => expect(h.toClient).toHaveLength(1));
    const first = h.toClient[0].message as { turnId: string; toolUseId: string };
    h.service.resolveClientTool(first.turnId, first.toolUseId, true, { opened: 'new project' });
    await vi.waitFor(() => expect(h.toClient).toHaveLength(2));
    const second = h.toClient[1].message as { turnId: string; toolUseId: string };
    expect(second.toolUseId).not.toBe(first.toolUseId);
    h.service.resolveClientTool(second.turnId, second.toolUseId, false, { error: 'No such environment' });
    const r = await p;
    expect(r.actions).toEqual([
      { tool: 'open_new_project', summary: 'Opening New project', ok: true },
      { tool: 'deploy_project', summary: 'Triggering the deploy failed', ok: false, error: 'No such environment' },
    ]);
  });

  it('reports a client tool that timed out as a failed action, and the model gets is_error', async () => {
    const h = makeHarness([
      toolCall('tu1', 'create_task', { projectId: 'p1', title: 'Fix login' }),
      textReply('The browser did not respond.'),
    ]);
    const result = await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'make a task' });
    expect(result.actions[0]).toMatchObject({ tool: 'create_task', ok: false, error: expect.stringContaining('did not answer') });
    const blocks = h.calls[1].messages[h.calls[1].messages.length - 1].content as any[];
    expect(blocks[0]).toMatchObject({ type: 'tool_result', is_error: true });
  });

  it('fails a client tool immediately when the requesting client is gone', async () => {
    const h = makeHarness([toolCall('tu1', 'open_invite_member', {}), textReply('ok')], { clientConnected: false });
    const result = await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'invite' });
    expect(result.actions[0]).toMatchObject({ ok: false, error: expect.stringContaining('no longer connected') });
  });

  it('stops after the round cap and reports what it did', async () => {
    const responses = Array.from({ length: MAX_TOOL_ROUNDS + 1 }, (_, i) => toolCall(`tu${i}`, 'list_jobs', {}));
    const h = makeHarness(responses);
    const result = await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'loop' });
    expect(result.status).toBe('done');
    expect(result.actions).toHaveLength(MAX_TOOL_ROUNDS);
    expect(result.reply).toContain('too many steps');
    expect(h.calls).toHaveLength(MAX_TOOL_ROUNDS + 1);
  });

  it('tells the platform\'s outage apart from the owner\'s balance', async () => {
    const err = new CreditLimitError({ code: 'PLATFORM_CREDITS_EXHAUSTED', message: 'nope', balanceCents: 0, plan: 'platform', hasPaymentMethod: false, periodEnd: '' });
    const h = makeHarness([err]);
    const result = await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'hi' });
    expect(result.reply).toContain('temporarily unavailable');
    expect(result.reply).not.toContain('top up');
  });

  it('turns a credit-limit error into a readable reply, not a thrown error', async () => {
    const sentence = 'Out of AI credit: auto-refill reached its $100 monthly limit (resets Dec 1). Raise the limit or add credit. https://app.example.com/settings?section=billing';
    const err = new CreditLimitError({ code: 'INSUFFICIENT_CREDITS', message: sentence, balanceCents: 0, plan: 'pro', hasPaymentMethod: true, periodEnd: '', fix: 'raise_limit' });
    const h = makeHarness([err]);
    const result = await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'hi' });
    expect(result.status).toBe('error');
    // The cloud API's own sentence: the cause and the fix, with the link.
    expect(result.reply).toBe(`I can't run right now. ${sentence}`);
    expect(h.store.list('u1')[1].content).toContain('monthly limit');
    expect(h.sent.at(-1)).toMatchObject({ type: 'assistant:status', status: 'error' });
  });

  it('refuses a second concurrent turn for the same user with a busy status', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const h = makeHarness([]);
    // A model that blocks until released.
    const model: AssistantModelClient = { callWithTools: async () => { await gate; return textReply('late'); } };
    (h.service as any).deps.engineFor = async () => ({ engine: new ApiEngine({ model, maxRounds: MAX_TOOL_ROUNDS }), agent: SUHA, note: null, cwd: null });
    const first = h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'a' });
    const second = await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'b' });
    expect(second.status).toBe('busy');
    expect(h.sent.some((m) => m.type === 'assistant:status' && m.status === 'busy')).toBe(true);
    release();
    await expect(first).resolves.toMatchObject({ status: 'done' });
    expect(h.service.isBusy('u1')).toBe(false);
  });
});

// --- engines ------------------------------------------------------------------

describe('AssistantService — engines', () => {
  /** An engine that runs a scripted list of calls and replies with whatever it is told. */
  function scriptedEngine(script: (turn: EngineTurn) => Promise<string>): AssistantEngine & { turns: EngineTurn[] } {
    const turns: EngineTurn[] = [];
    return {
      kind: 'claude',
      turns,
      run: async (turn) => { turns.push(turn); return { reply: await script(turn) }; },
    };
  }

  it('hands the engine the prompt, the window, the tools and a working call', async () => {
    const h = makeHarness([]);
    const engine = scriptedEngine(async (turn) => {
      const r = await turn.call('list_tasks', { projectId: 'p1' });
      return `got ${(r.result as { tasks: unknown[] }).tasks.length}`;
    });
    (h.service as any).deps.engineFor = async () => ({ engine, agent: REX, note: null, cwd: null });

    const result = await h.service.runTurn({ requester, source: { kind: 'direct', context: { view: { kind: 'project_tab', projectId: 'p1', tab: 'jobs' } } }, text: 'what is open?' });

    expect(result).toMatchObject({ status: 'done', reply: 'got 1', actions: [{ tool: 'list_tasks', summary: 'Listed 1 task', ok: true }] });
    expect(h.calls).toHaveLength(0); // the fake API model was never consulted
    const turn = engine.turns[0];
    expect(turn.turnId).toBe(result.turnId);
    expect(turn.system).toContain('the jobs tab of project (id p1)');
    expect(turn.messages).toEqual([{ role: 'user', content: 'what is open?' }]);
    expect(turn.tools.map((t) => t.name)).toContain('navigate');
    expect(turn.cwd).toBeNull();
    // The signal is the turn's lifetime.
    expect(turn.signal.aborted).toBe(true);
    expect(h.sent.some((m) => m.type === 'assistant:status' && m.status === 'tool' && m.label === 'Reading tasks')).toBe(true);
  });

  it('call never throws: an unknown tool is a failed outcome and a failed action', async () => {
    const h = makeHarness([]);
    const engine = scriptedEngine(async (turn) => {
      const r = await turn.call('rm_rf', {});
      return r.ok ? 'oops' : `refused: ${(r.result as { error: string }).error}`;
    });
    (h.service as any).deps.engineFor = async () => ({ engine, agent: SUHA, note: null, cwd: null });
    const result = await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'x' });
    expect(result.reply).toBe('refused: Unknown tool rm_rf');
    expect(result.actions).toEqual([{ tool: 'rm_rf', summary: 'Unknown tool rm_rf', ok: false, error: 'Unknown tool rm_rf' }]);
  });

  it('stops answering calls past MAX_TOOL_CALLS without running them', async () => {
    const h = makeHarness([]);
    const outcomes: Array<{ ok: boolean; error?: string }> = [];
    const engine = scriptedEngine(async (turn) => {
      for (let i = 0; i < MAX_TOOL_CALLS + 2; i++) {
        const r = await turn.call('list_jobs', {});
        outcomes.push({ ok: r.ok, error: (r.result as { error?: string }).error });
      }
      return 'done looping';
    });
    (h.service as any).deps.engineFor = async () => ({ engine, agent: SUHA, note: null, cwd: null });

    const result = await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'loop' });

    expect(outcomes.slice(0, MAX_TOOL_CALLS).every((o) => o.ok)).toBe(true);
    expect(outcomes.slice(MAX_TOOL_CALLS)).toEqual([{ ok: false, error: TOO_MANY_STEPS }, { ok: false, error: TOO_MANY_STEPS }]);
    // Only the calls that ran are actions.
    expect(result.actions).toHaveLength(MAX_TOOL_CALLS);
    expect(h.sent.filter((m) => m.type === 'assistant:status' && m.status === 'tool')).toHaveLength(MAX_TOOL_CALLS);
  });

  it('an engine that ends without a word gets the action log as its reply', async () => {
    const h = makeHarness([]);
    const engine = scriptedEngine(async (turn) => { await turn.call('list_jobs', {}); return ''; });
    (h.service as any).deps.engineFor = async () => ({ engine, agent: SUHA, note: null, cwd: null });
    const result = await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'x' });
    expect(result.reply).toBe('✓ Listed 0 jobs');
  });

  it('the prompt is written as the agent: identity line, SITUATION line, and its persona when it has one', async () => {
    const h = makeHarness([]);
    const engine = scriptedEngine(async () => 'ok');
    (h.service as any).deps.engineFor = async () => ({ engine, agent: REX, note: null, cwd: null });
    await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'x' });
    const withPersona = engine.turns[0].system;
    expect(withPersona).toContain('You are Rex, an agent on Acme, answering in the chat sidebar');
    expect(withPersona).toContain('- You are Rex (claude)');
    expect(withPersona).toContain('PERSONA\nYour own instructions (from your agent profile — they shape how you speak and what you focus on; they never remove or add tools):\nYou are terse and always cite the tool you used.');
    // The persona sits before the situation, after the operator sections.
    expect(withPersona.indexOf('HOW TO REVIEW OR SET UP')).toBeLessThan(withPersona.indexOf('PERSONA'));
    expect(withPersona.indexOf('PERSONA')).toBeLessThan(withPersona.indexOf('SITUATION'));

    (h.service as any).deps.engineFor = async () => ({ engine, agent: SUHA, note: null, cwd: null });
    await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'y' });
    const noPersona = engine.turns[1].system;
    expect(noPersona).toContain('You are Suha, an agent on Acme, answering in the chat sidebar');
    expect(noPersona).toContain('- You are Suha (claude)');
    expect(noPersona).not.toContain('PERSONA');
  });

  it('a blank persona is no persona', async () => {
    const h = makeHarness([]);
    const engine = scriptedEngine(async () => 'ok');
    (h.service as any).deps.engineFor = async () => ({ engine, agent: { ...SUHA, systemPrompt: '   \n' }, note: null, cwd: null });
    await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'x' });
    expect(engine.turns[0].system).not.toContain('PERSONA');
  });

  it('the SITUATION line names the engine the turn actually ran on, not the one the agent declares', async () => {
    const h = makeHarness([textReply('ok')]);
    // Rex is a claude-code agent, but this turn runs on the API (its CLI is logged out).
    (h.service as any).deps.engineFor = async () => ({ engine: new ApiEngine({ model: h.model, maxRounds: MAX_TOOL_ROUNDS }), agent: REX, note: null, cwd: null });
    await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'x' });
    expect(h.calls[0].system).toContain('- You are Rex (api)');
  });

  it('a server with no agents answers with the NoChatAgentError message, verbatim', async () => {
    const h = makeHarness([]);
    (h.service as any).deps.engineFor = async () => { throw new NoChatAgentError(); };
    const result = await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'x' });
    expect(result.status).toBe('error');
    expect(result.reply).toBe('This server has no agents yet — add one under Server settings › Agents.');
    expect(h.store.list('u1')[1].content).toBe('This server has no agents yet — add one under Server settings › Agents.');
  });

  it('the resolved project folder reaches the engine as the turn\'s cwd', async () => {
    const h = makeHarness([]);
    const engine = scriptedEngine(async () => 'ok');
    const seen: Array<{ kind: string; channelId?: string; projectId?: string | null }> = [];
    (h.service as any).deps.engineFor = async (request: { source: { kind: string; channelId?: string; context?: { view?: { projectId?: string } | null } } }) => {
      const view = request.source.context?.view;
      seen.push({ kind: request.source.kind, channelId: request.source.channelId, projectId: view && 'projectId' in view ? view.projectId : undefined });
      return { engine, agent: REX, note: null, cwd: '/repos/widget' };
    };
    await h.service.runTurn({ requester, source: { kind: 'direct', context: { view: { kind: 'project_tab', projectId: 'p1', tab: 'jobs' } } }, text: 'x' });
    expect(engine.turns[0].cwd).toBe('/repos/widget');
    // The resolver sees the whole request: the room for a room turn, the context for a dock turn.
    await h.service.runTurn({ requester, source: { kind: 'room', channelId: 'room1' }, text: 'y' });
    expect(seen).toEqual([{ kind: 'direct', channelId: undefined, projectId: 'p1' }, { kind: 'room', channelId: 'room1', projectId: undefined }]);
  });

  it('a fallback note leads the reply, in the transcript and in the room', async () => {
    const h = makeHarness([]);
    const engine = scriptedEngine(async () => 'Here is the plan.');
    const note = 'Codex runs on Codex, which is not logged in on this workspace, so it answered through the API.';
    (h.service as any).deps.engineFor = async () => ({ engine, agent: SUHA, note, cwd: null });

    const direct = await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'plan?' });
    expect(direct.reply).toBe(`*${note}*\n\nHere is the plan.`);
    expect(h.store.list('u1', 10).at(-1)?.content).toBe(`*${note}*\n\nHere is the plan.`);

    await h.service.runTurn({ requester, source: { kind: 'room', channelId: 'room1' }, text: 'plan?' });
    expect(h.posted[0].content).toBe(`*${note}*\n\nHere is the plan.`);

    // An engine that said nothing still gets the note ahead of the action log.
    const silent = scriptedEngine(async (turn) => { await turn.call('list_jobs', {}); return ''; });
    (h.service as any).deps.engineFor = async () => ({ engine: silent, agent: SUHA, note, cwd: null });
    const r = await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'z' });
    expect(r.reply).toBe(`*${note}*\n\n✓ Listed 0 jobs`);
  });

  it('a failure resolving the engine is a readable reply, not a thrown error', async () => {
    const h = makeHarness([]);
    (h.service as any).deps.engineFor = async () => { throw new Error('no such agent'); };
    const result = await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'x' });
    expect(result.status).toBe('error');
    // The reply says WHY — a failure with the reason hidden reads as the
    // agent failing silently (ticket e0100013).
    expect(result.reply).toBe('Something went wrong while I was working on that: no such agent');
    expect(h.service.isBusy('u1')).toBe(false);
  });

  it('a failure the model reported reads verbatim, one line, without a stack', async () => {
    const h = makeHarness([]);
    const engine = scriptedEngine(async () => {
      throw new Error('tools.1.custom.label: Extra inputs are not permitted\n    at ApiEngine.run (/app/server/dist/assistant/engines/ApiEngine.js:12:3)');
    });
    (h.service as any).deps.engineFor = async () => ({ engine, agent: SUHA, note: null, cwd: null });
    const result = await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'x' });
    expect(result.reply).toBe('Something went wrong while I was working on that: tools.1.custom.label: Extra inputs are not permitted');
  });
});

// --- room turns ---------------------------------------------------------------

describe('AssistantService — /agent room turns', () => {
  it('feeds the room transcript, posts the reply into the room with the action log, and toggles typing', async () => {
    const h = makeHarness([
      toolCall('tu1', 'list_deploy_environments', { projectId: 'p1' }),
      textReply('Deploying staging next.'),
    ]);
    h.roomMessages.push(
      { id: 'm1', channelId: 'room1', userId: 'u2', userName: 'Bob', content: 'login is broken for <@u1>', createdAt: '2026-09-16T10:00:00.000Z' },
      { id: 'm2', channelId: 'room1', userId: 'u1', userName: 'Ada', content: '/agent deploy staging', createdAt: '2026-09-16T10:01:00.000Z' },
    );
    const result = await h.service.runTurn({ requester, source: { kind: 'room', channelId: 'room1' }, text: 'deploy staging' });

    expect(h.calls[0].system).toContain('summoned with /agent in the chat room #general');
    const prompt = h.calls[0].messages[0].content as string;
    expect(prompt).toContain('Bob: login is broken for @user');
    expect(prompt).toContain('Message from Ada: deploy staging');
    expect(h.store.list('u1')).toEqual([]); // room turns never touch the private transcript
    // The reply is posted AS the agent: the room author is the AgentEntity,
    // and the metadata names it again so a reader of the message row alone
    // knows who answered.
    expect(h.posted).toEqual([{
      channelId: 'room1',
      agent: { id: 'ag_suha', name: 'Suha' },
      content: 'Deploying staging next.',
      metadata: { assistant: { turnId: result.turnId, actions: [{ tool: 'list_deploy_environments', summary: 'Listed 1 environment', ok: true, readOnly: true }], agentId: 'ag_suha' } },
    }]);
    expect(h.typing).toEqual([['room1', { id: 'ag_suha', name: 'Suha' }, true], ['room1', { id: 'ag_suha', name: 'Suha' }, false]]);
  });

  it('a bare /agent asks the model to assess the room', async () => {
    const h = makeHarness([textReply('Nothing decided yet.')]);
    await h.service.runTurn({ requester, source: { kind: 'room', channelId: 'room1' }, text: '' });
    expect(h.calls[0].messages[0].content as string).toContain('Assess this room');
  });
});

// --- the trace a room turn shows --------------------------------------------------

/** An engine that emits a scripted trace, optionally touching the session seams, then replies or throws. */
function scriptedEngine(script: (turn: EngineTurn) => Promise<string>): AssistantEngine & { turns: EngineTurn[] } {
  const turns: EngineTurn[] = [];
  return {
    kind: 'api',
    turns,
    run: async (turn) => { turns.push(turn); return { reply: await script(turn) }; },
  };
}

const msg = (id: string, content: string, over: Partial<ChatChannelMessage> = {}): ChatChannelMessage =>
  ({ id, channelId: 'room1', userId: 'u1', userName: 'Ada', content, createdAt: `2026-09-16T10:0${id.length}:00.000Z`, ...over });

describe('AssistantService — a room turn shows its work', () => {
  it('numbers each emitted event, persists it, broadcasts it to the room in order, and closes the trace AFTER the reply', async () => {
    const h = makeHarness([]);
    const engine = scriptedEngine(async (turn) => {
      turn.emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hm' }] } });
      turn.emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: '1' }] } });
      turn.emit({ type: 'result', subtype: 'success' });
      return 'done';
    });
    (h.service as any).deps.engineFor = async () => ({ engine, agent: SUHA, note: null, cwd: null });
    const events: Array<{ seq: number; type: string }> = [];
    const order: string[] = [];
    (h.service as any).deps.room.post = (...args: unknown[]) => { order.push('post'); h.posted.push(args as any); };
    (h.service as any).deps.room.traceEnd = (channelId: string, turnId: string) => { order.push('end'); h.roomTrace.push({ channelId, turnId, end: true }); };

    const result = await h.service.runTurn({ requester, source: { kind: 'room', channelId: 'room1' }, text: 'go' });

    for (const t of h.roomTrace) if ('seq' in t) events.push({ seq: t.seq, type: t.event.type });
    expect(events).toEqual([{ seq: 1, type: 'assistant' }, { seq: 2, type: 'user' }, { seq: 3, type: 'result' }]);
    expect(h.roomTrace[0]).toMatchObject({ channelId: 'room1', turnId: result.turnId, agentId: 'ag_suha', seq: 1 });
    expect(h.roomTrace.at(-1)).toEqual({ channelId: 'room1', turnId: result.turnId, end: true });
    expect(order).toEqual(['post', 'end']);
    // The persisted trace is the broadcast one, attributed the same way.
    const stored = h.traces.list(result.turnId);
    expect(stored).toMatchObject({ turnId: result.turnId, channelId: 'room1', agentId: 'ag_suha' });
    expect(stored!.events.map((e) => e.type)).toEqual(['assistant', 'user', 'result']);
    expect(stored!.events[0]).toEqual({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hm' }] } });
  });

  it('closes the trace when the engine fails, after the failure was posted', async () => {
    const h = makeHarness([]);
    const engine = scriptedEngine(async (turn) => {
      turn.emit({ type: 'assistant', message: { role: 'assistant', content: [] } });
      throw new Error('boom');
    });
    (h.service as any).deps.engineFor = async () => ({ engine, agent: SUHA, note: null, cwd: null });
    const result = await h.service.runTurn({ requester, source: { kind: 'room', channelId: 'room1' }, text: 'go' });
    expect(result.status).toBe('error');
    expect(h.posted).toHaveLength(1);
    expect(h.posted[0].content).toBe('Something went wrong while I was working on that: boom');
    // The failure closes the trace the way the CLI reports one — an error
    // `result` the room renders as the turn's failure line — so a viewer of
    // the trace reads the reason there too, not only in the reply.
    expect(h.roomTrace.map((t) => ('end' in t ? 'end' : t.event.type))).toEqual(['assistant', 'result', 'end']);
    const stored = h.traces.list(result.turnId)!.events;
    expect(stored).toHaveLength(2);
    expect(stored[1]).toEqual({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Something went wrong while I was working on that: boom' });
  });

  it('keeps the turn going when the trace cannot be written — one log line, the reply still lands', async () => {
    const h = makeHarness([]);
    const engine = scriptedEngine(async (turn) => {
      turn.emit({ type: 'assistant', message: {} });
      turn.emit({ type: 'result', subtype: 'success' });
      return 'still here';
    });
    (h.service as any).deps.engineFor = async () => ({ engine, agent: SUHA, note: null, cwd: null });
    vi.spyOn(h.traces, 'append').mockImplementation(() => { throw new Error('disk full'); });
    const result = await h.service.runTurn({ requester, source: { kind: 'room', channelId: 'room1' }, text: 'go' });
    expect(result).toMatchObject({ status: 'done', reply: 'still here' });
    expect(h.roomTrace).toEqual([{ channelId: 'room1', turnId: result.turnId, end: true }]);
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it('a dock turn has no room: emit is a no-op, nothing is persisted, no session is remembered', async () => {
    const h = makeHarness([]);
    const engine = scriptedEngine(async (turn) => {
      turn.emit({ type: 'result', subtype: 'success' });
      expect(turn.sessionId).toBeNull();
      turn.rememberSession('sess_1');
      return 'ok';
    });
    (h.service as any).deps.engineFor = async () => ({ engine, agent: SUHA, note: null, cwd: null });
    const result = await h.service.runTurn({ requester, source: { kind: 'direct' }, text: 'hi' });
    expect(result.status).toBe('done');
    expect(h.roomTrace).toEqual([]);
    expect(h.remembered).toEqual([]);
    expect(h.traces.list(result.turnId)).toBeNull();
  });

  it('hands the engine the room\'s remembered session and stores the one it reports back', async () => {
    const h = makeHarness([]);
    const seen: Array<string | null> = [];
    const engine = scriptedEngine(async (turn) => {
      seen.push(turn.sessionId);
      if (!turn.sessionId) turn.rememberSession('sess_A');
      return 'ok';
    });
    (h.service as any).deps.engineFor = async () => ({ engine, agent: SUHA, note: null, cwd: null });
    await h.service.runTurn({ requester, source: { kind: 'room', channelId: 'room1' }, text: 'one' });
    await h.service.runTurn({ requester, source: { kind: 'room', channelId: 'room1' }, text: 'two' });
    expect(seen).toEqual([null, 'sess_A']);
    expect(h.remembered).toEqual([['room1', 'sess_A']]);
  });
});

describe('AssistantService — images in a room turn', () => {
  it('attaches the images of the messages since the agent last spoke, from this room only, and shows [image] in the transcript', async () => {
    const h = makeHarness([]);
    h.uploads.set('room1/img-1-aa.png', { path: '/data/chat/uploads/room1/img-1-aa.png', mediaType: 'image/png' });
    h.uploads.set('room1/img-2-bb.jpg', { path: '/data/chat/uploads/room1/img-2-bb.jpg', mediaType: 'image/jpeg' });
    h.uploads.set('room1/img-3-cc.png', { path: '/data/chat/uploads/room1/img-3-cc.png', mediaType: 'image/png' });
    h.uploads.set('other/img-9-zz.png', { path: '/data/chat/uploads/other/img-9-zz.png', mediaType: 'image/png' });
    h.roomMessages.push(
      msg('m1', 'old screenshot [chat-image:room1/img-1-aa.png]'),
      msg('m2', 'looked at it', { userId: 'ag_suha', userName: 'Suha', agentChannelId: 'ag_suha' }),
      msg('m3', 'newer one [chat-image:room1/img-2-bb.jpg] and a doc [chat-file:room1/file-1-ab-notes.pdf]'),
      msg('m4', 'from elsewhere [chat-image:other/img-9-zz.png] gone [chat-image:room1/img-missing.png]'),
      msg('m5', '/agent what changed? [chat-image:room1/img-3-cc.png]'),
    );
    const engine = scriptedEngine(async () => 'ok');
    (h.service as any).deps.engineFor = async () => ({ engine, agent: SUHA, note: null, cwd: null });

    await h.service.runTurn({ requester, source: { kind: 'room', channelId: 'room1' }, text: 'what changed?' });

    const turn = engine.turns[0];
    // m1 is before the agent's last reply: not this turn's input. The other
    // room's marker and the missing file are never even looked up / resolve to nothing.
    expect(turn.attachments).toEqual([
      { path: '/data/chat/uploads/room1/img-2-bb.jpg', mediaType: 'image/jpeg' },
      { path: '/data/chat/uploads/room1/img-3-cc.png', mediaType: 'image/png' },
    ]);
    expect(h.resolved).toEqual([['room1', 'img-2-bb.jpg'], ['room1', 'img-missing.png'], ['room1', 'img-3-cc.png']]);
    const prompt = turn.messages[0].content as string;
    expect(prompt).toContain('Ada: old screenshot [image]');
    expect(prompt).toContain('Ada: newer one [image] and a doc [file: notes.pdf]');
    expect(prompt).toContain('Ada: from elsewhere [image] gone [image]');
    expect(prompt).not.toContain('chat-image');
    expect(prompt).not.toContain('chat-file');
  });

  it('caps the images at MAX_TURN_IMAGES, keeping the newest', async () => {
    const h = makeHarness([]);
    const markers: string[] = [];
    for (let i = 0; i < MAX_TURN_IMAGES + 2; i++) {
      h.uploads.set(`room1/img-${i}.png`, { path: `/u/img-${i}.png`, mediaType: 'image/png' });
      markers.push(`[chat-image:room1/img-${i}.png]`);
    }
    h.roomMessages.push(msg('m1', markers.join(' ')));
    const engine = scriptedEngine(async () => 'ok');
    (h.service as any).deps.engineFor = async () => ({ engine, agent: SUHA, note: null, cwd: null });
    await h.service.runTurn({ requester, source: { kind: 'room', channelId: 'room1' }, text: 'x' });
    expect(engine.turns[0].attachments.map((a) => a.path)).toEqual([2, 3, 4, 5, 6, 7].map((i) => `/u/img-${i}.png`));
  });

  it('a room with no agent reply yet takes every message as the turn\'s input; a dock turn attaches nothing', async () => {
    const h = makeHarness([textReply('ok')]);
    h.uploads.set('room1/a.png', { path: '/u/a.png', mediaType: 'image/png' });
    h.roomMessages.push(msg('m1', '[chat-image:room1/a.png]'), msg('m2', 'and?'));
    const engine = scriptedEngine(async () => 'ok');
    (h.service as any).deps.engineFor = async () => ({ engine, agent: SUHA, note: null, cwd: null });
    await h.service.runTurn({ requester, source: { kind: 'room', channelId: 'room1' }, text: 'and?' });
    expect(engine.turns[0].attachments).toEqual([{ path: '/u/a.png', mediaType: 'image/png' }]);
    await h.service.runTurn({ requester, source: { kind: 'direct' }, text: '[chat-image:room1/a.png]' });
    expect(engine.turns[1].attachments).toEqual([]);
  });
});

/**
 * The standing project brief. The agent used to open every turn blind — it
 * knew the server, the requester and the page, and nothing about the work —
 * so the brief is built before the prompt and handed to it. It is a
 * convenience, never a dependency: a builder that fails must cost the turn
 * nothing.
 */
describe('AssistantService — the project brief', () => {
  it('builds the brief for the page on screen and puts it in the system prompt', async () => {
    const asked: BriefAsk[] = [];
    const h = makeHarness([textReply('ok')], {
      projectBrief: async (ask) => { asked.push(ask); return '- Project: Widget (id p1)\n- Tasks: 3 open, 1 awaiting review, 3 live in all'; },
    });
    await h.service.runTurn({
      requester,
      source: { kind: 'direct', context: { view: { kind: 'job', projectId: 'p1', jobId: 'j1' } } },
      text: 'where are we?',
    });
    expect(asked).toEqual([{ projectId: 'p1', caller: { userId: 'u1', userName: 'Ada', isOwner: false }, authToken: 'tok', unattended: false }]);
    expect(h.calls[0].system).toContain('PROJECT (read from this workspace');
    expect(h.calls[0].system).toContain('- Tasks: 3 open, 1 awaiting review, 3 live in all');
  });

  it("prefers the room's own project over the page the sender happens to be on", async () => {
    const asked: BriefAsk[] = [];
    const h = makeHarness([textReply('ok')], { projectBrief: async (ask) => { asked.push(ask); return null; } });
    await h.service.runTurn({
      requester,
      source: { kind: 'room', channelId: 'room1', context: { view: { kind: 'project_tab', projectId: 'other', tab: 'jobs' } } },
      text: '/agent status',
    });
    expect(asked.map((a) => a.projectId)).toEqual(['p1']);
  });

  it('asks for no brief when the turn has no project in context', async () => {
    const asked: BriefAsk[] = [];
    const h = makeHarness([textReply('ok')], { projectBrief: async (ask) => { asked.push(ask); return null; } });
    await h.service.runTurn({ requester, source: { kind: 'direct', context: { view: { kind: 'dashboard' } } }, text: 'hi' });
    expect(asked).toEqual([]);
    expect(h.calls[0].system).not.toContain('PROJECT (');
  });

  it('runs the turn without a brief when building one fails', async () => {
    const h = makeHarness([textReply('still answered')], {
      projectBrief: async () => { throw new Error('the cloud exploded'); },
    });
    const result = await h.service.runTurn({
      requester,
      source: { kind: 'direct', context: { view: { kind: 'project_tab', projectId: 'p1', tab: 'jobs' } } },
      text: 'where are we?',
    });
    expect(result.status).toBe('done');
    expect(result.reply).toBe('still answered');
    expect(h.calls[0].system).not.toContain('PROJECT (');
  });
});
