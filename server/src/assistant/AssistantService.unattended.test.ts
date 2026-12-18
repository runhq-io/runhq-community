/**
 * A turn with NO BROWSER — a chat automation fired.
 *
 * Everything that shows is an ordinary room turn: the trace streams into the
 * room, the reply is posted there as the agent, the room's engine session is
 * resumed and remembered. Three things differ, and each is asserted here:
 *
 *  - an ACTION runs on this server (`UnattendedActionExecutor`) instead of in
 *    a browser, and a tool that needs a person is refused as a result the
 *    model reads — twice over: it is never offered, and it is refused if a
 *    resumed session replays it anyway;
 *  - the CHANNEL is the lock, not the user: a fire on a busy chat is skipped
 *    rather than queued, a person typing into a chat mid-run is told why, and
 *    a scheduled run never makes the person it acts as "busy";
 *  - nobody is at a keyboard, so there is no status line to move and no
 *    session token to read the cloud with.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { ASSISTANT_UNATTENDED_TOOLS, READ_TOOL, UNATTENDED_TOOL_REFUSAL, type AssistantServerMessage } from '@runhq/server-protocol';
import * as schema from '../db/schema.js';
import { AssistantService, NO_UNATTENDED_EXECUTOR, type AssistantRequester, type AssistantTurnRequest } from './AssistantService.js';
import type { ChatAgent } from './AgentOptions.js';
import { AssistantStore } from './AssistantStore.js';
import { TurnTraceStore } from './TurnTraceStore.js';
import { AssistantToolRegistry, type AssistantWorkspaceReads } from './AssistantToolRegistry.js';
import { ClientToolBridge } from './ClientToolBridge.js';
import { UnattendedActionExecutor, type UnattendedActionDeps } from './UnattendedActionExecutor.js';
import type { AssistantEngine, EngineTurn } from './engines/AssistantEngine.js';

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
  listTasks: async () => [],
  listJobs: () => [],
  getChannel: (id) => (id === 'room1' || id === 'room2' ? ({ id, name: id, projectId: 'p1' } as any) : null),
  roomMessages: () => [],
  memberName: () => undefined,
  hasServerPermission: () => true,
  hasChannelPermission: () => true,
};

const SUHA: ChatAgent = { id: 'ag_suha', name: 'Suha', character: 'woman', systemPrompt: null, model: null, starterTemplate: 'general' };

/** An engine that runs a script and reports what it was handed. */
function scriptedEngine(script: (turn: EngineTurn) => Promise<string>): AssistantEngine & { turns: EngineTurn[] } {
  const turns: EngineTurn[] = [];
  return { kind: 'api', turns, run: async (turn) => { turns.push(turn); return { reply: await script(turn) }; } };
}

/** A read that echoes the chat its turn is running in — how `ToolContext.channelId` is observed. */
const whereTool = {
  definition: {
    name: 'where_am_i',
    label: 'Reading the chat',
    annotations: READ_TOOL,
    description: 'A test-only read that reports the chat this turn is running in.',
    input_schema: { type: 'object' as const, properties: {} },
  },
  run: async (_input: Record<string, unknown>, c: { channelId: string | null }) => ({ ok: true, result: { channelId: c.channelId }, summary: 'Read the chat' }),
};

interface Harness {
  service: AssistantService;
  engine: AssistantEngine & { turns: EngineTurn[] };
  /** What the executor was asked to run, in order. */
  ran: Array<{ name: string; input: Record<string, unknown>; actor: { userId: string; userName: string } }>;
  /** Every bridged call — an unattended turn must never make one. */
  toClient: Array<{ clientId: string }>;
  posted: Array<{ channelId: string; content: string; metadata: Record<string, unknown> }>;
  sent: AssistantServerMessage[];
  traceEnds: string[];
  /** Every `room.working` call: the chat's activity as the turn lock moves. */
  working: Array<[string, boolean]>;
}

/** An attended-only server tool — how approve/reject/set-objective are declared. */
const approveTool = {
  definition: {
    name: 'approve_something',
    label: 'Approving',
    annotations: { readOnlyHint: false, destructiveHint: false },
    description: 'A test-only action that needs a person at the keyboard.',
    input_schema: { type: 'object' as const, properties: {} },
  },
  attendedOnly: true as const,
  run: vi.fn(async (_input: Record<string, unknown>, c: { unattended: boolean }) => ({ ok: true, result: { unattended: c.unattended }, summary: 'Approved' })),
};

