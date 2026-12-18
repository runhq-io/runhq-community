/**
 * Attaching a Claude Code chat process to a conversation.
 *
 * This is the server half of terminal ⇄ chat continuity, so the tests are about
 * the things that make a handoff safe: the conversation's history is loaded
 * before the process starts, the working directory comes from the project (not
 * the caller), and two processes can never hold one conversation.
 *
 * Driven against a real transcript directory and a fake `claude` spawn — the
 * transcript reading is the behaviour under test, and a mocked catalog would
 * assert nothing.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { createInstanceRoutes } from './instances.js';
import { ClaudeSessionCatalog } from '../../services/claudeSessions/ClaudeSessionCatalog.js';
import { projectSlug } from '../../services/claudeSessions/transcriptPaths.js';
import { ClaudeCodeSessionManager, type ClaudeChild } from '../../services/ClaudeCodeSessionManager.js';
import { JobClaudeSessionService } from '../../services/claudeSessions/JobClaudeSessionService.js';
import { ClaudeConversationStore } from '../../services/claudeSessions/claudeConversationStore.js';
import { jobClaudeSessionId } from '../../services/claudeSessions/jobSession.js';
import type { RouteDeps, Variables } from './deps.js';

const SESSION_A = 'aaaaaaaa-1111-2222-3333-444444444444';

/**
 * A `claude` process that never says anything — the argv and lifecycle are what
 * matter here. It exits a tick after being signalled, like a real one: the
 * close path is supposed to wait for that, not answer while the process still
 * holds the transcript open.
 */
class SilentChild extends EventEmitter implements ClaudeChild {
  pid = 1;
  writes: string[] = [];
  exitedAt: number | null = null;
  stdin = { write: (chunk: string) => { this.writes.push(chunk); return true; } };
  stdout = { on: () => undefined };
  stderr = { on: () => undefined };
  kill() {
    setTimeout(() => {
      this.exitedAt = Date.now();
      this.emit('exit', 0);
    }, 5);
    return true;
  }
}

let home: string;
let projectDir: string;
let worktreeDir: string;
let transcripts: string;
let job: { id?: string; projectId: string; gitWorktreePath?: string | null; untrusted?: boolean } | null;
let manager: ClaudeCodeSessionManager;
let spawnArgs: string[][];
let spawnEnvs: NodeJS.ProcessEnv[];
let spawned: SilentChild[];
let recordedModes: Map<string, { mode: string; setAt: number }>;

function userLine(text: string, cwd: string, uuid: string): string {
  return (
    JSON.stringify({
      type: 'user',
      cwd,
      timestamp: '2026-09-01T12:00:00.000Z',
      uuid,
      message: { role: 'user', content: text },
    }) + '\n'
  );
}

function assistantLine(text: string, cwd: string, id: string): string {
  return (
    JSON.stringify({
      type: 'assistant',
      cwd,
      timestamp: '2026-09-01T12:00:01.000Z',
      uuid: `a-${id}`,
      message: { role: 'assistant', id, model: 'claude-opus-5', content: [{ type: 'text', text }] },
    }) + '\n'
  );
}

function appFor(options: { flagOn?: boolean; perms?: Record<string, boolean>; jobEnv?: (jobId: string) => Record<string, string> } = {}) {
  const perms = options.perms ?? { view_agent: true, interact_agent: true };
  const deps = {
    config: {
      authMode: 'token',
      serverId: 'ws_t',
      dataDir: home,
      flags: { CLAUDE_CODE_TAB: options.flagOn ?? true },
    } as unknown as RouteDeps['config'],
    roleService: {
      resolveAgentPermissions: () => perms,
      hasPermission: () => false,
      hasAgentPermission: (_s: string, _u: string, _a: string, permission: string) => perms[permission] === true,
    } as unknown as RouteDeps['roleService'],
    channelService: {
      get: (id: string) => (id === 'chan-1' || id === 'chan-2' ? { projectId: 'p1' } : null),
    },
    projectService: { get: (id: string) => (id === 'p1' ? { startingFolder: projectDir } : null) },
    jobService: { listByChannel: () => (job ? [job] : []) },
    claudeCodeManager: manager,
    jobEnv: options.jobEnv,
  } as unknown as RouteDeps;

  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'u1');
    c.set('isOwner', false);
    await next();
  });
  app.route('', createInstanceRoutes(deps, new ClaudeSessionCatalog({ homeDir: home })));
  return app;
}

