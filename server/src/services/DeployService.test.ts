import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DeployService, DeployError } from './DeployService.js';
import type { DeployRecord } from '@runhq/server-protocol';
import { makeDeployedStatus } from '@runhq/server-protocol';

/** The project's folder: a fresh directory that is no git repository, so no branch resolves and promotion goes by
 * status. (The test's own checkout would decide that otherwise: a clone with a local `main` resolves a commit.) */
const PROJECT_FOLDER = fs.mkdtempSync(path.join(os.tmpdir(), 'runhq-deploy-test-'));

/**
 * Unit tests for the deploy pipeline-promotion + auto-close logic. We drive the
 * private `applyTaskStatusUpdates` directly (currentSha=null skips the git
 * safety-net scan) so the promotion rules are tested without a real repo.
 */
describe('DeployService.applyTaskStatusUpdates (pipeline promotion)', () => {
  const STG = { id: 'stg', name: 'staging', branch: 'staging', command: 'echo', onDeploySuccess: 'promote_and_close' };
  const PROD = { id: 'prod', name: 'production', branch: 'main', command: 'echo', onDeploySuccess: 'promote_and_close' };

  function makeService(opts: {
    todos: Array<{ id: string; canonicalTaskId: string | null; status: string; title?: string }>;
    jobsByTodo?: Record<string, Array<{ id: string; gitBranch: string | null; pinnedAt?: number | null; keptAt?: number | null }>>;
    mergedIntoBaseByBranch?: Record<string, boolean | null>;
  }) {
    const updateTask = vi.fn().mockResolvedValue(undefined);
    const archive = vi.fn().mockReturnValue(true);
    const getBranchSummary = vi.fn(async (_p: string, branch: string) => ({
      mergedIntoBase: opts.mergedIntoBaseByBranch?.[branch] ?? null,
    }));
    const emit = vi.fn();
    const markDeployed = vi.fn();
    const clearDeployed = vi.fn();
    const byId = new Map(opts.todos.map((t) => [t.id, t]));

    const deps: any = {
      serverId: 's1',
      projectService: {
        get: () => ({ name: 'Proj', deployConfig: { environments: [STG, PROD] } }),
        getDeployHistory: () => [],
      },
      eventBus: { emit },
      jobService: {
        getByGitBranch: () => null,
        listByTodoId: (todoId: string) => opts.jobsByTodo?.[todoId] ?? [],
        archive,
        get: (id: string) => ({ id }),
      },
      taskReadService: {
        list: async () => opts.todos,
        get: async (id: string) => byId.get(id) ?? null,
      },
      executionStateService: { markDeployed, clearDeployed },
      canonicalTaskApi: { updateTask, addActivity: async (taskId: string, body: Record<string, unknown>) => ({ id: `act_${taskId}`, taskId, type: body.type, createdAt: new Date().toISOString() }) },
      repoService: { getBranchSummary },
    };
    return { service: new DeployService(deps), updateTask, archive, getBranchSummary, markDeployed, clearDeployed };
  }

  it('promotes merged + lower-env tasks to the target env, never demoting', async () => {
    const { service, updateTask } = makeService({
      todos: [
        { id: 't_merged', canonicalTaskId: 'c_merged', status: 'merged', title: 'Merged ticket' },
        { id: 't_stg', canonicalTaskId: 'c_stg', status: makeDeployedStatus('stg'), title: 'Staging ticket' },
        { id: 't_prod', canonicalTaskId: 'c_prod', status: makeDeployedStatus('prod') },
        { id: 't_done', canonicalTaskId: 'c_done', status: 'done' },
        { id: 't_cancelled', canonicalTaskId: 'c_cancelled', status: 'cancelled' },
      ],
    });

    const updated = await (service as any).applyTaskStatusUpdates('p1', PROD, null, '/x');

    const target = makeDeployedStatus('prod');
    expect(updateTask).toHaveBeenCalledWith('c_merged', expect.objectContaining({ status: target }));
    expect(updateTask).toHaveBeenCalledWith('c_stg', expect.objectContaining({ status: target }));
    // already at target, below-merged, or cancelled → untouched
    expect(updateTask).not.toHaveBeenCalledWith('c_prod', expect.anything());
    expect(updateTask).not.toHaveBeenCalledWith('c_done', expect.anything());
    expect(updateTask).not.toHaveBeenCalledWith('c_cancelled', expect.anything());
    // Returns a rich snapshot {canonicalTaskId, todoId, title} for each promoted
    // ticket — the source of both the deploy record and the cloud mirror.
    expect(updated.map((t: any) => t.canonicalTaskId).sort()).toEqual(['c_merged', 'c_stg']);
    expect(updated).toContainEqual({ canonicalTaskId: 'c_merged', todoId: 't_merged', title: 'Merged ticket' });
    expect(updated).toContainEqual({ canonicalTaskId: 'c_stg', todoId: 't_stg', title: 'Staging ticket' });
  });

  it('stamps the deploy anchor (markDeployed) for each task promoted to a deployed status', async () => {
    const { service, markDeployed } = makeService({
      todos: [
        { id: 't_merged', canonicalTaskId: 'c_merged', status: 'merged' },
        { id: 't_stg', canonicalTaskId: 'c_stg', status: makeDeployedStatus('stg') },
        { id: 't_prod', canonicalTaskId: 'c_prod', status: makeDeployedStatus('prod') },
      ],
    });

    await (service as any).applyTaskStatusUpdates('p1', PROD, null, '/x');

    // Both promoted tasks get anchored; the already-at-target task is untouched.
    expect(markDeployed).toHaveBeenCalledWith('t_merged', expect.any(Number));
    expect(markDeployed).toHaveBeenCalledWith('t_stg', expect.any(Number));
    expect(markDeployed).not.toHaveBeenCalledWith('t_prod', expect.anything());
  });

  it('auto-closes jobs whose branch is fully merged, leaving others open', async () => {
    const { service, archive } = makeService({
      todos: [{ id: 't1', canonicalTaskId: 'c1', status: 'merged' }],
      jobsByTodo: {
        t1: [
          { id: 'job_done', gitBranch: 'b_done' },
          { id: 'job_wip', gitBranch: 'b_wip' },
        ],
      },
      mergedIntoBaseByBranch: { b_done: true, b_wip: false },
    });

    await (service as any).applyTaskStatusUpdates('p1', STG, null, '/x');

    // The archive names the deploy that caused it — a job taken out of the list
    // has to be able to say what took it.
    expect(archive).toHaveBeenCalledWith('job_done', expect.objectContaining({
      kind: 'deploy_promotion',
      environmentId: 'stg',
      environmentName: 'staging',
      gitBranch: 'b_done',
    }));
    expect(archive.mock.calls.map((c: unknown[]) => c[0])).not.toContain('job_wip');
  });

  it('never auto-closes a pinned job, even when its branch is fully merged', async () => {
    const { service, archive, getBranchSummary } = makeService({
      todos: [{ id: 't1', canonicalTaskId: 'c1', status: 'merged' }],
      jobsByTodo: {
        t1: [
          { id: 'job_pinned', gitBranch: 'b_pinned', pinnedAt: 1234 },
          { id: 'job_done', gitBranch: 'b_done', pinnedAt: null },
        ],
      },
      mergedIntoBaseByBranch: { b_pinned: true, b_done: true },
    });

    await (service as any).applyTaskStatusUpdates('p1', STG, null, '/x');

    expect(archive).toHaveBeenCalledWith('job_done', expect.objectContaining({ kind: 'deploy_promotion' }));
    expect(archive.mock.calls.map((c: unknown[]) => c[0])).not.toContain('job_pinned');
    // The pin is decided before the merge check — no git round-trip for a pinned job.
    expect(getBranchSummary).not.toHaveBeenCalledWith('p1', 'b_pinned');
  });

  // Regression: a job un-archived by hand was archived again 13 minutes later by
  // the next deploy of its own branch.
  it('never auto-closes a job a person un-archived, even when its branch is fully merged', async () => {
    const { service, archive, getBranchSummary } = makeService({
      todos: [{ id: 't1', canonicalTaskId: 'c1', status: 'merged' }],
      jobsByTodo: {
        t1: [
          { id: 'job_kept', gitBranch: 'b_kept', pinnedAt: null, keptAt: 1234 },
          { id: 'job_done', gitBranch: 'b_done', pinnedAt: null, keptAt: null },
        ],
      },
      mergedIntoBaseByBranch: { b_kept: true, b_done: true },
    });

    await (service as any).applyTaskStatusUpdates('p1', STG, null, '/x');

    expect(archive).toHaveBeenCalledWith('job_done', expect.objectContaining({ kind: 'deploy_promotion' }));
    expect(archive.mock.calls.map((c: unknown[]) => c[0])).not.toContain('job_kept');
    expect(getBranchSummary).not.toHaveBeenCalledWith('p1', 'b_kept');
  });
});

