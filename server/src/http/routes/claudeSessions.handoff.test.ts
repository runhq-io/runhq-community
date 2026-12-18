/**
 * The handoff routes and the terminal-aware parts of instance creation.
 *
 * Driven against a real transcript directory, the real session manager with a
 * fake `claude` spawn, a fake terminal manager (what the routes read from it
 * is a handful of fields), and a hand-built process tree. The assertions are
 * the safety properties: the terminal's own conversation is the one opened,
 * a conversation a terminal holds cannot be attached to behind its back, and
 * the old writer is gone before the new one starts.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { createClaudeSessionRoutes } from './claudeSessions.js';
import { createInstanceRoutes } from './instances.js';
import { ClaudeSessionCatalog } from '../../services/claudeSessions/ClaudeSessionCatalog.js';
import { projectSlug } from '../../services/claudeSessions/transcriptPaths.js';
import { ClaudeCodeSessionManager, type ClaudeChild } from '../../services/ClaudeCodeSessionManager.js';
import type { ProcInfo, ProcSnapshot } from '../../services/procTree.js';
import type { TerminalSessionState } from '../../services/TerminalSessionManager.js';
import type { RouteDeps, Variables } from './deps.js';

const SID = '0e000016-0000-4000-8000-000000000000';
const OTHER = 'bbbbbbbb-1111-2222-3333-444444444444';

class SilentChild extends EventEmitter implements ClaudeChild {
  pid = 1;
  stdin = { write: () => true };
  stdout = { on: () => undefined };
  stderr = { on: () => undefined };
  kill() {
    setTimeout(() => this.emit('exit', 0), 1);
    return true;
  }
}

let home: string;
let worktree: string;
let transcripts: string;
let manager: ClaudeCodeSessionManager;
let spawnArgs: string[][];
let procs: ProcInfo[];
let killed: number[];
let typed: string[];
let terminalStates: Map<string, TerminalSessionState>;
let events: Array<{ type: string; agentId: string; payload: unknown }>;

function snapshot(): ProcSnapshot {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const children = (pid: number) => procs.filter((p) => p.ppid === pid).map((p) => p.pid);
  return {
    infoOf: (pid) => byPid.get(pid),
    childrenOf: children,
    descendantsOf(pid) {
      const out: ProcInfo[] = [];
      const queue = children(pid);
      while (queue.length) {
        const next = queue.shift()!;
        const info = byPid.get(next);
        if (info) out.push(info);
        queue.push(...children(next));
      }
      return out;
    },
    cwdOf: () => worktree,
    openFilesOf: () => [],
  };
}

function line(record: Record<string, unknown>): string {
  return JSON.stringify({ cwd: worktree, timestamp: '2026-09-01T12:00:00.000Z', ...record }) + '\n';
}

function app(): Hono<{ Variables: Variables }> {
  const terminalManager = {
    getSession: (id: string) =>
      id === 'terminal-1' || id === 'terminal-2'
        ? { id, agentId: 'chan-1', cwd: worktree, pty: { pid: id === 'terminal-1' ? 100 : 200 }, claudeHomeDir: home }
        : id === 'terminal-3'
          // Another channel's terminal. Ids are a process-wide counter that
          // restarts with the server, so a client's remembered id can name
          // this one after a reboot.
          ? { id, agentId: 'chan-2', cwd: worktree, pty: { pid: 300 }, claudeHomeDir: home }
          : undefined,
    getSessionsForAgent: (agentId: string) =>
      agentId === 'chan-1' ? [{ id: 'terminal-1' }, { id: 'terminal-2' }] : [],
    getState: (id: string) => terminalStates.get(id) ?? null,
    write: (id: string, data: string) => {
      typed.push(`${id}:${data}`);
      return true;
    },
    probeNow: () => undefined,
    expectedClaudeSessionIdFor: () => null,
  };
  const deps = {
    config: { authMode: 'token', serverId: 'ws_t', dataDir: home, flags: { CLAUDE_CODE_TAB: true } },
    roleService: {
      resolveAgentPermissions: () => ({ view_agent: true, interact_agent: true }),
      hasPermission: () => false,
      hasAgentPermission: () => true,
    },
    channelService: { get: (id: string) => (id === 'chan-1' ? { projectId: 'p1' } : null) },
    projectService: { get: () => ({ startingFolder: worktree }) },
    jobService: { listByChannel: () => [{ id: 'job-1', projectId: 'p1', gitWorktreePath: worktree, todoId: 'todo-9' }] },
    claudeCodeManager: manager,
    terminalManager,
    eventBus: { emit: (type: string, agentId: string, payload: unknown) => events.push({ type, agentId, payload }) },
  } as unknown as RouteDeps;
  const catalog = new ClaudeSessionCatalog({ homeDir: home });

  const a = new Hono<{ Variables: Variables }>();
  a.use('*', async (c, next) => {
    c.set('userId', 'u1');
    c.set('isOwner', false);
    await next();
  });
  a.route('', createClaudeSessionRoutes(deps, catalog, {
    snapshot,
    kill: (pid) => {
      killed.push(pid);
      procs = procs.filter((p) => p.pid !== pid);
    },
    isAlive: (pid) => procs.some((p) => p.pid === pid),
    sleep: () => Promise.resolve(),
    termGraceMs: 50,
  }));
  a.route('', createInstanceRoutes(deps, catalog));
  return a;
}

const idleState = (): TerminalSessionState => ({ cwd: worktree, title: null, isRunning: false, currentCommand: null, claude: null, claudeUnidentified: false, codex: null, codexUnidentified: false, waitingForInput: null });

function claudeRunningIn(terminalId: string, sessionId: string, name: string | null = 'task:todo-9'): void {
  const shellPid = terminalId === 'terminal-1' ? 100 : 200;
  const pid = shellPid + 50;
  procs.push({ pid, ppid: shellPid, comm: 'claude', starttime: '77', argv: ['claude'] });
  fs.mkdirSync(path.join(home, '.claude', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId, cwd: worktree, procStart: '77', name, status: 'idle' }));
  terminalStates.set(terminalId, {
    ...idleState(),
    isRunning: true,
    currentCommand: 'claude',
    claude: { pid, procStart: '77', claudeSessionId: sessionId, name, activity: 'idle', cwd: worktree, source: 'registry' },
  });
}

async function post(a: Hono<{ Variables: Variables }>, url: string, body: unknown) {
  const res = await a.request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-routes-'));
  worktree = path.join(home, 'worktrees', 'ticket-x');
  fs.mkdirSync(worktree, { recursive: true });
  worktree = fs.realpathSync(worktree);
  transcripts = path.join(home, '.claude', 'projects', projectSlug(worktree));
  fs.mkdirSync(transcripts, { recursive: true });
  spawnArgs = [];
  manager = new ClaudeCodeSessionManager({
    spawnFn: (_bin, args) => {
      spawnArgs.push(args);
      return new SilentChild();
    },
    defaultCwd: '/unused',
    followerFactory: () => Object.assign(new EventEmitter(), { start() {}, stop() {} }),
  });
  procs = [
    { pid: 100, ppid: 1, comm: 'bash', starttime: '1', argv: ['/bin/bash'] },
    { pid: 200, ppid: 1, comm: 'bash', starttime: '2', argv: ['/bin/bash'] },
  ];
  killed = [];
  typed = [];
  events = [];
  terminalStates = new Map([['terminal-1', idleState()], ['terminal-2', idleState()]]);
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe('GET /agents/:id/claude/sessions — who holds what', () => {
  it('names the terminal driving a conversation, and flags the job\'s own conversation', async () => {
    fs.writeFileSync(path.join(transcripts, `${SID}.jsonl`), line({ type: 'custom-title', customTitle: 'task:todo-9' }) + line({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'go' } }));
    fs.writeFileSync(path.join(transcripts, `${OTHER}.jsonl`), line({ type: 'user', uuid: 'u2', message: { role: 'user', content: 'side quest' } }));
    claudeRunningIn('terminal-2', SID);

    const res = await app().request('/agents/chan-1/claude/sessions');
    const body = await res.json();
    expect(body.jobSessionName).toBe('task:todo-9');
    const bySid = Object.fromEntries(body.sessions.map((s: { sessionId: string }) => [s.sessionId, s]));
    expect(bySid[SID]).toMatchObject({ liveTerminalId: 'terminal-2', liveInstanceId: null, isJobConversation: true, name: 'task:todo-9' });
    expect(bySid[OTHER]).toMatchObject({ liveTerminalId: null, isJobConversation: false });
  });
});

describe('POST /agents/:id/instances (claude-code) with a terminal in the picture', () => {
  it('refuses to attach to a conversation a terminal is driving, naming the terminal', async () => {
    fs.writeFileSync(path.join(transcripts, `${SID}.jsonl`), line({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'go' } }));
    claudeRunningIn('terminal-1', SID);
    const { status, body } = await post(app(), '/agents/chan-1/instances', { modalityType: 'claude-code', params: { resumeSessionId: SID } });
    expect(status).toBe(409);
    expect(body).toMatchObject({ code: 'CLAUDE_SESSION_BUSY', heldByTerminalId: 'terminal-1' });
    expect(spawnArgs).toEqual([]);
  });

  it('opens a mirror of the terminal\'s conversation: its history, its file, bound to the terminal, no process', async () => {
    const seeded = line({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'go' } });
    fs.writeFileSync(path.join(transcripts, `${SID}.jsonl`), seeded);
    claudeRunningIn('terminal-1', SID);

    const { status, body } = await post(app(), '/agents/chan-1/instances', { modalityType: 'claude-code', params: { mirrorTerminalId: 'terminal-1' } });
    expect(status).toBe(200);
    expect(body).toMatchObject({ success: true, kind: 'mirror', terminalId: 'terminal-1', claudeSessionId: SID, cwd: worktree });
    expect(spawnArgs).toEqual([]);
    const replay = manager.getReplay(body.instanceId)!;
    expect(replay.kind).toBe('mirror');
    expect(replay.events.map((e) => e.type)).toEqual(['runhq:session', 'user', 'runhq:history']);
    expect(replay.events[2]).toMatchObject({ inFlight: true }); // a prompt with no answer yet
    expect(events.find((e) => e.type === 'instance:created')?.payload).toMatchObject({ state: { kind: 'mirror', terminalId: 'terminal-1' } });
  });

  it('cannot mirror a terminal that is not running claude, and says which case it is', async () => {
    const idle = await post(app(), '/agents/chan-1/instances', { modalityType: 'claude-code', params: { mirrorTerminalId: 'terminal-1' } });
    expect(idle.status).toBe(409);
    expect(idle.body.code).toBe('NO_CLAUDE_IN_TERMINAL');

    terminalStates.set('terminal-1', { ...idleState(), isRunning: true, currentCommand: 'claude', claudeUnidentified: true });
    const unknown = await post(app(), '/agents/chan-1/instances', { modalityType: 'claude-code', params: { mirrorTerminalId: 'terminal-1' } });
    expect(unknown.status).toBe(409);
    expect(unknown.body.code).toBe('CLAUDE_UNIDENTIFIED');
  });

  it('binds a fresh chat to the terminal pane it was started from', async () => {
    const { status, body } = await post(app(), '/agents/chan-1/instances', { modalityType: 'claude-code', params: { terminalId: 'terminal-1' } });
    expect(status).toBe(200);
    expect(body).toMatchObject({ kind: 'process', terminalId: 'terminal-1' });
    expect(manager.getSession(body.instanceId)?.terminalId).toBe('terminal-1');
  });

  it("refuses to bind a chat to another channel's terminal, and starts nothing", async () => {
    // Seen live: after a server restart a client sent its pre-boot terminal
    // id, which now named a terminal in a different channel. The chat was
    // created, took the job's own conversation, and was bound to a pane this
    // channel never renders — "already open in another chat or terminal" for
    // everyone, with nowhere to go.
    fs.writeFileSync(path.join(transcripts, `${SID}.jsonl`), line({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'go' } }));
    const { status, body } = await post(app(), '/agents/chan-1/instances', { modalityType: 'claude-code', params: { terminalId: 'terminal-3', resumeSessionId: SID } });
    expect(status).toBe(404);
    expect(body).toMatchObject({ success: false, code: 'TERMINAL_NOT_FOUND' });
    expect(spawnArgs).toEqual([]);
    expect(manager.liveInstanceFor(worktree, SID)).toBeUndefined();
    expect(events).toEqual([]);
  });

  it('refuses a terminal id that names nothing, the same way', async () => {
    const { status, body } = await post(app(), '/agents/chan-1/instances', { modalityType: 'claude-code', params: { terminalId: 'terminal-9' } });
    expect(status).toBe(404);
    expect(body).toMatchObject({ success: false, code: 'TERMINAL_NOT_FOUND' });
    expect(spawnArgs).toEqual([]);
  });
});

describe('POST /agents/:id/claude/takeover', () => {
  it('stops the terminal\'s claude, then attaches a process to THAT conversation with its history', async () => {
    fs.writeFileSync(path.join(transcripts, `${SID}.jsonl`), line({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'go' } }) + line({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', id: 'm1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } }));
    claudeRunningIn('terminal-1', SID);

    const { status, body } = await post(app(), '/agents/chan-1/claude/takeover', { terminalId: 'terminal-1' });
    expect(status).toBe(200);
    expect(body).toMatchObject({ success: true, claudeSessionId: SID, resumed: true, stoppedTerminalClaude: true, cwd: worktree });
    expect(killed).toEqual([150]);
    expect(spawnArgs[0]).toEqual(expect.arrayContaining(['--resume', SID]));
    expect(manager.getReplay(body.instanceId)!.events.map((e) => e.type)).toEqual(['runhq:session', 'user', 'assistant', 'runhq:history', 'runhq:settings']);
    expect(events.find((e) => e.type === 'instance:created')?.payload).toMatchObject({ instanceId: body.instanceId, state: { kind: 'process', terminalId: 'terminal-1' } });
  });

  it('attaches the named conversation to an idle terminal without killing anything', async () => {
    fs.writeFileSync(path.join(transcripts, `${SID}.jsonl`), line({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'earlier' } }));
    const { status, body } = await post(app(), '/agents/chan-1/claude/takeover', { terminalId: 'terminal-1', claudeSessionId: SID });
    expect(status).toBe(200);
    expect(body).toMatchObject({ claudeSessionId: SID, stoppedTerminalClaude: false, resumed: true });
    expect(killed).toEqual([]);
  });

  it('maps refusals to statuses the client can act on', async () => {
    expect((await post(app(), '/agents/chan-1/claude/takeover', { terminalId: 'terminal-9' })).status).toBe(404);
    expect((await post(app(), '/agents/chan-1/claude/takeover', { terminalId: 'terminal-1' })).body.code).toBe('NO_CONVERSATION');
    expect((await post(app(), '/agents/chan-1/claude/takeover', { terminalId: 'terminal-1', claudeSessionId: 'nope' })).status).toBe(400);
    expect((await post(app(), '/agents/chan-1/claude/takeover', {})).status).toBe(400);
  });
});

describe('POST /agents/:id/claude/release', () => {
  it('closes the chat process and resumes the conversation in its terminal', async () => {
    const created = await post(app(), '/agents/chan-1/instances', { modalityType: 'claude-code', params: { terminalId: 'terminal-1' } });
    const instanceId = created.body.instanceId as string;
    const sid = created.body.claudeSessionId as string;

    const { status, body } = await post(app(), '/agents/chan-1/claude/release', { instanceId });
    expect(status).toBe(200);
    expect(body).toEqual({ success: true, claudeSessionId: sid, terminalId: 'terminal-1', resumeCommand: `claude --resume ${sid}` });
    expect(typed).toEqual([`terminal-1:claude --resume ${sid}\r`]);
    expect(manager.getSession(instanceId)).toBeUndefined();
    expect(events.some((e) => e.type === 'instance:closed' && (e.payload as string) === instanceId)).toBe(true);
  });

  it('keeps the chat when its terminal is busy with something else', async () => {
    const created = await post(app(), '/agents/chan-1/instances', { modalityType: 'claude-code', params: { terminalId: 'terminal-1' } });
    procs.push({ pid: 300, ppid: 100, comm: 'vim', starttime: '5', argv: ['vim'] });
    const { status, body } = await post(app(), '/agents/chan-1/claude/release', { instanceId: created.body.instanceId });
    expect(status).toBe(409);
    expect(body.code).toBe('TERMINAL_BUSY');
    expect(manager.getSession(created.body.instanceId)).toBeDefined();
    expect(typed).toEqual([]);
  });
});
