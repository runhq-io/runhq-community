import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutoDeployConfig, BaseBranchSyncedPayload, DeployEnvironment, DeployRecord, Project, ScheduledDeploy } from '@runhq/server-protocol';
import { AutoDeployService, type AutoDeployDeps } from './AutoDeployService.js';

const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;
const T0 = Date.UTC(2026, 9, 30, 14, 0, 0);

const PROD: DeployEnvironment = { id: 'env-prod', name: 'production', branch: 'master', command: 'pnpm deploy', onDeploySuccess: 'none' };
const STAGING: DeployEnvironment = { id: 'env-stg', name: 'staging', branch: 'staging', command: 'pnpm deploy:stg', onDeploySuccess: 'none' };

function makeProject(over: Partial<Project> = {}): Project {
  return {
    id: 'p1',
    serverId: 's1',
    name: 'App',
    sortOrder: 0,
    createdAt: 0,
    updatedAt: 0,
    baseBranch: 'master',
    github: { installationId: 1, repoOwner: 'o', repoName: 'r', defaultBranch: 'master', linkedAt: 0 } as Project['github'],
    deployConfig: { environments: [PROD, STAGING] },
    autoDeploy: { enabled: true, environmentId: PROD.id, delayMs: HOUR },
    scheduledDeploy: null,
    ...over,
  };
}

function landed(over: Partial<BaseBranchSyncedPayload> = {}, outcome: BaseBranchSyncedPayload['sync']['outcome'] = 'fast_forwarded'): BaseBranchSyncedPayload {
  return { projectId: 'p1', trigger: 'pr_merged', branch: 'ticket-a', sync: { baseBranch: 'master', outcome }, ...over };
}

function harness(projectOver: Partial<Project> = {}, testFixes: Record<string, string> = {}) {
  let project: Project | null = makeProject(projectOver);
  const bus = new EventEmitter();
  const running = new Set<string>();
  const triggered: Array<Parameters<AutoDeployDeps['deployService']['trigger']>[0]> = [];
  const wakes: Array<number | null> = [];
  const deps: AutoDeployDeps = {
    serverId: 's1',
    projectService: {
      get: (id) => (project && project.id === id ? project : null),
      list: () => (project ? [project] : []),
      setScheduledDeploy: (_id, scheduled) => { if (project) project = { ...project, scheduledDeploy: scheduled }; },
    },
    deployService: {
      isRunning: (_p, envId) => running.has(envId),
      trigger: async (opts) => {
        triggered.push(opts);
        const record = { id: `run-${triggered.length}`, projectId: opts.projectId, environmentId: opts.environmentId, environmentName: 'production', branch: 'master', command: 'x', startedAt: Date.now(), outcome: 'running', automatic: opts.automatic } as DeployRecord;
        bus.emit('deploy:update', { projectId: opts.projectId, record });
        return record;
      },
    },
    eventBus: bus as unknown as AutoDeployDeps['eventBus'],
    wake: { set: (_id, dueAt) => { wakes.push(dueAt); } },
    testFixEnvironmentFor: (_projectId, branch) => testFixes[branch] ?? null,
  };
  const service = new AutoDeployService(deps);
  return {
    service,
    bus,
    running,
    triggered,
    wakes,
    get project() { return project!; },
    setProject(next: Partial<Project>) { project = { ...project!, ...next }; },
    deleteProject() { project = null; },
    scheduled(): ScheduledDeploy | null { return project?.scheduledDeploy ?? null; },
    edit(cfg: Partial<AutoDeployConfig>) {
      project = { ...project!, autoDeploy: { ...project!.autoDeploy!, ...cfg } };
      bus.emit('project:change', project, 'updated');
    },
  };
}

