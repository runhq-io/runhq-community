/**
 * wireWorkflowSubsystem — smoke tests
 *
 * Exercises that:
 * 1. The helper returns null when WORKFLOWS_V1 flag is off.
 * 2. The helper returns a fully-wired subsystem when the flag is on.
 * 3. The returned pieces (workflowSvc, engine, triggerRouter) are usable.
 * 4. The File node sandbox-root resolver correctly uses the real ProjectService.
 *
 * NOTE: Route registration is tested in http/routes/workflows.test.ts and the
 * integration wiring is tested in http/server integration tests. This file
 * only exercises the subsystem factory.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { initDb, closeDb, getDb } from '../db/index.js';
import type { Config } from '../config.js';
import { WorkflowService } from './service.js';
import { WorkflowEngine } from './engine.js';
import { TriggerRouter } from './triggerRouter.js';
import { AgentEntityService } from '../services/AgentEntityService.js';
import { JobService } from '../services/JobService.js';
import { ProjectService } from '../services/TankService.js';
import { ChannelService } from '../services/ChannelService.js';
import { ServerEventBus } from '../events/ServerEventBus.js';
import { wireWorkflowSubsystem, makeWorkflowChatPoster } from './wireWorkflowSubsystem.js';
import { FileNodeExecutor, type SandboxResolver } from './executors/file.js';
import { jobClaudeSessionId } from '../services/claudeSessions/jobSession.js';
import { projectSlug } from '../services/claudeSessions/transcriptPaths.js';
import { mkdirSync, writeFileSync } from 'node:fs';

// ---------------------------------------------------------------------------
// Minimal Config stub
// ---------------------------------------------------------------------------

function makeConfig(flagOn: boolean): Config {
  return {
    port: 3001,
    host: '0.0.0.0',
    serverId: 'srv_test',
    serverName: null,
    authMode: 'none',
    staticToken: null,
    cloudApiUrl: null,
    serverToken: null,
    serverSessionPublicKey: null,
    databasePath: ':memory:',
    dataDir: '/tmp/wf-test',
    apiUrl: null,
    anthropicApiKey: null,
    publicUrl: null,
    previewDomain: null,
    clientUrl: null,
    previewWidgetJsUrl: null,
    version: '0.0.0',
    flags: { WORKFLOWS_V1: flagOn },
    workflowsServiceAuthToken: null,
    workflowSecretsAllowlist: [],
  };
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

let eventBus: ServerEventBus;
let agentEntities: AgentEntityService;
let jobService: JobService;
let projectService: ProjectService;

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
  eventBus = new ServerEventBus();
  const db = getDb();
  const workflowSvc = new WorkflowService(db);
  agentEntities = new AgentEntityService(db, workflowSvc);
  jobService = new JobService(db);
  projectService = new ProjectService(db);
});

function makeDeps(flagOn = true) {
  return {
    db: getDb(),
    config: makeConfig(flagOn),
    agentEntities,
    jobService,
    projectService,
    eventBus,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('wireWorkflowSubsystem', () => {
  it('always returns a wired subsystem (WORKFLOWS_V1 flag is ignored — subsystem is always on)', () => {
    // The WORKFLOWS_V1 flag was previously used to gate the subsystem. It is
    // now always-on; the flag is retained in Config for backwards-compat only.
    expect(wireWorkflowSubsystem(makeDeps(false))).not.toBeNull();
    expect(wireWorkflowSubsystem(makeDeps(true))).not.toBeNull();
  });

  it('returns wired subsystem with all expected pieces', () => {
    const result = wireWorkflowSubsystem(makeDeps(true));

    expect(result).not.toBeNull();
    expect(result!.workflowSvc).toBeInstanceOf(WorkflowService);
    expect(result!.runSvc).toBeDefined();
    expect(result!.engine).toBeInstanceOf(WorkflowEngine);
    expect(result!.triggerRouter).toBeInstanceOf(TriggerRouter);
  });

  it('workflowSvc is functional (ensureDefaultForAgent does not throw)', () => {
    const result = wireWorkflowSubsystem(makeDeps(true));
    expect(result).not.toBeNull();

    // Create a real agent so the FK constraint is satisfied.
    const agent = agentEntities.create({
      serverId: 'srv_test',
      name: 'smoke-agent',
    });

    // Smoke: the service can create a default workflow for the agent.
    const wf = result!.workflowSvc.ensureDefaultForAgent(agent.id);
    expect(wf).toBeDefined();
    expect(wf.agentId).toBe(agent.id);
  });

  it('does not register agent or router executors (both node types were removed)', () => {
    // After Task 14 the agent and router executors no longer exist.
    // The registry.get() throws for unknown types, which proves they're absent.
    const result = wireWorkflowSubsystem(makeDeps(true));
    expect(result).not.toBeNull();
    const { engine } = result!;
    // Access the registry through the engine — it's private, so we cast.
    const registry = (engine as any).registry;
    expect(() => registry.get('agent')).toThrow(/no executor registered/);
    expect(() => registry.get('router')).toThrow(/no executor registered/);
  });

  it('does not throw when called twice (idempotent backfill)', () => {
    const deps = makeDeps(true);
    // Two calls should not throw
    expect(() => wireWorkflowSubsystem(deps)).not.toThrow();
    expect(() => wireWorkflowSubsystem(deps)).not.toThrow();
  });

  it('wires ChatLogBroadcaster when channelService is provided (does not throw)', () => {
    // M3 Task 9: wireWorkflowSubsystem subscribes the ChatLogBroadcaster to
    // the WorkflowEventBus when channelService is wired. Behavioral coverage
    // (events to chat rows) lives in chatLogBroadcaster.integration.test.ts;
    // here we just exercise the wiring path in the factory.
    const channelService = new ChannelService(getDb());
    expect(() =>
      wireWorkflowSubsystem({ ...makeDeps(true), channelService }),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// File-node sandbox-root resolver
//
// The resolver closure wired by wireWorkflowSubsystem does:
//   jobService.get(jobId) → job.projectId → projectService.get(projectId) → startingFolder
//
// We test the resolver logic directly by constructing an equivalent resolver
// and running it through FileNodeExecutor. This keeps these tests independent
// of the full subsystem wiring while exercising the exact same logic.
// ---------------------------------------------------------------------------

/**
 * Build the sandbox resolver using the same logic as wireWorkflowSubsystem,
 * so tests verify the real contract, not a re-implementation. Task 17 (P2):
 * mirrors the resolver's worktree preference — a worktree-backed job's
 * `gitWorktreePath` wins over the project's shared `startingFolder` when the
 * worktree still exists on disk (falls back otherwise, e.g. after a
 * container recreate that lost the worktree).
 */