function makeHarness(
  script: (turn: EngineTurn) => Promise<string>,
  opts: { executor?: boolean; isOwner?: (userId: string) => boolean } = {},
): Harness {
  const ran: Harness['ran'] = [];
  const toClient: Harness['toClient'] = [];
  const posted: Harness['posted'] = [];
  const sent: AssistantServerMessage[] = [];
  const traceEnds: string[] = [];
  const working: Array<[string, boolean]> = [];
  const db = makeDb();
  const engine = scriptedEngine(script);

  const executorDeps: UnattendedActionDeps = {
    permits: () => true,
    createJob: async (input) => { ran.push({ name: 'create_job', input: input as any, actor: input.actor }); return { jobId: 'j1', name: 'Fix login' }; },
    sendJobMessage: async (input) => { ran.push({ name: 'send_job_message', input: input as any, actor: input.actor }); return { delivered: true, jobName: 'Fix login', projectId: 'p1' }; },
    createTask: async (input) => { ran.push({ name: 'create_task', input: input as any, actor: input.actor }); return { taskId: 't1', title: input.title }; },
    updateTaskStatus: async (input) => { ran.push({ name: 'update_task_status', input: input as any, actor: input.actor }); return { taskId: input.taskId, status: input.status, title: 'Fix login' }; },
    openPullRequest: async (input) => { ran.push({ name: 'open_pull_request', input: input as any, actor: input.actor }); return { opened: true, prNumber: 7, url: 'https://gh/pr/7' }; },
    mergePullRequest: async (input) => { ran.push({ name: 'merge_pull_request', input: input as any, actor: input.actor }); return { merged: true, message: 'Merged' }; },
    deployProject: async (input) => { ran.push({ name: 'deploy_project', input: input as any, actor: input.actor }); return { recordId: 'd1', environmentName: 'staging' }; },
  };

  const service = new AssistantService({
    serverId: 's1',
    serverName: () => 'Acme',
    engineFor: async () => ({ engine, agent: SUHA, note: null, cwd: null }),
    tools: new AssistantToolRegistry(reads, {
      serverId: 's1',
      modules: [],
      tools: [whereTool as any],
    }),
    moduleDescriptions: () => '- tasks: (test modules)',
    bridge: new ClientToolBridge({ sendToClient: (clientId) => { toClient.push({ clientId }); return true; }, timeoutMs: 100 }),
    ...(opts.executor === false ? {} : { unattended: new UnattendedActionExecutor(executorDeps) }),
    store: new AssistantStore(db, 's1'),
    traces: new TurnTraceStore(db),
    room: {
      get: (id) => { const ch = reads.getChannel(id); return ch ? ({ ...ch, assistantSessionId: null } as any) : ch; },
      recentMessages: () => [],
      memberName: () => undefined,
      post: (channelId, _agent, content, metadata) => posted.push({ channelId, content, metadata }),
      typing: () => {},
      trace: () => {},
      traceEnd: (_channelId, turnId) => traceEnds.push(turnId),
      working: (channelId, on) => working.push([channelId, on]),
      rememberSession: () => {},
      resolveUpload: () => null,
    },
    isAdmin: () => false,
    ...(opts.isOwner ? { isOwner: opts.isOwner } : {}),
    sendToUser: (_userId, message) => sent.push(message),
  });
  return { service, engine, ran, toClient, posted, sent, traceEnds, working };
}

const attended: AssistantRequester = { clientId: 'c1', userId: 'u1', userName: 'Ada', isOwner: false, authToken: 'tok' };
const fire = { channelId: 'room1', text: 'the job landed — merge and deploy it', actor: { userId: 'u1', userName: 'Ada' } };

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

// --- routing ------------------------------------------------------------------

