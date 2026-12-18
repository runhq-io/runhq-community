/**
 * Queued deploys: a deploy queued behind the run in flight to its environment
 * starts — as the person who queued it, with the steps they ticked — the
 * moment that run ends, however it ends. One per environment.
 *
 * Driven through REAL PTYs (the real TerminalSessionManager), so "the run
 * ends" is a real process exit reaching the real finalize paths, not a
 * hand-written double's idea of one.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { DeployRecord, Project, QueuedDeploy, ScheduledDeploy } from '@runhq/server-protocol';
import { DeployService } from './DeployService.js';
import { AutoDeployService } from './AutoDeployService.js';
import { TerminalSessionManager } from './TerminalSessionManager.js';

function makeHarness(opts: { history?: DeployRecord[] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-queue-'));
  const gate = path.join(dir, 'gate');
  const terminalManager = new TerminalSessionManager({ defaultCwd: dir });
  // A deploy that runs until the test opens the gate.
  const command = `echo DEPLOY_STARTED; while [ ! -f ${gate} ]; do sleep 0.05; done; echo DONE`;
  const environments = [
    { id: 'prod', name: 'production', branch: 'main', command, testCommand: 'true', onDeploySuccess: 'none' },
    { id: 'stg', name: 'staging', branch: 'main', command, onDeploySuccess: 'none' },
  ];
  const history: DeployRecord[] = opts.history ?? [];
  const state: Partial<Project> & { queuedDeploys: QueuedDeploy[]; scheduledDeploy: ScheduledDeploy | null } = {
    id: 'p1',
    startingFolder: dir,
    baseBranch: 'main',
    github: { repoOwner: 'o', repoName: 'r' } as Project['github'],
    deployConfig: { environments } as Project['deployConfig'],
    queuedDeploys: [],
    scheduledDeploy: null,
  };
  const projectService = {
    get: (id: string) => (id === 'p1' ? ({ ...state } as Project) : null),
    list: () => [{ ...state } as Project],
    getDeployHistory: () => history,
    addDeployRecord: (_p: string, rec: DeployRecord) => { history.unshift(rec); },
    updateDeployRecord: (_p: string, id: string, patch: Partial<DeployRecord>) => {
      const rec = history.find((r) => r.id === id);
      if (!rec) return null;
      Object.assign(rec, patch);
      return rec;
    },
    setQueuedDeploys: (_p: string, queued: QueuedDeploy[]) => { state.queuedDeploys = queued; },
    setScheduledDeploy: (_p: string, scheduled: ScheduledDeploy | null) => { state.scheduledDeploy = scheduled; },
  };
  const eventBus = new EventEmitter();
  const deps: any = {
    serverId: 's1', projectService, terminalManager, eventBus,
    canonicalTaskApi: { syncDeploy: async () => {} },
  };
  const service = new DeployService(deps);
  return {
    service, history, state, terminalManager, eventBus, projectService, deps,
    openGate: () => fs.writeFileSync(gate, ''),
    cleanup: () => { terminalManager.closeAll(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

async function until(what: string, check: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const PERSON = { userId: 'u2', userName: 'Pat' };

describe('DeployService — queued deploys', () => {
  let h: ReturnType<typeof makeHarness> | null = null;
  afterEach(() => { h?.cleanup(); h = null; });

  it('starts the queued deploy, as the person who queued it with their steps, when the running one ends', async () => {
    h = makeHarness();
    const { service, history, state } = h;
    const first = await service.trigger({ projectId: 'p1', environmentId: 'prod', userId: 'u1', userName: 'Sam' });

    const project = service.queue({ projectId: 'p1', environmentId: 'prod', ...PERSON, skipTests: true, auditIds: [] });

    // Waiting: stored on the project, nothing new started, the environment busy.
    expect(project.queuedDeploys).toEqual([expect.objectContaining({ environmentId: 'prod', queuedBy: PERSON, skipTests: true })]);
    expect(history).toHaveLength(1);
    expect(service.isRunning('p1', 'prod')).toBe(true);

    h.openGate();
    await until('the queued deploy to start', () => history.length === 2);
    expect(history.find((r) => r.id === first.id)!.outcome).toBe('success');
    const next = history[0]!;
    expect(next.environmentId).toBe('prod');
    expect(next.triggeredByUserId).toBe('u2');
    expect(next.triggeredByUserName).toBe('Pat');
    expect(next.queuedAt).toBe(project.queuedDeploys![0]!.queuedAt);
    // Its steps: tests unticked → the gate is skipped.
    expect(next.testOutcome).toBe('skipped');
    // Claimed: it starts once.
    expect(state.queuedDeploys).toEqual([]);
    await until('the queued deploy to finish', () => next.outcome !== 'running');
    expect(next.outcome).toBe('success');
    expect(history).toHaveLength(2);
  }, 30_000);

  it('starts it however the running one ends — a stopped run too', async () => {
    h = makeHarness();
    const { service, history } = h;
    const first = await service.trigger({ projectId: 'p1', environmentId: 'stg' });
    service.queue({ projectId: 'p1', environmentId: 'stg', ...PERSON, skipTests: false, auditIds: [] });

    service.interrupt({ projectId: 'p1', recordId: first.id });
    await until('the queued deploy to start', () => history.length === 2);
    expect(history.find((r) => r.id === first.id)!.outcome).toBe('cancelled');
    expect(history[0]!.triggeredByUserId).toBe('u2');
    h.openGate();
  }, 30_000);

  it('starts at once when nothing is running there any more', async () => {
    h = makeHarness();
    const { service, history, state } = h;
    service.queue({ projectId: 'p1', environmentId: 'stg', ...PERSON, skipTests: false, auditIds: [] });
    expect(history).toHaveLength(1);
    expect(history[0]!.outcome).toBe('running');
    expect(state.queuedDeploys).toEqual([]);
    h.openGate();
  }, 30_000);

  it('keeps one per environment: queueing again replaces the earlier one', async () => {
    h = makeHarness();
    const { service, state } = h;
    await service.trigger({ projectId: 'p1', environmentId: 'prod' });
    service.queue({ projectId: 'p1', environmentId: 'prod', userId: 'u1', userName: 'Sam', skipTests: false, auditIds: [] });
    service.queue({ projectId: 'p1', environmentId: 'prod', ...PERSON, skipTests: true, auditIds: [] });
    expect(state.queuedDeploys).toEqual([expect.objectContaining({ environmentId: 'prod', queuedBy: PERSON, skipTests: true })]);
    h.openGate();
  }, 30_000);

  it('Cancel drops it: the run ending then starts nothing', async () => {
    h = makeHarness();
    const { service, history, state } = h;
    const first = await service.trigger({ projectId: 'p1', environmentId: 'stg' });
    service.queue({ projectId: 'p1', environmentId: 'stg', ...PERSON, skipTests: false, auditIds: [] });
    expect(service.cancelQueued('p1', 'stg')?.queuedDeploys).toEqual([]);
    expect(service.cancelQueued('p1', 'stg')).toBeNull();
    expect(service.isRunning('p1', 'stg')).toBe(true);

    h.openGate();
    await until('the run to end', () => history.find((r) => r.id === first.id)!.outcome !== 'running');
    await new Promise((r) => setTimeout(r, 200));
    expect(history).toHaveLength(1);
    expect(state.queuedDeploys).toEqual([]);
    expect(service.isRunning('p1', 'stg')).toBe(false);
  }, 30_000);

  it('waits for its own environment: another environment\'s run ending does not start it', async () => {
    h = makeHarness();
    const { service, history } = h;
    const prod = await service.trigger({ projectId: 'p1', environmentId: 'prod' });
    const stg = await service.trigger({ projectId: 'p1', environmentId: 'stg' });
    service.queue({ projectId: 'p1', environmentId: 'prod', ...PERSON, skipTests: true, auditIds: [] });

    service.interrupt({ projectId: 'p1', recordId: stg.id });
    await until('staging to end', () => history.find((r) => r.id === stg.id)!.outcome !== 'running');
    await new Promise((r) => setTimeout(r, 200));
    expect(history).toHaveLength(2);
    expect(history.find((r) => r.id === prod.id)!.outcome).toBe('running');
    h.openGate();
  }, 30_000);

  it('refuses steps the environment does not have', () => {
    h = makeHarness();
    expect(() => h!.service.queue({ projectId: 'p1', environmentId: 'prod', ...PERSON, skipTests: false, auditIds: ['nope'] }))
      .toThrow(/Audit nope is not configured/);
    expect(() => h!.service.queue({ projectId: 'p1', environmentId: 'gone', ...PERSON, skipTests: false, auditIds: [] }))
      .toThrow(/not configured/);
  });

  it('after a restart, starts a deploy queued behind a run that died with the old server', async () => {
    const orphan: DeployRecord = {
      id: 'dep_old', projectId: 'p1', environmentId: 'stg', environmentName: 'staging', branch: 'main', command: 'x',
      startedAt: Date.now() - 60_000, finishedAt: null, outcome: 'running', exitCode: null, commitSha: null,
      terminalId: 'terminal-gone', terminalAgentId: 'deploy-p1', logTail: null, updatedTaskIds: [],
    } as DeployRecord;
    h = makeHarness({ history: [orphan] });
    h.state.queuedDeploys = [{ environmentId: 'stg', queuedAt: Date.now() - 30_000, queuedBy: PERSON, skipTests: false, auditIds: [] }];

    h.service.reconcileOrphanedRuns();

    expect(orphan.outcome).toBe('failure');
    expect(orphan.interrupted).toBe(true);
    await until('the queued deploy to start', () => h!.history.length === 2);
    expect(h.history[0]!.triggeredByUserId).toBe('u2');
    expect(h.state.queuedDeploys).toEqual([]);
    h.openGate();
  }, 30_000);

  // A merge landed while production deployed, so Deploy after merging is
  // waiting for that run too. When it ends, ONE deploy follows — the person's
  // queued one, which carries the merge — not two racing for the environment.
  it('a deploy merges scheduled for the same run defers to the queued one', async () => {
    h = makeHarness();
    const { service, history, state, eventBus, projectService } = h;
    state.autoDeploy = { enabled: true, environmentId: 'prod', delayMs: 0 };
    const auto = new AutoDeployService({ serverId: 's1', projectService: projectService as any, deployService: service, eventBus: eventBus as any });
    auto.start();
    try {
      const first = await service.trigger({ projectId: 'p1', environmentId: 'prod', userId: 'u1', userName: 'Sam' });
      // The merge lands mid-run: the scheduled deploy comes due and waits for the run.
      auto.onBaseSynced({ projectId: 'p1', branch: 'feature-y', sync: { outcome: 'fast_forwarded', baseBranch: 'main' } } as any);
      await until('the scheduled deploy to wait for the run', () => state.scheduledDeploy?.waitingForRun === true);

      service.queue({ projectId: 'p1', environmentId: 'prod', ...PERSON, skipTests: true, auditIds: [] });
      h.openGate();
      await until('the run to end', () => history.find((r) => r.id === first.id)!.outcome !== 'running');
      await until('the next deploy to start', () => history.length >= 2);
      await new Promise((r) => setTimeout(r, 300));

      expect(history).toHaveLength(2);
      expect(history[0]!.triggeredByUserId).toBe('u2');
      expect(history[0]!.automatic).toBeUndefined();
      // The person's run carries the merge: the scheduled deploy is dropped.
      expect(state.scheduledDeploy).toBeNull();
    } finally {
      auto.stop();
    }
  }, 30_000);
});