const create = async (app: Hono<{ Variables: Variables }>, params: Record<string, unknown> = {}) => {
  const res = await app.request('/agents/chan-1/instances', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ modalityType: 'claude-code', params }),
  });
  return { status: res.status, body: await res.json() };
};

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-instances-'));
  projectDir = path.join(home, 'work', 'demo');
  worktreeDir = path.join(home, 'worktrees', 'ticket-abc');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(worktreeDir, { recursive: true });
  job = null;
  transcripts = path.join(home, '.claude', 'projects', projectSlug(projectDir));
  fs.mkdirSync(transcripts, { recursive: true });

  spawnArgs = [];
  spawnEnvs = [];
  spawned = [];
  recordedModes = new Map();
  manager = new ClaudeCodeSessionManager({
    defaultCwd: projectDir,
    modeLedger: {
      get: (id) => recordedModes.get(id) ?? null,
      record: (id, mode, setAt) => void recordedModes.set(id, { mode, setAt }),
      forget: (id) => void recordedModes.delete(id),
    },
    newSessionId: () => '99999999-9999-9999-9999-999999999999',
    spawnFn: (_bin, args, options) => {
      spawnArgs.push(args);
      spawnEnvs.push(options.env);
      const child = new SilentChild();
      spawned.push(child);
      return child;
    },
  });
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe('POST /agents/:id/instances (claude-code)', () => {
  it('starts a new conversation under an id it can hand to a terminal immediately', async () => {
    const { status, body } = await create(appFor());
    expect(status).toBe(200);
    expect(body.claudeSessionId).toBe('99999999-9999-9999-9999-999999999999');
    expect(body.cwd).toBe(projectDir);
    expect(spawnArgs[0]).toContain('--session-id');
    expect(spawnArgs[0]).not.toContain('--resume');
  });

  it('resumes a conversation and loads its history before the process starts', async () => {
    // Written by the CLI in a terminal — nothing in RunHQ knows about it.
    fs.writeFileSync(
      path.join(transcripts, `${SESSION_A}.jsonl`),
      userLine('what did we decide?', projectDir, 'u-1') +
        assistantLine('We decided X.', projectDir, 'm1'),
    );

    const { status, body } = await create(appFor(), { resumeSessionId: SESSION_A });
    expect(status).toBe(200);
    expect(body.claudeSessionId).toBe(SESSION_A);
    expect(spawnArgs[0]).toContain('--resume');

    // The replay buffer is the one source the client renders: identity,
    // history, then the marker that says live output starts here.
    const replay = manager.getReplay(body.instanceId)!;
    expect(replay.events.map((e) => e.type)).toEqual([
      'runhq:session',
      'user',
      'assistant',
      'runhq:history', 'runhq:settings',
    ]);
    expect(replay.resumed).toBe(true);
  });

  it('still marks the boundary for a resumed conversation with no transcript yet', async () => {
    const { body } = await create(appFor(), { resumeSessionId: SESSION_A });
    const replay = manager.getReplay(body.instanceId)!;
    expect(replay.events.map((e) => e.type)).toEqual(['runhq:session', 'runhq:history', 'runhq:settings']);
  });

  it('does not load history for a brand new conversation', async () => {
    const { body } = await create(appFor());
    expect(manager.getReplay(body.instanceId)!.events.map((e) => e.type)).toEqual(['runhq:session', 'runhq:settings']);
  });

  it('refuses a second process on one conversation, naming the one that holds it', async () => {
    const app = appFor();
    const first = await create(app, { resumeSessionId: SESSION_A });
    const second = await create(app, { resumeSessionId: SESSION_A });

    expect(second.status).toBe(409);
    expect(second.body.code).toBe('CLAUDE_SESSION_BUSY');
    // Named distinctly: a client reading `instanceId` as "the one you created"
    // would attach to someone else's session.
    expect(second.body.conflictInstanceId).toBe(first.body.instanceId);
    expect(second.body.instanceId).toBeUndefined();
  });

  it('rejects a resume id that is not a session id rather than silently starting a new chat', async () => {
    const { status } = await create(appFor(), { resumeSessionId: '../../etc/passwd' });
    expect(status).toBe(400);
    expect(spawnArgs).toHaveLength(0);
  });

  it('ignores a caller-supplied cwd — the project decides where Claude runs', async () => {
    const { body } = await create(appFor(), { cwd: '/etc' });
    expect(body.cwd).toBe(projectDir);
  });

  it("runs a job's chat in the job's worktree, where its terminals already are", async () => {
    // Otherwise the chat opens beside Terminal 1 and lists a different
    // directory's conversations — the exact opposite of continuity.
    job = { projectId: 'p1', gitWorktreePath: worktreeDir };
    const { body } = await create(appFor());
    expect(body.cwd).toBe(worktreeDir);
  });

  // The job's conversation comes back through here — the pane re-opening it
  // after a restart, an effort change re-attaching it. Its process is still
  // the job's coder: without the job's env, `runhq ready-for-review` failed
  // with "This terminal is not linked to a RunHQ job" though it had worked
  // earlier in the same conversation.
  it("resumes a job's conversation with the job's environment, as the job's launch started it", async () => {
    job = { id: 'job-1', projectId: 'p1', gitWorktreePath: worktreeDir };
    const sid = '11111111-1111-1111-1111-111111111111';
    const dir = path.join(home, '.claude', 'projects', projectSlug(worktreeDir));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${sid}.jsonl`), userLine('ship it', worktreeDir, 'u1'));

    const { status } = await create(
      appFor({ jobEnv: (jobId) => ({ RUNHQ_JOB_ID: jobId, RUNHQ_READY_TOKEN: `tok-${jobId}` }) }),
      { resumeSessionId: sid, effort: 'high' },
    );

    expect(status).toBe(200);
    expect(spawnArgs[0]).toEqual(expect.arrayContaining(['--resume', sid]));
    expect(spawnEnvs[0]).toMatchObject({ RUNHQ_JOB_ID: 'job-1', RUNHQ_READY_TOKEN: 'tok-job-1', RUNHQ_AGENT_ID: 'chan-1' });
  });

  it("gives a channel without a job no job's environment", async () => {
    const asked: string[] = [];
    const { status } = await create(appFor({ jobEnv: (jobId) => { asked.push(jobId); return { RUNHQ_JOB_ID: jobId }; } }));
    expect(status).toBe(200);
    expect(asked).toEqual([]);
    expect(spawnEnvs[0]).toMatchObject({ RUNHQ_AGENT_ID: 'chan-1' });
  });

  it('refuses a confined job rather than spawning outside its sandbox', async () => {
    job = { projectId: 'p1', gitWorktreePath: worktreeDir, untrusted: true };
    const { status, body } = await create(appFor());
    expect(status).toBe(403);
    expect(body.code).toBe('CLAUDE_CHAT_UNAVAILABLE');
    expect(spawnArgs).toHaveLength(0);
  });

  it('refuses when the feature is switched off', async () => {
    const { status } = await create(appFor({ flagOn: false }));
    expect(status).toBe(403);
    expect(spawnArgs).toHaveLength(0);
  });

  it('resumes a conversation in the permission mode it was running under', async () => {
    // `--resume` does not restore the mode: a flagless relaunch comes back in
    // the user's default. A job's coder runs bypassPermissions, and the chat
    // pane re-attaches it after every server restart without naming a mode —
    // which silently turned the job into "Ask before acting".
    fs.writeFileSync(
      path.join(transcripts, `${SESSION_A}.jsonl`),
      JSON.stringify({ type: 'user', cwd: projectDir, uuid: 'u-1', permissionMode: 'bypassPermissions', message: { role: 'user', content: 'go' } }) + '\n' +
        assistantLine('On it.', projectDir, 'm1'),
    );

    const { status } = await create(appFor(), { resumeSessionId: SESSION_A });

    expect(status).toBe(200);
    const args = spawnArgs[0];
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('bypassPermissions');
  });

  it('a mode picked live after the last prompt survives the relaunch — the transcript never heard of it', async () => {
    // Bypass on the last prompt; "Ask before acting" picked afterwards, with
    // no prompt since. Coming back in bypass would silently undo the downgrade.
    fs.writeFileSync(
      path.join(transcripts, `${SESSION_A}.jsonl`),
      JSON.stringify({ type: 'user', cwd: projectDir, uuid: 'u-1', timestamp: '2026-09-01T12:00:00.000Z', permissionMode: 'bypassPermissions', message: { role: 'user', content: 'go' } }) + '\n',
    );
    recordedModes.set(SESSION_A, { mode: 'default', setAt: Date.parse('2026-09-01T12:05:00.000Z') });

    await create(appFor(), { resumeSessionId: SESSION_A });

    const args = spawnArgs[0];
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('default');
  });

  it('an explicit mode from the caller wins over the one on file', async () => {
    fs.writeFileSync(
      path.join(transcripts, `${SESSION_A}.jsonl`),
      JSON.stringify({ type: 'permission-mode', permissionMode: 'bypassPermissions' }) + '\n' + userLine('go', projectDir, 'u-1'),
    );

    await create(appFor(), { resumeSessionId: SESSION_A, permissionMode: 'plan' });

    const args = spawnArgs[0];
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('plan');
  });

  it('requires permission to act on the channel', async () => {
    const { status } = await create(appFor({ perms: { view_agent: true } }));
    expect(status).toBe(403);
  });
});

describe("POST /agents/:id/instances (claude-code) — resumeJob from the job's coder pane", () => {
  // job_ExampleJob000010: the job's coder had not launched, so the pane's
  // Formatted view minted a fresh conversation on a random id with no mode.
  // The CLI ran it in `default`, and every edit asked for an approval the
  // chat cannot give. The pane now opens the job's OWN conversation.
  const TASK = 'task-487fee79';
  const paneJob = { id: 'job_1', todoId: TASK, projectId: 'p1', gitWorktreePath: '' };
  let terminals: Record<string, { agentId: string; jobId: string | null }>;

  function jobPaneApp() {
    paneJob.gitWorktreePath = worktreeDir;
    terminals = { 'term-1': { agentId: 'chan-1', jobId: 'job_1' }, 'term-2': { agentId: 'chan-1', jobId: 'job_1' }, 'term-free': { agentId: 'chan-1', jobId: null } };
    const jobService = { listByChannel: () => [paneJob], get: (id: string) => (id === paneJob.id ? paneJob : null) };
    const jobClaudeSessions = new JobClaudeSessionService({
      jobs: { get: (id: string) => (id === paneJob.id ? { coderLaunchMode: 'chat' } : undefined) } as never,
      manager,
      events: { emit: () => true } as never,
      catalog: new ClaudeSessionCatalog({ homeDir: home }),
      conversations: new ClaudeConversationStore({ projectRoots: () => [path.join(home, '.claude', 'projects')] }),
      jobEnv: (jobId) => ({ RUNHQ_JOB_ID: jobId }),
    });
    const deps = {
      config: { authMode: 'token', serverId: 'ws_t', dataDir: home, flags: { CLAUDE_CODE_TAB: true } },
      roleService: { resolveAgentPermissions: () => ({ view_agent: true, interact_agent: true }), hasPermission: () => false, hasAgentPermission: () => true },
      channelService: { get: (id: string) => (id === 'chan-1' ? { projectId: 'p1' } : null) },
      projectService: { get: (id: string) => (id === 'p1' ? { startingFolder: projectDir } : null) },
      jobService,
      terminalManager: {
        getSession: (id: string) => terminals[id],
        getState: () => ({ claude: null, claudeUnidentified: false }),
        getSessionsForAgent: (agentId: string) => Object.entries(terminals).filter(([, t]) => t.agentId === agentId).map(([id, t]) => ({ id, ...t })),
      },
      claudeCodeManager: manager,
      jobClaudeSessions,
    } as unknown as RouteDeps;
    const app = new Hono<{ Variables: Variables }>();
    app.use('*', async (c, next) => { c.set('userId', 'u1'); c.set('isOwner', false); await next(); });
    app.route('', createInstanceRoutes(deps, new ClaudeSessionCatalog({ homeDir: home })));
    return app;
  }
  const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];

  it("starts the job's own conversation in the job's mode, not a fresh one in the CLI's default", async () => {
    const { status, body } = await create(jobPaneApp(), { terminalId: 'term-1', resumeJob: true });

    expect(status).toBe(200);
    expect(body).toMatchObject({ success: true, kind: 'process', terminalId: 'term-1', claudeSessionId: jobClaudeSessionId(TASK) });
    expect(flag(spawnArgs[0], '--session-id')).toBe(jobClaudeSessionId(TASK));
    expect(flag(spawnArgs[0], '--permission-mode')).toBe('bypassPermissions');
    expect(manager.getSession(body.instanceId)).toMatchObject({ terminalId: 'term-1', cwd: worktreeDir });
  });

  it('a second pane on the same job is told the conversation is busy rather than given a second process', async () => {
    const app = jobPaneApp();
    const first = await create(app, { terminalId: 'term-1', resumeJob: true });
    const second = await create(app, { terminalId: 'term-2', resumeJob: true });

    expect(second.status).toBe(409);
    expect(second.body).toMatchObject({ code: 'CLAUDE_SESSION_BUSY', conflictInstanceId: first.body.instanceId });
    expect(spawnArgs).toHaveLength(1);
  });

  it('a terminal with no job opens an ordinary chat, as without resumeJob', async () => {
    const { status, body } = await create(jobPaneApp(), { terminalId: 'term-free', resumeJob: true });

    expect(status).toBe(200);
    expect(body.claudeSessionId).toBe('99999999-9999-9999-9999-999999999999');
  });
});

describe('DELETE /agents/:id/instances/:instanceId (claude-code)', () => {
  it('refuses to close a conversation belonging to a different channel', async () => {
    // The permission check is against the agent in the URL, but instance ids
    // are global and sequential — so without an ownership check anyone who can
    // act on ANY channel could kill another channel's conversation.
    const app = appFor();
    const { body } = await create(app, { resumeSessionId: SESSION_A });

    const res = await app.request(`/agents/chan-2/instances/${body.instanceId}`, { method: 'DELETE' });

    expect(res.status).toBe(404);
    expect(manager.liveInstanceFor(projectDir, SESSION_A)).toBe(body.instanceId);
    expect(spawned[0].exitedAt).toBeNull();
  });

  it('closing frees the conversation, and only answers once the process is gone', async () => {
    // The caller's next move is often `claude --resume <id>` in a terminal.
    // Answering while the old process is still alive would put two writers on
    // one transcript.
    const app = appFor();
    const { body } = await create(app, { resumeSessionId: SESSION_A });
    expect(manager.liveInstanceFor(projectDir, SESSION_A)).toBe(body.instanceId);
    const child = spawned[0];

    const res = await app.request(`/agents/chan-1/instances/${body.instanceId}`, { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect(child.exitedAt).not.toBeNull();
    expect(manager.liveInstanceFor(projectDir, SESSION_A)).toBeUndefined();
  });
});