describe('an unattended turn runs its actions on this server', () => {
  it('routes a client tool to the executor, never to the bridge, and logs the action the browser would have logged', async () => {
    let outcome: unknown;
    const h = makeHarness(async (turn) => {
      outcome = await turn.call('create_job', { projectId: 'p1', taskId: 't1' });
      return 'Started it.';
    });

    const result = await h.service.runUnattendedTurn(fire);

    expect(result.status).toBe('done');
    expect(h.ran).toEqual([{ name: 'create_job', input: { actor: fire.actor, projectId: 'p1', coder: 'claude-code', taskId: 't1' }, actor: fire.actor }]);
    // No browser was asked anything.
    expect(h.toClient).toEqual([]);
    expect(outcome).toMatchObject({ ok: true, result: { jobId: 'j1' } });
    // The action reads exactly as an attended one: the executor's own summary
    // and the surface it acted on, narrowed by the protocol.
    expect(result.actions).toEqual([{
      tool: 'create_job',
      summary: 'Started job "Fix login"',
      ok: true,
      target: { kind: 'job', projectId: 'p1', jobId: 'j1' },
    }]);
    // The chat is the log: the reply is in the room with its action log.
    expect(h.posted).toHaveLength(1);
    expect(h.posted[0]).toMatchObject({ channelId: 'room1', content: 'Started it.' });
    expect((h.posted[0].metadata as any).assistant.actions).toEqual(result.actions);
    expect(h.traceEnds).toEqual([result.turnId]);
  });

  it('acts as the person who armed the automation, with no session token and the owner flag resolved for them', async () => {
    const seen: AssistantTurnRequest[] = [];
    const h = makeHarness(async (turn) => { await turn.call('deploy_project', { projectId: 'p1', environmentId: 'e1' }); return 'Deploying.'; }, {
      isOwner: (userId) => userId === 'u1',
    });
    (h.service as any).deps.engineFor = async (request: AssistantTurnRequest) => { seen.push(request); return { engine: h.engine, agent: SUHA, note: null, cwd: null }; };

    await h.service.runUnattendedTurn(fire);

    expect(seen[0].requester).toEqual({ clientId: null, authToken: null, userId: 'u1', userName: 'Ada', isOwner: true });
    expect(h.ran[0].actor).toEqual({ userId: 'u1', userName: 'Ada' });
    // The prompt is written for that person, not for the server.
    expect(h.engine.turns[0].system).toContain('Ada');
  });

  it('takes nobody for the owner when no predicate is wired', async () => {
    const seen: AssistantTurnRequest[] = [];
    const h = makeHarness(async () => 'ok');
    (h.service as any).deps.engineFor = async (request: AssistantTurnRequest) => { seen.push(request); return { engine: h.engine, agent: SUHA, note: null, cwd: null }; };
    await h.service.runUnattendedTurn(fire);
    expect(seen[0].requester.isOwner).toBe(false);
  });

  it('offers the model only the actions it can run, and refuses the rest if a resumed session replays one', async () => {
    let refused: unknown;
    const h = makeHarness(async (turn) => {
      refused = await turn.call('navigate', { target: { kind: 'dashboard' } });
      return 'I could not open that.';
    });

    const result = await h.service.runUnattendedTurn(fire);

    // Gate one: it was never on the menu.
    const offered = h.engine.turns[0].tools.map((t) => t.name);
    expect(offered).toContain('create_job');
    expect(offered).not.toContain('navigate');
    expect(offered.filter((n) => !['where_am_i', 'get_project_readiness', 'get_workspace_overview', 'read_room_messages'].includes(n)))
      .toEqual(ASSISTANT_UNATTENDED_TOOLS.map((t) => t.name));
    // Gate two: called anyway, it is a refusal the model READS, not a throw.
    expect(refused).toEqual({ ok: false, result: { error: UNATTENDED_TOOL_REFUSAL } });
    expect(h.toClient).toEqual([]);
    expect(h.ran).toEqual([]);
    expect(result.actions).toEqual([{ tool: 'navigate', summary: 'Opening the page failed', ok: false, error: UNATTENDED_TOOL_REFUSAL }]);
    expect(result.status).toBe('done');
  });

  it('says so honestly when this deployment wired no executor at all', async () => {
    let outcome: unknown;
    const h = makeHarness(async (turn) => { outcome = await turn.call('create_job', { projectId: 'p1', prompt: 'go' }); return 'ok'; }, { executor: false });
    await h.service.runUnattendedTurn(fire);
    expect(outcome).toEqual({ ok: false, result: { error: NO_UNATTENDED_EXECUTOR } });
  });

  it('still reads: a server tool runs exactly as it does in an attended turn', async () => {
    let read: unknown;
    const h = makeHarness(async (turn) => { read = await turn.call('where_am_i', {}); return 'ok'; });
    await h.service.runUnattendedTurn(fire);
    expect(read).toEqual({ ok: true, result: { channelId: 'room1' } });
  });

  it('moves no status line — there is no socket that asked', async () => {
    const h = makeHarness(async (turn) => { await turn.call('create_job', { projectId: 'p1', prompt: 'go' }); return 'ok'; });
    await h.service.runUnattendedTurn(fire);
    expect(h.sent).toEqual([]);
  });
});