function finished(envId: string, startedAt = Date.now()): { projectId: string; record: DeployRecord } {
  return { projectId: 'p1', record: { id: 'manual', projectId: 'p1', environmentId: envId, environmentName: 'production', branch: 'master', command: 'x', startedAt, outcome: 'success' } as DeployRecord };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('AutoDeployService — scheduling a deploy when work lands', () => {
  it('schedules the chosen environment one delay after a merge lands, and mirrors it to the cloud', () => {
    const h = harness();
    h.service.start();
    h.bus.emit('base-branch:synced', landed());

    expect(h.scheduled()).toEqual({
      environmentId: PROD.id, dueAt: T0 + HOUR, firstLandedAt: T0, lastLandedAt: T0, landings: 1, branches: ['ticket-a'],
    });
    expect(h.wakes.at(-1)).toBe(T0 + HOUR);
    expect(h.triggered).toHaveLength(0);
  });

  it('restarts the wait on every further merge, bundling them into one deploy', async () => {
    const h = harness();
    h.service.start();
    h.bus.emit('base-branch:synced', landed({ branch: 'ticket-a' }));
    await vi.advanceTimersByTimeAsync(30 * MIN);
    h.bus.emit('base-branch:synced', landed({ branch: 'ticket-b' }));

    expect(h.scheduled()).toMatchObject({ dueAt: T0 + 30 * MIN + HOUR, landings: 2, branches: ['ticket-a', 'ticket-b'], firstLandedAt: T0 });

    // The first merge's hour passes: nothing yet — the second merge restarted it.
    await vi.advanceTimersByTimeAsync(31 * MIN);
    expect(h.triggered).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(30 * MIN);
    expect(h.triggered).toHaveLength(1);
    expect(h.triggered[0]).toMatchObject({
      projectId: 'p1', environmentId: PROD.id, userId: null, userName: null,
      automatic: { landings: 2, branches: ['ticket-a', 'ticket-b'], firstLandedAt: T0 },
    });
    expect(h.scheduled()).toBeNull();
    expect(h.wakes.at(-1)).toBeNull();
  });

  it('deploys at once when the delay is zero', () => {
    const h = harness({ autoDeploy: { enabled: true, environmentId: PROD.id, delayMs: 0 } });
    h.service.start();
    h.bus.emit('base-branch:synced', landed());
    expect(h.triggered).toHaveLength(1);
    expect(h.scheduled()).toBeNull();
  });

  it.each(['already_current', 'dirty', 'diverged', 'fetch_failed'] as const)(
    'schedules nothing when the checkout did not move (%s) — a deploy would ship the code from before the merge',
    (outcome) => {
      const h = harness();
      h.service.start();
      h.bus.emit('base-branch:synced', landed({}, outcome));
      expect(h.scheduled()).toBeNull();
    },
  );

  it('ignores a landing on a branch the environment does not deploy', () => {
    const h = harness({ autoDeploy: { enabled: true, environmentId: STAGING.id, delayMs: HOUR } });
    h.service.start();
    h.bus.emit('base-branch:synced', landed());
    expect(h.scheduled()).toBeNull();
  });

  it('does nothing while switched off', () => {
    const h = harness({ autoDeploy: { enabled: false, environmentId: PROD.id, delayMs: HOUR } });
    h.service.start();
    h.bus.emit('base-branch:synced', landed());
    expect(h.scheduled()).toBeNull();
  });
});

describe('AutoDeployService — running the scheduled deploy', () => {
  it('waits for a deploy already running to that environment, then runs when it ends', async () => {
    const h = harness();
    h.service.start();
    h.bus.emit('base-branch:synced', landed());
    h.running.add(PROD.id);

    await vi.advanceTimersByTimeAsync(HOUR);
    expect(h.triggered).toHaveLength(0);
    expect(h.scheduled()?.waitingForRun).toBe(true);

    h.running.delete(PROD.id);
    h.bus.emit('deploy:update', finished(PROD.id, T0 - MIN));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.triggered).toHaveLength(1);
  });

  it('drops the scheduled deploy when someone deploys that environment by hand after the last merge', () => {
    const h = harness();
    h.service.start();
    h.bus.emit('base-branch:synced', landed());
    vi.advanceTimersByTime(10 * MIN);

    const manual = { ...finished(PROD.id), record: { ...finished(PROD.id).record, outcome: 'running' as const } };
    h.bus.emit('deploy:update', manual);
    expect(h.scheduled()).toBeNull();
    expect(h.wakes.at(-1)).toBeNull();
  });

  it('keeps it when the hand-started deploy began before the latest merge', () => {
    const h = harness();
    h.service.start();
    h.bus.emit('base-branch:synced', landed());
    const manual = { ...finished(PROD.id, T0 - MIN), record: { ...finished(PROD.id, T0 - MIN).record, outcome: 'running' as const } };
    h.bus.emit('deploy:update', manual);
    expect(h.scheduled()).not.toBeNull();
  });

  it('starts one deploy however many fires arrive (local timer and the cloud wake together)', async () => {
    const h = harness();
    h.service.start();
    h.bus.emit('base-branch:synced', landed());
    vi.setSystemTime(T0 + HOUR);
    const results = await Promise.all([h.service.fire('p1'), h.service.fire('p1')]);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.triggered).toHaveLength(1);
    expect(results.filter((r) => r.started)).toHaveLength(1);
    expect(await h.service.fire('p1')).toEqual({ started: false, reason: 'nothing_scheduled' });
  });

  it('declines a fire that comes before the deploy is due (a stale cloud copy)', async () => {
    const h = harness();
    h.service.start();
    h.bus.emit('base-branch:synced', landed());
    expect(await h.service.fire('p1')).toEqual({ started: false, reason: 'not_due' });
    expect(h.triggered).toHaveLength(0);
  });

  it('reports an unknown project so the cloud can treat the row as dead', async () => {
    const h = harness();
    h.service.start();
    h.deleteProject();
    expect(await h.service.fire('p1')).toEqual({ started: false, reason: 'unknown_project' });
  });
});