function makeRealResolver(js: JobService, ps: ProjectService): SandboxResolver {
  return (jobId: string) => {
    const job = js.get(jobId);
    if (!job) throw new Error(`File node: job ${jobId} not found`);
    if (job.gitWorktreePath && existsSync(job.gitWorktreePath)) return job.gitWorktreePath;
    if (!job.projectId) {
      throw new Error(`File node: job ${jobId} has no project — cannot resolve sandbox root`);
    }
    const project = ps.get(job.projectId);
    if (!project) {
      throw new Error(`File node: project ${job.projectId} not found for job ${jobId}`);
    }
    if (!project.startingFolder) {
      throw new Error(
        `File node: project ${job.projectId} has no startingFolder — cannot resolve sandbox root`,
      );
    }
    return project.startingFolder;
  };
}

function makeFileNode(op: 'read' | 'write' | 'append' | 'delete' | 'list', p = '.') {
  return { id: 'n', type: 'file' as const, position: { x: 0, y: 0 }, data: { op, path: p } };
}

function makeExecCtx(jobId: string, agentId = 'a') {
  return {
    runId: 'r',
    jobId,
    agentId,
    ctx: {},
    signal: new AbortController().signal,
    emit: () => {},
    getOutgoingEdges: () => [],
  };
}

// ---------------------------------------------------------------------------
// jobCoderDisposition — the Run button's "Run" vs "Resume" answer, through the
// real wiring: a real forked claude-code graph and the real transcript store
// reading the owner's `~/.claude/projects` (pointed at a temp HOME).
// ---------------------------------------------------------------------------