// --- the chat the turn is running in ------------------------------------------

describe('ToolContext.channelId — the chat a tool can default to', () => {
  it('is the room on a room turn and null on a dock turn', async () => {
    const seen: Array<string | null> = [];
    const h = makeHarness(async (turn) => {
      const r = await turn.call('where_am_i', {});
      seen.push((r.result as { channelId: string | null }).channelId);
      return 'ok';
    });
    await h.service.runTurn({ requester: attended, source: { kind: 'room', channelId: 'room1' }, text: 'x' });
    await h.service.runTurn({ requester: attended, source: { kind: 'direct' }, text: 'x' });
    expect(seen).toEqual(['room1', null]);
  });
});

// --- concurrency ----------------------------------------------------------------

describe('one turn per chat, whoever asked', () => {
  /** The FIRST turn blocks until released, so a second one meets it running. */
  function gated() {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let held = false;
    const h = makeHarness(async () => {
      if (held) return 'ok';
      held = true;
      await gate;
      return 'late';
    });
    return { h, release };
  }

  it('skips an unattended fire on a busy chat instead of queueing it, and starts nothing', async () => {
    const { h, release } = gated();
    const first = h.service.runUnattendedTurn(fire);
    await vi.waitFor(() => expect(h.engine.turns).toHaveLength(1));

    const second = await h.service.runUnattendedTurn(fire);
    expect(second.status).toBe('busy');
    expect(second.reply).toBeNull();
    // Nothing was started: no second engine run, nothing posted, no status.
    expect(h.engine.turns).toHaveLength(1);
    expect(h.sent).toEqual([]);

    release();
    await expect(first).resolves.toMatchObject({ status: 'done' });
    // The lock is released, so the next fire runs.
    expect(h.service.isChannelBusy('room1')).toBe(false);
    await expect(h.service.runUnattendedTurn(fire)).resolves.toMatchObject({ status: 'done' });
  });

  it('tells a person typing into that chat why the agent is not answering them', async () => {
    const { h, release } = gated();
    const first = h.service.runUnattendedTurn(fire);
    await vi.waitFor(() => expect(h.engine.turns).toHaveLength(1));

    const attempt = await h.service.runTurn({ requester: attended, source: { kind: 'room', channelId: 'room1' }, text: 'hello?' });
    expect(attempt.status).toBe('busy');
    expect(h.sent.at(-1)).toMatchObject({ type: 'assistant:status', status: 'busy', label: 'The agent is finishing a scheduled run in this chat — your message will have to wait for it' });

    release();
    await first;
  });

  it('does not make the person it acts as busy: their own chats still answer them', async () => {
    const { h, release } = gated();
    const first = h.service.runUnattendedTurn(fire);
    await vi.waitFor(() => expect(h.engine.turns).toHaveLength(1));

    // The automation runs AS u1, but u1 is not the one who is busy.
    expect(h.service.isBusy('u1')).toBe(false);
    const elsewhere = await h.service.runTurn({ requester: attended, source: { kind: 'room', channelId: 'room2' }, text: 'hi' });
    expect(elsewhere.status).toBe('done');
    const dock = await h.service.runTurn({ requester: attended, source: { kind: 'direct' }, text: 'hi' });
    expect(dock.status).toBe('done');

    release();
    await first;
  });

  it('holds the channel for an ATTENDED room turn too — two turns must not fork the room\'s session', async () => {
    const { h, release } = gated();
    const first = h.service.runTurn({ requester: attended, source: { kind: 'room', channelId: 'room1' }, text: 'a' });
    await vi.waitFor(() => expect(h.engine.turns).toHaveLength(1));

    const other = { ...attended, clientId: 'c2', userId: 'u2', userName: 'Bob' };
    const second = await h.service.runTurn({ requester: other, source: { kind: 'room', channelId: 'room1' }, text: 'b' });
    expect(second.status).toBe('busy');
    expect(h.sent.at(-1)).toMatchObject({ status: 'busy', label: 'Still working on the previous message in this chat' });
    // And a fire on it is skipped for the same reason.
    expect((await h.service.runUnattendedTurn(fire)).status).toBe('busy');

    release();
    await expect(first).resolves.toMatchObject({ status: 'done' });
    expect(h.service.isChannelBusy('room1')).toBe(false);
    expect(h.service.isBusy('u1')).toBe(false);
  });

  it('whenChannelIdle resolves once the room\'s turn has ended, and at once for an idle room (R100)', async () => {
    const { h, release } = gated();
    await expect(h.service.whenChannelIdle('room1')).resolves.toBeUndefined();
    const first = h.service.runUnattendedTurn(fire);
    await vi.waitFor(() => expect(h.engine.turns).toHaveLength(1));
    let idle = false;
    const waiting = h.service.whenChannelIdle('room1').then(() => { idle = true; });
    await new Promise((r) => setTimeout(r, 10));
    expect(idle).toBe(false);
    release();
    await first;
    await waiting;
    expect(idle).toBe(true);
    expect(h.service.isChannelBusy('room1')).toBe(false);
  });

  it('reports the room working for exactly as long as a turn holds it — a refused turn moves nothing', async () => {
    const { h, release } = gated();
    const first = h.service.runTurn({ requester: attended, source: { kind: 'room', channelId: 'room1' }, text: 'a' });
    await vi.waitFor(() => expect(h.engine.turns).toHaveLength(1));
    expect(h.working).toEqual([['room1', true]]);

    // Busy: refused before it took anything, so it must not release the room
    // the first turn still holds.
    expect((await h.service.runUnattendedTurn(fire)).status).toBe('busy');
    expect(h.working).toEqual([['room1', true]]);

    release();
    await first;
    expect(h.working).toEqual([['room1', true], ['room1', false]]);
    // A direct (dock) turn holds no room.
    await h.service.runTurn({ requester: attended, source: { kind: 'direct' }, text: 'hi' });
    expect(h.working).toHaveLength(2);
  });

  it('reports the room idle again when a turn fails', async () => {
    const h = makeHarness(async () => { throw new Error('boom'); });
    await h.service.runUnattendedTurn(fire);
    expect(h.working).toEqual([['room1', true], ['room1', false]]);
  });

  it('releases the channel when a turn fails', async () => {
    const h = makeHarness(async () => { throw new Error('boom'); });
    const result = await h.service.runUnattendedTurn(fire);
    expect(result.status).toBe('error');
    expect(h.service.isChannelBusy('room1')).toBe(false);
    // The failure is still posted into the room, as an attended one would be.
    expect(h.posted).toHaveLength(1);
  });
});