/**
 * Tests for halting a running deploy: `interrupt()` sends Ctrl+C, escalates to a
 * hard kill if ignored, and the run finalizes as `cancelled` (never `failure`).
 */
describe('DeployService.interrupt (halt a running deploy)', () => {
  const ENV = { id: 'stg', name: 'staging', branch: 'staging', command: 'echo hi', onDeploySuccess: 'none' };

  /** Minimal TerminalSessionManager double with a working `on/off('exit')` bridge. */
  function makeTerminalManager() {
    const exitHandlers = new Set<(sessionId: string, code: number) => void>();
    let alive = true;
    const mgr = {
      createSession: vi.fn().mockReturnValue('term1'),
      write: vi.fn(),
      getCleanLog: vi.fn().mockReturnValue('build output\n'),
      getCleanLineCount: vi.fn(() => 0),
      wasInterrupted: vi.fn(() => false),
      getSession: vi.fn(() => (alive ? { id: 'term1' } : undefined)),
      close: vi.fn(() => {
        // Real close() kills the PTY → onExit fires → emit('exit'). Simulate that.
        alive = false;
        for (const h of [...exitHandlers]) h('term1', 137);
      }),
      on: vi.fn((event: string, h: (sessionId: string, code: number) => void) => {
        if (event === 'exit') exitHandlers.add(h);
      }),
      off: vi.fn((event: string, h: (sessionId: string, code: number) => void) => {
        if (event === 'exit') exitHandlers.delete(h);
      }),
      /** Test helper: fire a natural process exit (e.g. after SIGINT). */
      emitExit: (code: number) => {
        alive = false;
        for (const h of [...exitHandlers]) h('term1', code);
      },
    };
    return mgr;
  }

  function makeService(terminalManager: ReturnType<typeof makeTerminalManager>) {
    const history: DeployRecord[] = [];
    const projectService = {
      get: () => ({ id: 'p1', startingFolder: PROJECT_FOLDER, deployConfig: { environments: [ENV] } }),
      getDeployHistory: () => history,
      addDeployRecord: (_pid: string, rec: DeployRecord) => { history.unshift(rec); },
      updateDeployRecord: (_pid: string, recordId: string, patch: Partial<DeployRecord>) => {
        const rec = history.find((r) => r.id === recordId);
        if (!rec) return null;
        Object.assign(rec, patch);
        return rec;
      },
    };
    const syncDeploy = vi.fn().mockResolvedValue(undefined);
    const deps: any = {
      serverId: 's1', projectService, terminalManager, eventBus: { emit: vi.fn() },
      canonicalTaskApi: { syncDeploy },
    };
    return { service: new DeployService(deps), history, syncDeploy };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends Ctrl+C and finalizes the run as cancelled when the process exits', async () => {
    const tm = makeTerminalManager();
    const { service, history } = makeService(tm);

    const rec = await service.trigger({ projectId: 'p1', environmentId: 'stg' });
    expect(rec.outcome).toBe('running');

    service.interrupt({ projectId: 'p1', recordId: rec.id });
    expect(tm.write).toHaveBeenCalledWith('term1', '\x03');

    // SIGINT usually surfaces as a non-zero exit; it must still read as cancelled.
    tm.emitExit(130);
    expect(history[0].outcome).toBe('cancelled');
    expect(history[0].exitCode).toBe(130);
    expect(tm.close).not.toHaveBeenCalled();
    // We watched this process exit, so its start→finish span IS its duration —
    // only the orphan reaper (which never saw the exit) sets `interrupted`.
    expect(history[0].interrupted).toBeFalsy();
    expect(history[0].finishedAt).toBeTruthy();
  });

  it('does not mark an observed non-zero exit as interrupted', async () => {
    const tm = makeTerminalManager();
    const { service, history } = makeService(tm);

    await service.trigger({ projectId: 'p1', environmentId: 'stg' });
    tm.emitExit(1);

    // Same terminal outcome as a reaped orphan ('failure'), but here we saw the
    // exit code — the Deploy tab may show how long it took.
    expect(history[0].outcome).toBe('failure');
    expect(history[0].exitCode).toBe(1);
    expect(history[0].interrupted).toBeFalsy();
  });

  it('escalates to a hard kill when the process ignores SIGINT', async () => {
    vi.useFakeTimers();
    const tm = makeTerminalManager();
    const { service, history } = makeService(tm);

    const rec = await service.trigger({ projectId: 'p1', environmentId: 'stg' });
    service.interrupt({ projectId: 'p1', recordId: rec.id });

    // Process ignores Ctrl+C — nothing has exited yet.
    expect(history[0].outcome).toBe('running');
    expect(tm.close).not.toHaveBeenCalled();

    // After the escalation grace, the still-alive PTY is force-killed.
    vi.advanceTimersByTime(5_000);
    expect(tm.close).toHaveBeenCalledWith('term1');
    expect(history[0].outcome).toBe('cancelled');
  });

  it('does not hard-kill if the process exits before the escalation grace', async () => {
    vi.useFakeTimers();
    const tm = makeTerminalManager();
    const { service } = makeService(tm);

    const rec = await service.trigger({ projectId: 'p1', environmentId: 'stg' });
    service.interrupt({ projectId: 'p1', recordId: rec.id });
    tm.emitExit(130); // responded to Ctrl+C

    vi.advanceTimersByTime(5_000);
    expect(tm.close).not.toHaveBeenCalled();
  });

  it('throws when the run is not running', async () => {
    const tm = makeTerminalManager();
    const { service } = makeService(tm);

    const rec = await service.trigger({ projectId: 'p1', environmentId: 'stg' });
    tm.emitExit(0); // finished successfully

    expect(() => service.interrupt({ projectId: 'p1', recordId: rec.id })).toThrow(DeployError);
    expect(() => service.interrupt({ projectId: 'p1', recordId: 'nope' })).toThrow(DeployError);
  });

  it('a second Stop click while halting is a no-op', async () => {
    const tm = makeTerminalManager();
    const { service } = makeService(tm);

    const rec = await service.trigger({ projectId: 'p1', environmentId: 'stg' });
    service.interrupt({ projectId: 'p1', recordId: rec.id });
    service.interrupt({ projectId: 'p1', recordId: rec.id });
    expect(tm.write).toHaveBeenCalledTimes(1);
  });

  // The ENV in this describe has onDeploySuccess='none', so a successful exit
  // ships no tickets — but the terminal deploy is still mirrored to the cloud so
  // the widget/Deploy tab record it (with an empty ticket list).
  it('mirrors a terminal deploy to the cloud with the run metadata', async () => {
    const tm = makeTerminalManager();
    const { service, syncDeploy } = makeService(tm);

    const rec = await service.trigger({ projectId: 'p1', environmentId: 'stg' });
    tm.emitExit(0); // success
    // syncDeployToCloud runs in a fire-and-forget promise; let the microtask flush.
    await Promise.resolve();
    await Promise.resolve();

    // Start mirror (running) + terminal mirror (success).
    expect(syncDeploy).toHaveBeenCalledTimes(2);
    const payload = syncDeploy.mock.calls[1][0];
    expect(payload).toMatchObject({ id: rec.id, environmentName: 'staging', outcome: 'success', tickets: [] });
  });

  // The Home cockpit's running-deploy strip reads the cloud `deploys` mirror, so
  // an in-flight run must be visible there from the moment it starts — not only
  // once it reaches a terminal outcome.
  it('mirrors the running record to the cloud at trigger time', async () => {
    const tm = makeTerminalManager();
    const { service, syncDeploy } = makeService(tm);

    const rec = await service.trigger({ projectId: 'p1', environmentId: 'stg' });

    expect(syncDeploy).toHaveBeenCalledTimes(1);
    const payload = syncDeploy.mock.calls[0][0];
    expect(payload).toMatchObject({
      id: rec.id,
      environmentName: 'staging',
      outcome: 'running',
      finishedAt: null,
      tickets: [],
    });
  });

  // When a successful deploy resolves its shipped tickets asynchronously, the
  // TERMINAL mirror must fire EXACTLY ONCE — after the ticket list is known —
  // never an early empty terminal sync that could land last and clobber the
  // tickets. (The start-of-run `running` mirror is separate and carries none.)
  it('mirrors an auto-update deploy exactly once, with the resolved tickets', async () => {
    const AUTO_ENV = { id: 'prod', name: 'production', branch: 'main', command: 'echo hi', onDeploySuccess: 'promote_and_close' };
    const tm = makeTerminalManager();
    const history: DeployRecord[] = [];
    const syncDeploy = vi.fn().mockResolvedValue(undefined);
    const promoted = { id: 't1', canonicalTaskId: 'c1', status: 'merged', title: 'Shipped ticket' };
    const deps: any = {
      serverId: 's1',
      projectService: {
        get: () => ({ id: 'p1', name: 'Proj', startingFolder: PROJECT_FOLDER, deployConfig: { environments: [AUTO_ENV] } }),
        getDeployHistory: () => history,
        addDeployRecord: (_p: string, rec: DeployRecord) => { history.unshift(rec); },
        updateDeployRecord: (_p: string, id: string, patch: Partial<DeployRecord>) => {
          const rec = history.find((r) => r.id === id);
          if (!rec) return null;
          Object.assign(rec, patch);
          return rec;
        },
      },
      terminalManager: tm,
      eventBus: { emit: vi.fn() },
      jobService: { getByGitBranch: () => null, listByTodoId: () => [], archive: vi.fn(), get: (id: string) => ({ id }) },
      taskReadService: { list: async () => [promoted], get: async () => promoted },
      executionStateService: { markDeployed: vi.fn(), clearDeployed: vi.fn() },
      canonicalTaskApi: { updateTask: vi.fn().mockResolvedValue(undefined), syncDeploy, addActivity: async (taskId: string, body: Record<string, unknown>) => ({ id: `act_${taskId}`, taskId, type: body.type, createdAt: new Date().toISOString() }) },
      repoService: { getBranchSummary: async () => ({ mergedIntoBase: false }) },
    };
    const service = new DeployService(deps);

    await service.trigger({ projectId: 'p1', environmentId: 'prod' });
    tm.emitExit(0); // success → applyTaskStatusUpdates runs, then a single mirror
    // Flush the async promotion + fire-and-forget mirror chain.
    for (let i = 0; i < 10; i++) await Promise.resolve();

    // Call 0 is the start-of-run `running` mirror; exactly one terminal mirror
    // follows, carrying the resolved ticket list.
    expect(syncDeploy).toHaveBeenCalledTimes(2);
    expect(syncDeploy.mock.calls[0][0]).toMatchObject({ outcome: 'running' });
    const payload = syncDeploy.mock.calls[1][0];
    expect(payload).toMatchObject({ outcome: 'success', environmentName: 'production' });
    expect(payload.tickets).toEqual([{ taskId: 'c1', title: 'Shipped ticket' }]);
  });
});