describe('jobCoderDisposition', () => {
  let home: string;
  let savedHome: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), 'wf-coder-home-'));
    savedHome = process.env.HOME;
    process.env.HOME = home;
  });

  afterEach(() => {
    process.env.HOME = savedHome;
    rmSync(home, { recursive: true, force: true });
  });

  /** A claude-code job with a worktree, its graph forked from the real template. */
  function coderJob(subsystem: NonNullable<ReturnType<typeof wireWorkflowSubsystem>>, launchMode: 'chat' | 'terminal') {
    const project = projectService.create({ name: 'p', serverId: 'srv_test', startingFolder: path.join(home, 'repo') });
    const agent = agentEntities.create({ serverId: 'srv_test', name: 'coder', template: 'claude-code' } as any);
    const job = jobService.create({ agentId: agent.id, projectId: project.id, coderLaunchMode: launchMode }, 'srv_test');
    jobService.setGitBranch(job.id, 'ticket-1', path.join(home, 'repo', '.worktrees', 'ticket-1'));
    subsystem.workflowSvc.forkForJob(job.id, agent.id, 'claude-code');
    return jobService.get(job.id)!;
  }

  /** What the CLI leaves behind once the job's coder has had its first turn. */
  function writeTranscript(cwd: string, taskId: string) {
    const dir = path.join(home, '.claude', 'projects', projectSlug(cwd));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `${jobClaudeSessionId(taskId)}.jsonl`), '{"type":"user"}\n');
  }

  it('answers null for a job with no workflow yet', () => {
    const subsystem = wireWorkflowSubsystem(makeDeps(true))!;
    const project = projectService.create({ name: 'p', serverId: 'srv_test', startingFolder: path.join(home, 'repo') });
    const job = jobService.create({ agentId: null, agentConfig: { name: 'x' }, projectId: project.id }, 'srv_test');
    expect(subsystem.jobCoderDisposition(job.id)).toBeNull();
    expect(subsystem.jobCoderDisposition('job_missing')).toBeNull();
  });

  it('says a PTY claude job starts until the CLI holds its conversation, then resumes', () => {
    const subsystem = wireWorkflowSubsystem(makeDeps(true))!;
    const job = coderJob(subsystem, 'terminal');
    expect(subsystem.jobCoderDisposition(job.id)).toEqual({ kind: 'claude', resumes: false });

    // The coder ran in the job's worktree — the fast path — under the id
    // pinned to the job (no ticket, so the job is its own task).
    writeTranscript(job.gitWorktreePath!, job.id);
    expect(subsystem.jobCoderDisposition(job.id)).toEqual({ kind: 'claude', resumes: true });
  });

  it('finds a conversation the coder wrote from the shared checkout, before its worktree existed', () => {
    const subsystem = wireWorkflowSubsystem(makeDeps(true))!;
    const job = coderJob(subsystem, 'terminal');
    writeTranscript(path.join(home, 'repo'), job.id);
    expect(subsystem.jobCoderDisposition(job.id)).toEqual({ kind: 'claude', resumes: true });
  });

  it('answers a chat-owned claude job from the owner transcripts, like the chat relaunch does', () => {
    const subsystem = wireWorkflowSubsystem({ ...makeDeps(true), claudeCodeManager: {} as any })!;
    const job = coderJob(subsystem, 'chat');
    expect(subsystem.jobCoderDisposition(job.id)).toEqual({ kind: 'claude', resumes: false });
    writeTranscript(job.gitWorktreePath!, job.id);
    expect(subsystem.jobCoderDisposition(job.id)).toEqual({ kind: 'claude', resumes: true });
  });

  it('does not mistake an empty transcript for a conversation — the CLI cannot resume it', () => {
    const subsystem = wireWorkflowSubsystem(makeDeps(true))!;
    const job = coderJob(subsystem, 'terminal');
    const dir = path.join(home, '.claude', 'projects', projectSlug(job.gitWorktreePath!));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `${jobClaudeSessionId(job.id)}.jsonl`), '');
    expect(subsystem.jobCoderDisposition(job.id)).toEqual({ kind: 'claude', resumes: false });
  });
});