describe('AutoDeployService — keeping it in line with the settings', () => {
  it('drops the scheduled deploy when switched off', () => {
    const h = harness();
    h.service.start();
    h.bus.emit('base-branch:synced', landed());
    h.edit({ enabled: false });
    expect(h.scheduled()).toBeNull();
    expect(h.wakes.at(-1)).toBeNull();
  });

  it('re-times it from the last merge when the wait changes', async () => {
    const h = harness();
    h.service.start();
    h.bus.emit('base-branch:synced', landed());
    h.edit({ delayMs: 2 * HOUR });
    expect(h.scheduled()?.dueAt).toBe(T0 + 2 * HOUR);
    await vi.advanceTimersByTimeAsync(HOUR + MIN);
    expect(h.triggered).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(h.triggered).toHaveLength(1);
  });

  it('drops it when another environment is chosen', () => {
    const h = harness();
    h.service.start();
    h.bus.emit('base-branch:synced', landed());
    h.edit({ environmentId: STAGING.id });
    expect(h.scheduled()).toBeNull();
  });

  it('cancels on request', () => {
    const h = harness();
    h.service.start();
    h.bus.emit('base-branch:synced', landed());
    expect(h.service.cancel('p1')).toBe(true);
    expect(h.scheduled()).toBeNull();
    expect(h.service.cancel('p1')).toBe(false);
  });
});

describe('AutoDeployService — across a restart', () => {
  it('re-arms a stored scheduled deploy on start', async () => {
    const h = harness({
      scheduledDeploy: { environmentId: PROD.id, dueAt: T0 + 20 * MIN, firstLandedAt: T0 - HOUR, lastLandedAt: T0 - 40 * MIN, landings: 3, branches: [] },
    });
    h.service.start();
    expect(h.wakes.at(-1)).toBe(T0 + 20 * MIN);
    await vi.advanceTimersByTimeAsync(20 * MIN);
    expect(h.triggered).toHaveLength(1);
    expect(h.triggered[0].automatic.landings).toBe(3);
  });

  it('runs one that came due while the machine was down', async () => {
    const h = harness({
      scheduledDeploy: { environmentId: PROD.id, dueAt: T0 - MIN, firstLandedAt: T0 - 2 * HOUR, lastLandedAt: T0 - HOUR - MIN, landings: 1, branches: ['ticket-a'] },
    });
    h.service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.triggered).toHaveLength(1);
  });

  it('runs one that was waiting for a deploy the restart reaped', async () => {
    const h = harness({
      scheduledDeploy: { environmentId: PROD.id, dueAt: T0 - MIN, firstLandedAt: T0 - 2 * HOUR, lastLandedAt: T0 - HOUR - MIN, landings: 1, branches: [], waitingForRun: true },
    });
    h.service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.triggered).toHaveLength(1);
  });
});