/**
 * Tests for `trigger()`'s serialize + orphan-reap guard: a record left `running`
 * whose terminal session no longer exists (server restart, lost PTY) must not
 * block new deploys forever, but a *genuinely* running deploy (live session)
 * must reject a second concurrent trigger rather than racing two PTYs / two
 * `onExit` listeners against the same history entry.
 */
describe('DeployService.trigger (serialize deploys + reap orphaned running records)', () => {
  const ENV = { id: 'stg', name: 'staging', branch: 'staging', command: 'echo hi', onDeploySuccess: 'none' };

  const baseRecord: DeployRecord = {
    id: 'orphan',
    projectId: 'p1',
    environmentId: 'stg',
    environmentName: 'staging',
    branch: 'staging',
    command: 'echo hi',
    triggeredByUserId: null,
    triggeredByUserName: null,
    startedAt: Date.now() - 60_000,
    finishedAt: null,
    outcome: 'running',
    exitCode: null,
    commitSha: null,
    terminalId: 'gone',
    terminalAgentId: 'deploy-p1',
    logTail: null,
    updatedTaskIds: [],
  };

  /**
   * Terminal manager double whose `createSession` mints a fresh id per call
   * (unlike the fixed-`term1` double above) and whose `getSession` reflects
   * only ids actually minted here — so a seeded record referencing an
   * unrelated/dead id (e.g. `'gone'`) correctly reads as orphaned. Like the real
   * manager, each live session records the `agentId` it was created under, so
   * `reapOrphans` can distinguish a genuine deploy session from a post-restart
   * id collision with an unrelated (non-deploy) session.
   */
  function makeTerminalManager() {
    let counter = 0;
    const liveSessions = new Map<string, { id: string; agentId: string }>();
    return {
      createSession: vi.fn((agentId: string) => {
        const id = `term${++counter}`;
        liveSessions.set(id, { id, agentId });
        return id;
      }),
      write: vi.fn(),
      getCleanLog: vi.fn().mockReturnValue(''),
      getCleanLineCount: vi.fn(() => 0),
      wasInterrupted: vi.fn(() => false),
      getSession: vi.fn((id: string) => liveSessions.get(id)),
      close: vi.fn(),
      on: vi.fn(),
      off: vi.fn(),
      /** Test helper: register an unrelated (non-deploy) live session at an id. */
      registerForeignSession: (id: string, agentId: string) => {
        liveSessions.set(id, { id, agentId });
      },
    };
  }

  function makeService(terminalManager: ReturnType<typeof makeTerminalManager>) {
    const history: DeployRecord[] = [];
    const emit = vi.fn();
    const projectService = {
      get: () => ({ id: 'p1', startingFolder: PROJECT_FOLDER, deployConfig: { environments: [ENV] } }),
      list: (_serverId: string) => [{ id: 'p1' }],
      getDeployHistory: () => history,
      addDeployRecord: (_pid: string, rec: DeployRecord) => { history.unshift(rec); },
      updateDeployRecord: (_pid: string, recordId: string, patch: Partial<DeployRecord>) => {
        const rec = history.find((r) => r.id === recordId);
        if (!rec) return null;
        Object.assign(rec, patch);
        return rec;
      },
    };
    const deps: any = {
      serverId: 's1', projectService, terminalManager, eventBus: { emit },
    };
    return { service: new DeployService(deps), history, emit };
  }

  it('rejects a second deploy while one is genuinely running', async () => {
    const tm = makeTerminalManager();
    const { service } = makeService(tm);

    const first = await service.trigger({ projectId: 'p1', environmentId: 'stg' });
    expect(first.outcome).toBe('running');

    // getSession resolves first.terminalId to a live session in this harness,
    // so the deploy is genuinely still running — a second trigger must reject.
    await expect(service.trigger({ projectId: 'p1', environmentId: 'stg' }))
      .rejects.toThrow(/already running/i);
  });

  it('allows a concurrent deploy to a DIFFERENT environment (per-env serialization)', async () => {
    const tm = makeTerminalManager();
    const history: DeployRecord[] = [];
    const projectService = {
      get: () => ({
        id: 'p1', startingFolder: PROJECT_FOLDER,
        deployConfig: { environments: [
          { id: 'stg', name: 'staging', branch: 'staging', command: 'echo hi', onDeploySuccess: 'none' },
          { id: 'prod', name: 'production', branch: 'main', command: 'echo hi', onDeploySuccess: 'none' },
        ] },
      }),
      list: (_s: string) => [{ id: 'p1' }],
      getDeployHistory: () => history,
      addDeployRecord: (_p: string, r: DeployRecord) => { history.unshift(r); },
      updateDeployRecord: (_p: string, id: string, patch: Partial<DeployRecord>) => {
        const r = history.find((x) => x.id === id); if (!r) return null; Object.assign(r, patch); return r;
      },
    };
    const service = new DeployService({ serverId: 's1', projectService, terminalManager: tm, eventBus: { emit: vi.fn() } } as any);

    const stg = await service.trigger({ projectId: 'p1', environmentId: 'stg' });
    expect(stg.outcome).toBe('running');
    // Same env while it runs → rejected.
    await expect(service.trigger({ projectId: 'p1', environmentId: 'stg' })).rejects.toThrow(/already running/i);
    // Different env → allowed to run concurrently (production while staging runs).
    const prod = await service.trigger({ projectId: 'p1', environmentId: 'prod' });
    expect(prod.outcome).toBe('running');
    expect(
      history.filter((r) => r.outcome === 'running').map((r) => r.environmentId).sort(),
    ).toEqual(['prod', 'stg']);

    // An unknown env reports 404, not a misleading "already running" 409, even
    // while other deploys are in flight (env validated before the serialize check).
    await expect(service.trigger({ projectId: 'p1', environmentId: 'gone' }))
      .rejects.toThrow(/not configured/i);
  });

  it('reaps an orphaned running record (dead session) and allows a new deploy', async () => {
    const tm = makeTerminalManager();
    const { service, history } = makeService(tm);

    // Seed a running record whose terminalId ('gone') never resolves to a
    // session in this harness — simulating a server restart that lost the PTY.
    history.push({ ...baseRecord });

    const rec = await service.trigger({ projectId: 'p1', environmentId: 'stg' });
    expect(rec.outcome).toBe('running');

    const orphan = history.find((r) => r.id === 'orphan');
    expect(orphan?.outcome).toBe('failure');
    expect(orphan?.finishedAt).toBeTruthy();
    expect(orphan?.terminalId).toBeNull();
    // `finishedAt` above is when the reaper *noticed*, not when the deploy died.
    // The flag tells consumers (the Deploy tab's duration) not to read that span
    // as how long the deploy took.
    expect(orphan?.interrupted).toBe(true);
  });

  it('reaps an orphan whose terminalId collides with an unrelated post-restart session', async () => {
    const tm = makeTerminalManager();
    const { service, history } = makeService(tm);

    // Session ids reset on every boot (`terminal-<n>` from 1), so a persisted
    // deploy record's terminalId can be re-minted after a restart for an
    // UNRELATED, non-deploy session (agent bash tool, interactive terminal).
    // That collision resolves to a LIVE session — but with a different agentId —
    // and must NOT be mistaken for the (dead) deploy: the orphan must still reap.
    history.push({ ...baseRecord, terminalId: 'terminal-5', terminalAgentId: 'deploy-p1' });
    tm.registerForeignSession('terminal-5', 'agent-bash-tool');

    const rec = await service.trigger({ projectId: 'p1', environmentId: 'stg' });
    expect(rec.outcome).toBe('running');

    const orphan = history.find((r) => r.id === 'orphan');
    expect(orphan?.outcome).toBe('failure');
    expect(orphan?.finishedAt).toBeTruthy();
    expect(orphan?.terminalId).toBeNull();
  });

  it('listHistory reaps an orphaned running record on read (Deploy tab self-heals on view)', async () => {
    const tm = makeTerminalManager();
    const { service, history, emit } = makeService(tm);

    // Seed a running record whose terminalId never resolves to a live session —
    // the exact state a server restart mid-deploy leaves behind: the Deploy tab
    // shows "Running" while the terminal reports "session not found".
    history.push({ ...baseRecord });

    // Merely reading the history (what loading the Deploy tab does) must finalize
    // the orphan — without a server boot or a new deploy trigger.
    const returned = service.listHistory('p1');

    const orphan = returned.find((r) => r.id === 'orphan');
    expect(orphan?.outcome).toBe('failure');
    expect(orphan?.finishedAt).toBeTruthy();
    expect(orphan?.terminalId).toBeNull();
    // Connected clients are notified of the corrected status.
    expect(emit).toHaveBeenCalledWith('deploy:update', expect.objectContaining({ projectId: 'p1' }));
  });

  it('listHistory leaves a genuinely running deploy untouched (live session)', async () => {
    const tm = makeTerminalManager();
    const { service, history } = makeService(tm);

    // A real in-flight deploy: its session is live and carries the deploy agentId.
    const live = await service.trigger({ projectId: 'p1', environmentId: 'stg' });
    expect(live.outcome).toBe('running');

    const returned = service.listHistory('p1');
    expect(returned.find((r) => r.id === live.id)?.outcome).toBe('running');
    expect(history.filter((r) => r.outcome === 'running')).toHaveLength(1);
  });

  it('reconcileOrphanedRuns finalizes running records with no live session across projects', async () => {
    const tm = makeTerminalManager();
    const { service, history } = makeService(tm);

    // Seed a running record whose terminalId never resolves to a live session
    // (simulating a server restart) — reconcileOrphanedRuns sweeps every
    // project returned by projectService.list(serverId) at boot.
    history.push({ ...baseRecord });

    service.reconcileOrphanedRuns();

    const rec = history.find((r) => r.id === 'orphan');
    expect(rec?.outcome).toBe('failure');
  });
});