describe('File node sandbox-root resolver', () => {
  it('throws when job is not found', async () => {
    const resolver = makeRealResolver(jobService, projectService);
    const executor = new FileNodeExecutor(resolver);
    await expect(
      executor.execute(makeFileNode('list'), makeExecCtx('nonexistent-job')),
    ).rejects.toThrow(/job nonexistent-job not found/);
  });

  it('throws when job has no projectId (mocked jobService)', async () => {
    // jobs.projectId is NOT NULL in the schema, so we can't create one via the DB.
    // We test the guard by mocking jobService.get to return a job with null projectId.
    const mockJs = {
      get: (_id: string) => ({ id: 'j1', projectId: null as string | null }),
    } as unknown as JobService;

    const resolver = makeRealResolver(mockJs, projectService);
    const executor = new FileNodeExecutor(resolver);
    await expect(
      executor.execute(makeFileNode('list'), makeExecCtx('j1')),
    ).rejects.toThrow(/has no project/);
  });

  it('returns project startingFolder as sandbox root', async () => {
    const project = projectService.create({
      serverId: 'srv_test',
      name: 'test-project',
      startingFolder: '/home/user/my-project',
    });
    const agent = agentEntities.create({ serverId: 'srv_test', name: 'agent-b' });
    const job = jobService.create({ agentId: agent.id, projectId: project.id }, 'srv_test');

    let capturedRoot: string | undefined;
    const spyResolver: SandboxResolver = (jobId) => {
      const root = makeRealResolver(jobService, projectService)(jobId);
      capturedRoot = root;
      return root;
    };

    const executor = new FileNodeExecutor(spyResolver);
    // The list will throw because /home/user/my-project doesn't exist on disk,
    // but the resolver runs first — we capture the root before the fs call fails.
    await expect(
      executor.execute(makeFileNode('list'), makeExecCtx(job.id)),
    ).rejects.toThrow();
    expect(capturedRoot).toBe('/home/user/my-project');
  });
});