describe('attended-only server tools', () => {
  function harnessWith(script: (turn: EngineTurn) => Promise<string>) {
    const h = makeHarness(script);
    // The harness's registry, rebuilt with the attended-only tool beside the probe.
    (h.service as any).deps.tools = new AssistantToolRegistry(reads, {
      serverId: 's1', modules: [], tools: [whereTool as any, approveTool as any],
    });
    return h;
  }

  it('is not offered to an unattended turn, and refused with UNATTENDED_TOOL_REFUSAL when a resumed session replays it', async () => {
    approveTool.run.mockClear();
    let offered: string[] = [];
    let outcome: unknown;
    const h = harnessWith(async (turn) => {
      offered = turn.tools.map((t) => t.name);
      outcome = await turn.call('approve_something', {});
      return 'Could not.';
    });
    await h.service.runUnattendedTurn(fire);
    expect(offered).not.toContain('approve_something');
    expect(offered).toContain('where_am_i');
    expect(outcome).toEqual({ ok: false, result: { error: UNATTENDED_TOOL_REFUSAL } });
    expect(approveTool.run).not.toHaveBeenCalled();
  });

  it('is offered and runs, told it is attended, with a person at the keyboard', async () => {
    approveTool.run.mockClear();
    let outcome: unknown;
    const h = harnessWith(async (turn) => { outcome = await turn.call('approve_something', {}); return 'Done.'; });
    await h.service.runTurn({ requester: attended, source: { kind: 'room', channelId: 'room1' }, text: 'approve it' });
    expect(outcome).toEqual({ ok: true, result: { unattended: false } });
  });

  it('a read in an unattended turn is told it is unattended', async () => {
    let seen: unknown;
    const probe = { ...whereTool, run: async (_i: Record<string, unknown>, c: { unattended: boolean }) => { seen = c.unattended; return { ok: true, result: {}, summary: 'ok' }; } };
    const h = makeHarness(async (turn) => { await turn.call('where_am_i', {}); return 'ok'; });
    (h.service as any).deps.tools = new AssistantToolRegistry(reads, {
      serverId: 's1', modules: [], tools: [probe as any],
    });
    await h.service.runUnattendedTurn(fire);
    expect(seen).toBe(true);
  });
});
