/**
 * POST /agents/:id/instances with `params.coder: 'codex'` — the Codex backend
 * of the coder chat.
 *
 * Two things the route must get right that the Claude branch answers
 * differently: WHICH job a pane's chat is for (the terminal's own, in a
 * channel that holds several), and WHOSE thread a resume-by-id may open (only
 * one had in this channel's directory — codex itself would resume any thread
 * on the machine by id).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { createInstanceRoutes } from './instances.js';
import { CodexChatSessionManager } from '../../services/codexSessions/CodexChatSessionManager.js';
import { JobCodexSessionService } from '../../services/codexSessions/JobCodexSessionService.js';
import { fakeAppServerSpawn } from '../../services/codexSessions/appServer/fakeAppServer.js';
import type { RouteDeps, Variables } from './deps.js';

const THREAD_A = 'aaaaaaaa-1111-4222-8333-444444444444';
const THREAD_B = 'bbbbbbbb-1111-4222-8333-444444444444';

let home: string;
let projectDir: string;
let otherDir: string;
let manager: CodexChatSessionManager;
let pins: Array<[string, string]>;
let resolved: Record<string, string | null>;
let terminals: Record<string, { agentId: string; jobId: string | null }>;
/** What each terminal's probe reports — a codex TUI's thread, when one runs there. */
let terminalStates: Record<string, { codex: { pid: number; threadId: string; cwd: string | null } | null; codexUnidentified: boolean }>;
let jobs: Record<string, { id: string; todoId: string; projectId: string; gitWorktreePath?: string }>;
let worktreeB: string;
let emitted: Array<[string, ...unknown[]]>;
/** The job's Codex sessions' owner — the run's launch and the pane's open share it. */
let jobSessions: JobCodexSessionService;
/** What each `codex exec` was handed on stdin, in order. */
let prompts: string[];