// Fix failed tests: the job started for an environment's failed tests merged.
// That environment deploys again at once — the loop's whole point — not after
// the bundling wait, which every unrelated merge would restart.
describe('AutoDeployService — a merged test fix redeploys its environment at once', () => {
  const FIX = 'ticket-fix';

  it('deploys the environment whose tests failed now, marked as a test fix', async () => {
    const h = harness({}, { [FIX]: PROD.id });
    h.service.start();
    h.service.onBaseSynced(landed({ branch: FIX }));
    await vi.waitFor(() => expect(h.triggered).toHaveLength(1));
    expect(h.triggered[0]).toMatchObject({ environmentId: PROD.id, automatic: { landings: 1, branches: [FIX], testFix: true } });
    expect(h.scheduled()).toBeNull();
  });

  it('carries the merges already waiting for that environment', async () => {
    const h = harness({}, { [FIX]: PROD.id });
    h.service.start();
    h.service.onBaseSynced(landed({ branch: 'ticket-a' }));
    vi.setSystemTime(T0 + 10 * MIN);
    h.service.onBaseSynced(landed({ branch: FIX }));
    await vi.waitFor(() => expect(h.triggered).toHaveLength(1));
    expect(h.triggered[0].automatic).toMatchObject({ landings: 2, branches: ['ticket-a', FIX], testFix: true });
  });

  it('redeploys even with Deploy after merging off', async () => {
    const h = harness({ autoDeploy: { enabled: false, environmentId: null, delayMs: HOUR } }, { [FIX]: PROD.id });
    h.service.start();
    h.service.onBaseSynced(landed({ branch: FIX }));
    await vi.waitFor(() => expect(h.triggered).toHaveLength(1));
    expect(h.triggered[0]).toMatchObject({ environmentId: PROD.id, automatic: { testFix: true } });
  });

  it('waits for a deploy of that environment already running, then runs — across a restart too', async () => {
    const h = harness({ autoDeploy: { enabled: false, environmentId: null, delayMs: HOUR } }, { [FIX]: PROD.id });
    h.service.start();
    h.running.add(PROD.id);
    h.service.onBaseSynced(landed({ branch: FIX }));
    await vi.waitFor(() => expect(h.scheduled()).toMatchObject({ environmentId: PROD.id, waitingForRun: true, testFix: true }));
    expect(h.triggered).toHaveLength(0);
    // The project change its own write emits must not drop it (Deploy after merging is off).
    h.bus.emit('project:change', h.project, 'updated');
    expect(h.scheduled()).toMatchObject({ testFix: true });
    h.running.delete(PROD.id);
    h.bus.emit('deploy:update', finished(PROD.id, T0 - MIN));
    await vi.waitFor(() => expect(h.triggered).toHaveLength(1));
    expect(h.triggered[0].automatic).toMatchObject({ testFix: true });
  });

  it('a later merge rides along without pushing it back by the wait', async () => {
    const h = harness({}, { [FIX]: PROD.id });
    h.service.start();
    h.running.add(PROD.id);
    h.service.onBaseSynced(landed({ branch: FIX }));
    await vi.waitFor(() => expect(h.scheduled()?.waitingForRun).toBe(true));
    h.service.onBaseSynced(landed({ branch: 'ticket-b' }));
    expect(h.scheduled()).toMatchObject({ testFix: true, landings: 2 });
    expect(h.scheduled()!.dueAt).toBeLessThanOrEqual(Date.now());
  });

  it('redeploys directly when the stored scheduled deploy belongs to another environment', async () => {
    const STG_MASTER = { ...STAGING, branch: 'master' };
    const h = harness({ deployConfig: { environments: [PROD, STG_MASTER] } }, { [FIX]: STG_MASTER.id });
    h.service.start();
    h.service.onBaseSynced(landed({ branch: 'ticket-a' }));
    expect(h.scheduled()).toMatchObject({ environmentId: PROD.id });
    h.service.onBaseSynced(landed({ branch: FIX }));
    await vi.waitFor(() => expect(h.triggered).toHaveLength(1));
    expect(h.triggered[0]).toMatchObject({ environmentId: STG_MASTER.id, automatic: { testFix: true } });
    // Production's own scheduled deploy carries the fix as well.
    expect(h.scheduled()).toMatchObject({ environmentId: PROD.id, landings: 2 });
  });

  it('…and when that environment is mid-deploy, redeploys it when the run ends', async () => {
    const STG_MASTER = { ...STAGING, branch: 'master' };
    const h = harness({ deployConfig: { environments: [PROD, STG_MASTER] } }, { [FIX]: STG_MASTER.id });
    h.service.start();
    h.service.onBaseSynced(landed({ branch: 'ticket-a' }));
    h.running.add(STG_MASTER.id);
    h.service.onBaseSynced(landed({ branch: FIX }));
    expect(h.triggered).toHaveLength(0);
    h.running.delete(STG_MASTER.id);
    h.bus.emit('deploy:update', finished(STG_MASTER.id, T0 - MIN));
    await vi.waitFor(() => expect(h.triggered).toHaveLength(1));
    expect(h.triggered[0]).toMatchObject({ environmentId: STG_MASTER.id, automatic: { testFix: true } });
  });

  it('redeploys an environment saved without a Branch — it ships the base the fix merged into', async () => {
    const BLANK = { ...PROD, branch: '' };
    const h = harness({ deployConfig: { environments: [BLANK, STAGING] } }, { [FIX]: BLANK.id });
    h.service.start();
    h.service.onBaseSynced(landed({ branch: FIX }));
    await vi.waitFor(() => expect(h.triggered).toHaveLength(1));
    expect(h.triggered[0]).toMatchObject({ environmentId: BLANK.id, automatic: { testFix: true } });
  });

  it('cannot redeploy an environment that deploys another branch than the fix merged into: bundles as usual', () => {
    const h = harness({}, { [FIX]: STAGING.id });
    h.service.start();
    h.service.onBaseSynced(landed({ branch: FIX }));
    expect(h.triggered).toHaveLength(0);
    expect(h.scheduled()).toMatchObject({ environmentId: PROD.id, dueAt: T0 + HOUR });
    expect(h.scheduled()?.testFix).toBeUndefined();
  });
});