/**
 * Deploying is the operator's call. Production used to refuse while any ticket
 * whose branch was in the deploy range still had a live agent job ("N tickets
 * are still being worked on"); that gate was removed — what ships is what is on
 * the branch, and work in flight on a ticket never stands in the way.
 */
describe('DeployService.trigger (open tickets never block a deploy)', () => {
  const PROD = { id: 'prod', name: 'production', branch: 'main', command: 'echo ship', onDeploySuccess: 'promote_and_close' };
  let dir: string;
  let baseSha: string;

  function git(cwd: string, args: string[]): string {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-open-ticket-'));
    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    git(dir, ['config', 'user.name', 'Test']);
    git(dir, ['config', 'commit.gpgsign', 'false']);
    fs.writeFileSync(path.join(dir, 'base.txt'), 'base');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'base commit']);
    baseSha = git(dir, ['rev-parse', 'HEAD']);
    // A ticket's branch lands in main while the ticket is still being worked on.
    git(dir, ['checkout', '-q', '-b', 'ticket-billing']);
    fs.writeFileSync(path.join(dir, 'billing.txt'), 'half built');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'wip billing']);
    git(dir, ['checkout', '-q', 'main']);
    git(dir, ['merge', '-q', '--no-ff', 'ticket-billing', '-m', "Merge pull request #1 from runhq-io/ticket-billing"]);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function makeService(jobStatus: string, todoStatus: string, envs = [PROD]) {
    const todo = { id: 't1', canonicalTaskId: 'c1', status: todoStatus, title: 'Half-built billing flow' };
    // A prior successful deploy at the base commit makes the scan range
    // `baseSha..HEAD`, which is where the merge commit above sits.
    const history: DeployRecord[] = [{
      id: 'd0', environmentId: 'prod', outcome: 'success', commitSha: baseSha,
    } as unknown as DeployRecord];
    const createSession = vi.fn().mockReturnValue('term1');
    const deps: any = {
      serverId: 's1',
      projectService: {
        get: () => ({ id: 'p1', name: 'Proj', startingFolder: dir, deployConfig: { environments: envs } }),
        getDeployHistory: () => history,
        addDeployRecord: (_p: string, rec: DeployRecord) => { history.unshift(rec); },
        updateDeployRecord: () => null,
      },
      terminalManager: {
        createSession,
        getSession: vi.fn(),
        getCleanLog: vi.fn().mockReturnValue(''),
        getCleanLineCount: vi.fn(() => 0),
        write: vi.fn(),
        close: vi.fn(),
        on: vi.fn(),
        off: vi.fn(),
      },
      eventBus: { emit: vi.fn() },
      jobService: {
        getByGitBranch: (_s: string, branch: string) => branch === 'ticket-billing' ? { id: 'j1', todoId: 't1' } : null,
        listByTodoId: () => [{ id: 'j1', status: jobStatus, gitBranch: 'ticket-billing', todoId: 't1', projectId: 'p1' }],
      },
      taskReadService: { list: async () => [todo], get: async () => todo },
    };
    return { service: new DeployService(deps), createSession };
  }

  for (const jobStatus of ['working', 'needs_help', 'queued', 'running']) {
    it(`deploys production while a merged ticket is in progress with a ${jobStatus} job`, async () => {
      const { service, createSession } = makeService(jobStatus, 'in_progress');

      const rec = await service.trigger({ projectId: 'p1', environmentId: 'prod' });

      expect(rec.outcome).toBe('running');
      expect(createSession).toHaveBeenCalledTimes(1);
    });
  }
});