function rollout(threadId: string, cwd: string): void {
  const dir = path.join(home, '.codex', 'sessions', '2026', '09', '22');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `rollout-2026-09-22T12-00-00-${threadId}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: threadId, cwd } }) + '\n');
}

function appFor() {
  const codexSessions = {
    resolve: (taskId: string) => resolved[taskId] ?? null,
    pin: (taskId: string, id: string) => { pins.push([taskId, id]); return true; },
    unpin: () => true,
  };
  jobSessions = new JobCodexSessionService({
    jobs: { get: (id: string) => (jobs[id] ? { coderLaunchMode: 'chat' } : null) },
    manager,
    events: { emit: (...args: unknown[]) => { emitted.push(args as [string, ...unknown[]]); } },
    sessions: codexSessions,
    jobEnv: (jobId) => ({ RUNHQ_JOB_ID: jobId }),
  });
  const deps = {
    config: { authMode: 'token', serverId: 'ws_t', dataDir: home, flags: { CLAUDE_CODE_TAB: true } },
    roleService: {
      resolveAgentPermissions: () => ({ view_agent: true, interact_agent: true }),
      hasPermission: () => false,
      hasAgentPermission: () => true,
    },
    channelService: { get: (id: string) => (id === 'chan-1' ? { projectId: 'p1' } : null) },
    projectService: { get: (id: string) => (id === 'p1' ? { startingFolder: projectDir } : null) },
    jobService: {
      listByChannel: () => [jobs.job_A, jobs.job_B],
      get: (id: string) => jobs[id] ?? null,
    },
    terminalManager: {
      getSession: (id: string) => terminals[id],
      getState: (id: string) => terminalStates[id] ?? { codex: null, codexUnidentified: false },
      getSessionsForAgent: (agentId: string) => Object.entries(terminals).filter(([, t]) => t.agentId === agentId).map(([id, t]) => ({ id, ...t })),
    },
    codexChatManager: manager,
    codexSessions,
    jobCodexSessions: jobSessions,
    eventBus: { emit: (...args: unknown[]) => { emitted.push(args as [string, ...unknown[]]); } },
  } as unknown as RouteDeps;
  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => { c.set('userId', 'u1'); c.set('isOwner', false); await next(); });
  app.route('', createInstanceRoutes(deps));
  return app;
}

const create = async (app: Hono<{ Variables: Variables }>, params: Record<string, unknown>) => {
  const res = await app.request('/agents/chan-1/instances', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ modalityType: 'claude-code', params: { coder: 'codex', ...params } }),
  });
  return { status: res.status, body: await res.json() };
};

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-instances-'));
  projectDir = path.join(home, 'work', 'demo');
  otherDir = path.join(home, 'work', 'other');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });
  prompts = [];
  manager = new CodexChatSessionManager({
    // A codex that takes each message as a turn and completes it at once.
    spawn: fakeAppServerSpawn((fake) => {
      fake.respond('thread/start', () => ({ thread: { id: '0e000004-0000-7000-8000-000000000000', path: null } }));
      fake.respond('thread/resume', (params) => ({ thread: { id: params.threadId, path: null } }));
      fake.respond('turn/start', (params) => {
        prompts.push(params.input.map((i: { text?: string }) => i.text ?? '').join(''));
        setTimeout(() => fake.notify('turn/completed', { threadId: params.threadId, turn: { id: 'turn-1', status: 'completed', error: null } }), 0);
        return { turn: { id: 'turn-1', status: 'inProgress' } };
      });
    }).spawn,
    loggedIn: () => true,
    rolloutRoots: () => [path.join(home, '.codex', 'sessions')],
  });
  pins = [];
  resolved = {};
  terminals = { 'term-A': { agentId: 'chan-1', jobId: 'job_A' }, 'term-B': { agentId: 'chan-1', jobId: 'job_B' }, 'term-free': { agentId: 'chan-1', jobId: null } };
  worktreeB = path.join(home, 'worktrees', 'ticket-B');
  fs.mkdirSync(worktreeB, { recursive: true });
  jobs = {
    job_A: { id: 'job_A', todoId: 'task_A', projectId: 'p1' },
    job_B: { id: 'job_B', todoId: 'task_B', projectId: 'p1', gitWorktreePath: worktreeB },
  };
  emitted = [];
  terminalStates = {};
});

describe('POST /agents/:id/instances — coder: codex', () => {
  it('opens a Codex chat session bound to the pane, announced in the coder chat shape', async () => {
    const app = appFor();
    const { status, body } = await create(app, { terminalId: 'term-B' });
    expect(status).toBe(200);
    expect(body).toMatchObject({ success: true, modalityType: 'claude-code', coder: 'codex', kind: 'process', terminalId: 'term-B', cwd: fs.realpathSync(worktreeB), claudeSessionId: '' });
    expect(manager.getSession(body.instanceId)).toMatchObject({ agentId: 'chan-1', terminalId: 'term-B', threadId: null });
    expect(emitted).toContainEqual(['instance:created', 'chan-1', expect.objectContaining({ modalityType: 'claude-code', label: 'Codex', state: expect.objectContaining({ coder: 'codex', terminalId: 'term-B' }) })]);
  });

  /**
   * A channel can hold several jobs. The pane's chat is for the TERMINAL's
   * job, not the first job by listing: opening job B's Formatted view must
   * not resolve, pin or display job A's thread.
   */
  it('resumeJob opens the thread of the terminal\'s own job, not the channel\'s first job', async () => {
    resolved = { task_A: THREAD_A, task_B: THREAD_B };
    rollout(THREAD_B, projectDir);
    const app = appFor();
    const { status, body } = await create(app, { terminalId: 'term-B', resumeJob: true });
    expect(status).toBe(200);
    expect(body.claudeSessionId).toBe(THREAD_B);
    expect(manager.getSession(body.instanceId)).toMatchObject({ jobId: 'job_B', threadId: THREAD_B, resumed: true });
  });

  it('runs in the terminal\'s job\'s own worktree — not the channel\'s first job\'s directory', async () => {
    resolved = { task_A: THREAD_A, task_B: THREAD_B };
    rollout(THREAD_B, fs.realpathSync(worktreeB));
    const app = appFor();
    const { status, body } = await create(app, { terminalId: 'term-B', resumeJob: true });
    expect(status).toBe(200);
    expect(body.cwd).toBe(fs.realpathSync(worktreeB));
    expect(manager.getSession(body.instanceId)).toMatchObject({ cwd: fs.realpathSync(worktreeB), jobId: 'job_B', threadId: THREAD_B });
    // …and a resume by id is checked against THAT directory.
    rollout(THREAD_A, projectDir);
    const refused = await create(app, { terminalId: 'term-B', resumeSessionId: THREAD_A });
    expect(refused.status).toBe(403);
  });

  it('a terminal with no job has no job: nothing is resolved or pinned for the channel\'s first job', async () => {
    resolved = { task_A: THREAD_A };
    const app = appFor();
    const { status, body } = await create(app, { terminalId: 'term-free', resumeJob: true });
    expect(status).toBe(200);
    expect(manager.getSession(body.instanceId)).toMatchObject({ jobId: null, threadId: null });
  });

  it('resumeJob on a job with no thread yet starts fresh and pins the thread codex names to THAT task', async () => {
    const app = appFor();
    const { body } = await create(app, { terminalId: 'term-B', resumeJob: true });
    const session = manager.getSession(body.instanceId)!;
    expect(session).toMatchObject({ jobId: 'job_B', threadId: null });
    // The pin lands on the terminal's job's task.
    (manager as unknown as { sessions: Map<string, { onThread?: (id: string) => void }> }).sessions.get(body.instanceId)!.onThread!(THREAD_B);
    expect(pins).toEqual([['task_B', THREAD_B]]);
  });

  /**
   * ticket-e0000035: a job switched to Codex, viewed in the Formatted view.
   * The pane opens the job's chat when it lands, and the switch's run
   * launches the job's coder — in either order. There is one job session,
   * and the ticket reaches it exactly once.
   */
  describe('the job\'s chat, opened by the pane and launched by the run in either order', () => {
    const launchArgs = () => ({ jobId: 'job_B', agentId: 'chan-1', terminalId: 'term-B', taskId: 'task_B', cwd: fs.realpathSync(worktreeB), prompt: 'THE TICKET' });

    it('pane first: the launch sends the ticket into the session the pane opened, and nothing else is opened', async () => {
      const app = appFor();
      const { status, body } = await create(app, { terminalId: 'term-B', resumeJob: true });
      expect(status).toBe(200);
      expect(manager.getSession(body.instanceId)).toMatchObject({ jobId: 'job_B', threadId: null, hasConversation: false });

      const launched = await jobSessions.launch(launchArgs());
      expect(launched).toEqual({ instanceId: body.instanceId, resumed: false, submitted: true });
      await vi.waitFor(() => expect(prompts).toEqual(['THE TICKET']));
      expect(manager.getSessionsForAgent('chan-1').filter((s) => s.jobId === 'job_B')).toHaveLength(1);
    });

    it('launch first: the pane is handed the session running the ticket, not a second, empty one', async () => {
      const app = appFor();
      const launched = await jobSessions.launch(launchArgs());
      const { status, body } = await create(app, { terminalId: 'term-B', resumeJob: true });
      expect(status).toBe(200);
      expect(body).toMatchObject({ success: true, instanceId: launched.instanceId, coder: 'codex', kind: 'process', terminalId: 'term-B' });
      expect(manager.getSessionsForAgent('chan-1').filter((s) => s.jobId === 'job_B')).toHaveLength(1);
      // Only one announcement for the one session.
      expect(emitted.filter(([e]) => e === 'instance:created')).toHaveLength(1);
      await vi.waitFor(() => expect(prompts).toEqual(['THE TICKET']));
    });

    it('the job\'s session runs with the job\'s own environment, whichever of the two opened it', async () => {
      const app = appFor();
      const { body } = await create(app, { terminalId: 'term-B', resumeJob: true });
      const env = (manager as unknown as { sessions: Map<string, { env: Record<string, string> }> }).sessions.get(body.instanceId)!.env;
      expect(env).toMatchObject({ RUNHQ_JOB_ID: 'job_B', RUNHQ_AGENT_ID: 'chan-1' });
    });

    it('a pane on another of the job\'s terminals is told the conversation is open elsewhere, not handed it', async () => {
      terminals['term-B2'] = { agentId: 'chan-1', jobId: 'job_B' };
      const app = appFor();
      const launched = await jobSessions.launch(launchArgs());
      const { status, body } = await create(app, { terminalId: 'term-B2', resumeJob: true });
      expect(status).toBe(409);
      expect(body).toMatchObject({ code: 'CLAUDE_SESSION_BUSY', instanceId: launched.instanceId });
    });
  });

  describe('resumeSessionId — a thread named by the caller', () => {
    it('resumes a thread had in this channel\'s directory', async () => {
      rollout(THREAD_A, projectDir);
      const app = appFor();
      const { status, body } = await create(app, { terminalId: 'term-A', resumeSessionId: THREAD_A });
      expect(status).toBe(200);
      expect(body.claudeSessionId).toBe(THREAD_A);
    });

    it('refuses a thread had in another directory — codex would resume any thread on the machine by id', async () => {
      rollout(THREAD_A, otherDir);
      const app = appFor();
      const { status, body } = await create(app, { terminalId: 'term-A', resumeSessionId: THREAD_A });
      expect(status).toBe(403);
      expect(body.code).toBe('CODEX_THREAD_NOT_HERE');
      expect(manager.getSessionsForAgent('chan-1')).toEqual([]);
    });

    it('refuses a thread this server does not hold', async () => {
      const app = appFor();
      const { status, body } = await create(app, { terminalId: 'term-A', resumeSessionId: THREAD_A });
      expect(status).toBe(404);
      expect(body.code).toBe('CODEX_THREAD_NOT_FOUND');
    });

    it('400s on an id that is not a thread id', async () => {
      const app = appFor();
      expect((await create(app, { resumeSessionId: 'nope' })).status).toBe(400);
    });
  });

  it('404s a terminal that is not this channel\'s', async () => {
    terminals['term-X'] = { agentId: 'chan-9', jobId: null };
    const app = appFor();
    const { status, body } = await create(app, { terminalId: 'term-X' });
    expect(status).toBe(404);
    expect(body.code).toBe('TERMINAL_NOT_FOUND');
  });
});

describe('POST /agents/:id/instances — coder: codex, watching a terminal\'s codex', () => {
  it('mirrors the thread the terminal\'s codex is on — read-only, bound to that pane', async () => {
    rollout(THREAD_B, worktreeB);
    terminalStates = { 'term-B': { codex: { pid: 300, threadId: THREAD_B, cwd: worktreeB }, codexUnidentified: false } };
    const app = appFor();
    const { status, body } = await create(app, { mirrorTerminalId: 'term-B' });
    expect(status).toBe(200);
    expect(body).toMatchObject({ success: true, coder: 'codex', kind: 'mirror', claudeSessionId: THREAD_B, terminalId: 'term-B', cwd: worktreeB });
    expect(manager.getSession(body.instanceId)).toMatchObject({ kind: 'mirror', threadId: THREAD_B, jobId: null });
    expect(emitted).toContainEqual(['instance:created', 'chan-1', expect.objectContaining({ state: expect.objectContaining({ coder: 'codex', kind: 'mirror', terminalId: 'term-B' }) })]);
    await manager.close(body.instanceId, 'test over');
  });

  it('says so when the terminal\'s codex cannot be identified, or none runs there', async () => {
    terminalStates = { 'term-B': { codex: null, codexUnidentified: true } };
    const app = appFor();
    expect(await create(app, { mirrorTerminalId: 'term-B' })).toMatchObject({ status: 409, body: { code: 'CLAUDE_UNIDENTIFIED' } });
    expect(await create(app, { mirrorTerminalId: 'term-A' })).toMatchObject({ status: 409, body: { code: 'NO_CLAUDE_IN_TERMINAL' } });
  });

  it('refuses a chat on a thread a terminal\'s codex is writing — two writers on one rollout', async () => {
    resolved = { task_B: THREAD_B };
    rollout(THREAD_B, worktreeB);
    terminalStates = { 'term-B': { codex: { pid: 300, threadId: THREAD_B, cwd: worktreeB }, codexUnidentified: false } };
    const app = appFor();
    const { status, body } = await create(app, { terminalId: 'term-B', resumeJob: true });
    expect(status).toBe(409);
    expect(body).toMatchObject({ code: 'CLAUDE_SESSION_BUSY', heldByTerminalId: 'term-B' });
  });
});