// ---------------------------------------------------------------------------
// File-node sandbox-root resolver — worktree preference (Task 17, P2)
//
// BUG: the resolver used to return `project.startingFolder` unconditionally,
// so an untrusted, worktree-backed job's File nodes (and the agentic
// `file_*` tools scoped to that root) operated on the SHARED project
// checkout instead of the job's isolated git worktree — cross-task
// contamination. Mirrors the terminal node's `defaultCwdForJob` preference
// (below): prefer `job.gitWorktreePath` when set AND present on disk, fall
// back to `startingFolder` otherwise (worktree unset, or lost to a
// container recreate).
// ---------------------------------------------------------------------------
describe('File node sandbox-root resolver — worktree preference', () => {
  let worktreeDir: string;

  beforeEach(() => {
    worktreeDir = mkdtempSync(path.join(tmpdir(), 'wf-worktree-'));
  });

  afterEach(() => {
    rmSync(worktreeDir, { recursive: true, force: true });
  });

  it('prefers the job gitWorktreePath over the project startingFolder when the worktree exists on disk', async () => {
    const project = projectService.create({
      serverId: 'srv_test',
      name: 'worktree-project',
      startingFolder: '/home/user/shared-checkout',
    });
    const agent = agentEntities.create({ serverId: 'srv_test', name: 'worktree-agent' });
    const job = jobService.create({ agentId: agent.id, projectId: project.id }, 'srv_test');
    jobService.setGitBranch(job.id, 'session/x/ticket-worktree', worktreeDir);

    const resolver = makeRealResolver(jobService, projectService);
    expect(resolver(job.id)).toBe(worktreeDir);
    expect(resolver(job.id)).not.toBe('/home/user/shared-checkout');
  });

  it('falls back to startingFolder when gitWorktreePath is set but no longer exists on disk (container recreate)', async () => {
    const project = projectService.create({
      serverId: 'srv_test',
      name: 'worktree-project-2',
      startingFolder: '/home/user/shared-checkout-2',
    });
    const agent = agentEntities.create({ serverId: 'srv_test', name: 'worktree-agent-2' });
    const job = jobService.create({ agentId: agent.id, projectId: project.id }, 'srv_test');
    jobService.setGitBranch(job.id, 'session/x/ticket-gone', '/tmp/definitely-does-not-exist-worktree-xyz');

    const resolver = makeRealResolver(jobService, projectService);
    expect(resolver(job.id)).toBe('/home/user/shared-checkout-2');
  });

  it('end-to-end: a File node write for a worktree-backed job lands in the worktree, not startingFolder', async () => {
    const sharedCheckout = mkdtempSync(path.join(tmpdir(), 'wf-shared-'));
    try {
      const project = projectService.create({
        serverId: 'srv_test',
        name: 'worktree-e2e-project',
        startingFolder: sharedCheckout,
      });
      const agent = agentEntities.create({ serverId: 'srv_test', name: 'worktree-e2e-agent' });
      const job = jobService.create({ agentId: agent.id, projectId: project.id }, 'srv_test');
      jobService.setGitBranch(job.id, 'session/x/ticket-e2e', worktreeDir);

      const resolver = makeRealResolver(jobService, projectService);
      const executor = new FileNodeExecutor(resolver);
      const node = { ...makeFileNode('write', 'isolated.txt'), data: { op: 'write' as const, path: 'isolated.txt', content: 'from worktree' } };
      await executor.execute(node, makeExecCtx(job.id));

      expect(existsSync(path.join(worktreeDir, 'isolated.txt'))).toBe(true);
      expect(existsSync(path.join(sharedCheckout, 'isolated.txt'))).toBe(false);
    } finally {
      rmSync(sharedCheckout, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Terminal default-cwd resolver — worktree preference
//
// The `defaultCwdForJob` closure wired by wireWorkflowSubsystem prefers a
// job's recorded worktree path over the project's startingFolder, so that
// worktree-backed jobs (e.g. the widget GitHub coder) run their workflow
// terminals INSIDE the isolated worktree. We mirror the exact closure logic
// here (same convention as makeRealResolver above) so the test verifies the
// real contract without re-wiring the whole subsystem.
// ---------------------------------------------------------------------------

function makeDefaultCwdForJob(js: JobService, ps: ProjectService) {
  return (jobId: string): string | undefined => {
    const job = js.get(jobId);
    if (!job) return undefined;
    if (job.gitWorktreePath) return job.gitWorktreePath;
    if (!job.projectId) return undefined;
    return ps.get(job.projectId)?.startingFolder ?? undefined;
  };
}

describe('defaultCwdForJob — worktree preference', () => {
  it('prefers the job gitWorktreePath over the project startingFolder', () => {
    const project = projectService.create({
      serverId: 'srv_test',
      name: 'cwd-project',
      startingFolder: '/home/user/shared-checkout',
    });
    const agent = agentEntities.create({ serverId: 'srv_test', name: 'cwd-agent' });
    const job = jobService.create({ agentId: agent.id, projectId: project.id }, 'srv_test');

    const resolve = makeDefaultCwdForJob(jobService, projectService);

    // Before a worktree is recorded → falls back to the project startingFolder.
    expect(resolve(job.id)).toBe('/home/user/shared-checkout');

    // After setGitBranch records a worktree → the worktree path wins.
    jobService.setGitBranch(job.id, 'session/x/ticket-deadbeef', '/home/sessions/wt');
    expect(resolve(job.id)).toBe('/home/sessions/wt');
  });

  it('returns undefined for an unknown job', () => {
    const resolve = makeDefaultCwdForJob(jobService, projectService);
    expect(resolve('does-not-exist')).toBeUndefined();
  });
});

describe('makeWorkflowChatPoster — delivery contract (post() boolean return)', () => {
  // Unit tests with minimal stubs — we only exercise the 4 collaborators
  // the factory actually touches. A real DB-backed integration test is
  // covered by the broader subsystem smoke tests above.

  function makePoster(opts: {
    job: { channelId?: string | null } | null;
    channel: { id: string; name: string } | null;
    agent?: { id: string; name: string } | null;
  }) {
    const addConversationMessage = vi.fn();
    const emitCalls: Array<{ event: string; channelId: string; payload: unknown }> = [];
    const poster = makeWorkflowChatPoster({
      channelService: {
        get: (_id: string) => opts.channel as any,
        addConversationMessage,
      } as unknown as ChannelService,
      jobService: {
        get: (_id: string) => opts.job as any,
      } as unknown as JobService,
      agentEntities: {
        get: (_id: string) => (opts.agent ?? null) as any,
      } as unknown as AgentEntityService,
      eventBus: {
        emit: (event: string, channelId: string, payload: unknown) => {
          emitCalls.push({ event, channelId, payload });
        },
      } as unknown as ServerEventBus,
    });
    return { poster, addConversationMessage, emitCalls };
  }

  it('returns false when the job has no channelId (headless run)', () => {
    const { poster, addConversationMessage, emitCalls } = makePoster({
      job: { channelId: null },
      channel: null,
    });
    const result = poster.post({ jobId: 'j1', agentId: 'a1', message: 'hi' });
    expect(result).toBe(false);
    expect(addConversationMessage).not.toHaveBeenCalled();
    expect(emitCalls).toHaveLength(0);
  });

  it('returns false when channelId resolves to nothing (stale/deleted channel)', () => {
    // P3 regression: the previous implementation continued past a null
    // channel lookup, fell back to senderId='system', persisted the
    // message, and returned true — falsely telling callers like
    // handleModifyWorkflow that the prompt was delivered.
    const { poster, addConversationMessage } = makePoster({
      job: { channelId: 'chan_stale' },
      channel: null,
    });
    const result = poster.post({ jobId: 'j1', agentId: 'a1', message: 'hi' });
    expect(result).toBe(false);
    expect(addConversationMessage).not.toHaveBeenCalled();
  });

  it('returns true and persists message when channel resolves', () => {
    const { poster, addConversationMessage, emitCalls } = makePoster({
      job: { channelId: 'chan_live' },
      channel: { id: 'chan_live', name: 'chat' },
      agent: { id: 'agent_x', name: 'Test Agent' },
    });
    const result = poster.post({ jobId: 'j1', agentId: 'agent_x', message: 'hi' });
    expect(result).toBe(true);
    expect(addConversationMessage).toHaveBeenCalledWith(
      'chan_live',
      'assistant',
      'hi',
      expect.objectContaining({ senderId: 'agent_x', senderName: 'Test Agent' }),
    );
    expect(emitCalls).toEqual([
      expect.objectContaining({
        event: 'agent:message',
        channelId: 'chan_live',
        payload: expect.objectContaining({ role: 'assistant', content: 'hi' }),
      }),
    ]);
  });

  it('falls back to channel id/name for sender when agent entity is missing (QuickTask path)', () => {
    const { poster, addConversationMessage } = makePoster({
      job: { channelId: 'chan_live' },
      channel: { id: 'chan_live', name: 'QuickTask Channel' },
      agent: null, // QuickTask jobs have no persistent agent
    });
    const result = poster.post({ jobId: 'j1', agentId: null, message: 'hi' });
    expect(result).toBe(true);
    expect(addConversationMessage).toHaveBeenCalledWith(
      'chan_live',
      'assistant',
      'hi',
      expect.objectContaining({ senderId: 'chan_live', senderName: 'QuickTask Channel' }),
    );
  });
});
