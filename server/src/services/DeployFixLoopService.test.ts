import { describe, expect, it, vi } from 'vitest';
import type { BaseBranchSyncedPayload, DeployRecord, Project } from '@runhq/server-protocol';
import { DEPLOY_FIX_LOOP_MAX_FAILURES, DEPLOY_FIX_LOOP_MAX_RUN_AGAIN, DEPLOY_RUN_AGAIN_EXIT_CODE } from '@runhq/server-protocol';
import { DeployFixLoopService, type DeployFixLoopDeps } from './DeployFixLoopService.js';

const ACTOR = { userId: 'u1', userName: 'Ana' };

function rig(over: Partial<DeployFixLoopDeps> = {}) {
  let clock = 1000;
  let project = { id: 'p', deployFixLoops: [] } as unknown as Project;
  const deps = {
    projectService: {
      get: (id: string) => (id === 'p' ? project : null),
      setDeployFixLoops: (_: string, loops) => { project = { ...project, deployFixLoops: loops }; },
    },
    eventBus: { on: vi.fn(), emit: vi.fn() },
    mayAct: () => true,
    todoIdOfBranch: (_: string, branch: string) => (branch === 'ticket-t' ? 't' : null),
    sendToJob: vi.fn(async () => null as string | null),
    noteToJob: vi.fn(),
    linkTicket: vi.fn(async () => undefined),
    nothingToLand: vi.fn(async () => false),
    isRunning: () => false,
    jobOfTask: () => null,
    redeploy: vi.fn(async () => undefined),
    now: () => clock,
    listProjects: () => [project],
    latestRun: () => null,
    ...over,
  } as DeployFixLoopDeps;
  const service = new DeployFixLoopService(deps);
  return {
    deps,
    service,
    loop: () => project.deployFixLoops?.[0],
    tick: (at: number) => { clock = at; },
    arm: () => service.arm({ projectId: 'p', environmentId: 'env', todoId: 't', actor: ACTOR }),
    land: (branch = 'ticket-t') => service.onBaseSynced({ projectId: 'p', branch, sync: { outcome: 'fast_forwarded', baseBranch: 'master' } } as unknown as BaseBranchSyncedPayload),
  };
}

function run(over: Partial<DeployRecord> = {}): DeployRecord {
  return {
    id: 'r1', environmentId: 'env', environmentName: 'prod', branch: 'master', command: 'deploy.sh', startedAt: 3000, finishedAt: 4000,
    outcome: 'failure', exitCode: 1, phase: 'deploying', logTail: 'next error', ...over,
  } as DeployRecord;
}

describe('DeployFixLoopService', () => {
  it('sends a failed deploy carrying the fix back to the job, and waits for the next landing', async () => {
    const r = rig();
    r.arm();
    r.tick(2000);
    r.land();
    expect(r.loop()).toMatchObject({ landedAt: 2000, branch: 'ticket-t' });

    r.tick(5000);
    await r.service.onDeployUpdate('p', run());

    expect(r.deps.sendToJob).toHaveBeenCalledOnce();
    expect(vi.mocked(r.deps.sendToJob).mock.calls[0]![0].instruction).toContain('next error');
    expect(r.deps.linkTicket).toHaveBeenCalledWith({ projectId: 'p', recordId: 'r1', kind: 'deploy', todoId: 't' });
    expect(r.loop()).toMatchObject({ failures: 1, lastRecordId: 'r1', landedAt: null, lastFailureAt: 4000 });
  });

  it('reports the same run once', async () => {
    const r = rig();
    r.arm();
    r.tick(2000);
    r.land();
    await r.service.onDeployUpdate('p', run());
    await r.service.onDeployUpdate('p', run());
    expect(r.deps.sendToJob).toHaveBeenCalledOnce();
  });

  it('ends on success and tells the job without waking it', async () => {
    const r = rig();
    r.arm();
    r.tick(2000);
    r.land();
    await r.service.onDeployUpdate('p', run({ outcome: 'success', exitCode: 0 }));
    expect(r.loop()).toBeUndefined();
    expect(r.deps.noteToJob).toHaveBeenCalledOnce();
    expect(r.deps.sendToJob).not.toHaveBeenCalled();
  });

  it('gives up at the cap and keeps the note', async () => {
    const r = rig();
    r.arm();
    for (let i = 1; i <= DEPLOY_FIX_LOOP_MAX_FAILURES; i++) {
      r.tick(i * 10_000);
      r.land();
      await r.service.onDeployUpdate('p', run({ id: `r${i}`, startedAt: i * 10_000 + 1, finishedAt: i * 10_000 + 2 }));
    }
    expect(r.deps.sendToJob).toHaveBeenCalledTimes(DEPLOY_FIX_LOOP_MAX_FAILURES - 1);
    expect(r.loop()).toMatchObject({ failures: DEPLOY_FIX_LOOP_MAX_FAILURES, stopReason: `${DEPLOY_FIX_LOOP_MAX_FAILURES} deploys failed` });
    expect(r.loop()?.stoppedAt).toBeTruthy();
  });

  it('stops with the reason when the job cannot be reached', async () => {
    const r = rig({ sendToJob: vi.fn(async () => 'the job was ended') });
    r.arm();
    r.tick(2000);
    r.land();
    await r.service.onDeployUpdate('p', run());
    expect(r.loop()).toMatchObject({ stopReason: 'the job was ended' });
    expect(r.deps.linkTicket).not.toHaveBeenCalled();
  });

  it('stops when the member who armed it may no longer deploy', async () => {
    const r = rig({ mayAct: () => false });
    r.arm();
    r.tick(2000);
    r.land();
    await r.service.onDeployUpdate('p', run());
    expect(r.deps.sendToJob).not.toHaveBeenCalled();
    expect(r.loop()?.stopReason).toContain('Ana can no longer manage');
  });

  it('deploys again itself when a restart cut the run off', async () => {
    const r = rig();
    r.arm();
    r.tick(2000);
    r.land();
    await r.service.onDeployUpdate('p', run({ interrupted: true }));
    expect(r.deps.redeploy).toHaveBeenCalledWith({ projectId: 'p', environmentId: 'env', branch: 'ticket-t', at: 2000 });
    expect(r.deps.sendToJob).not.toHaveBeenCalled();
  });

  it('deploys again itself when the deploy command asked to (exit 75), without waking the job, and hands over when it keeps asking', async () => {
    const r = rig();
    r.arm();
    r.tick(2000);
    r.land();
    const asked = (id: string) => run({ id, exitCode: DEPLOY_RUN_AGAIN_EXIT_CODE, logTail: 'ERROR: origin/master moved after the test preflight.' });

    await r.service.onDeployUpdate('p', asked('r1'));
    expect(r.deps.redeploy).toHaveBeenCalledWith({ projectId: 'p', environmentId: 'env', branch: 'ticket-t', at: 2000 });
    expect(r.deps.sendToJob).not.toHaveBeenCalled();
    expect(r.deps.noteToJob).toHaveBeenCalledOnce();
    expect(vi.mocked(r.deps.noteToJob).mock.calls[0]![0].note).toContain('asked to be run again');
    expect(r.loop()).toMatchObject({ failures: 0, runAgain: 1, lastRecordId: 'r1', landedAt: 2000 });

    // The same run reported again is not a second request.
    await r.service.onDeployUpdate('p', asked('r1'));
    expect(r.deps.redeploy).toHaveBeenCalledOnce();

    await r.service.onDeployUpdate('p', asked('r2'));
    await r.service.onDeployUpdate('p', asked('r3'));
    expect(r.deps.redeploy).toHaveBeenCalledTimes(DEPLOY_FIX_LOOP_MAX_RUN_AGAIN);
    expect(r.loop()).toMatchObject({ failures: 0, runAgain: DEPLOY_FIX_LOOP_MAX_RUN_AGAIN });

    // The fourth in a row is the job's to look at, as a failure.
    await r.service.onDeployUpdate('p', asked('r4'));
    expect(r.deps.redeploy).toHaveBeenCalledTimes(DEPLOY_FIX_LOOP_MAX_RUN_AGAIN);
    expect(r.deps.sendToJob).toHaveBeenCalledOnce();
    expect(vi.mocked(r.deps.sendToJob).mock.calls[0]![0].instruction).toContain('moved after the test preflight');
    expect(r.loop()).toMatchObject({ failures: 1, runAgain: 0, lastRecordId: 'r4', landedAt: null });
  });

  it('counts "in a row" from the last verdict: a run a restart cut off starts the count over', async () => {
    const r = rig();
    r.arm();
    r.tick(2000);
    r.land();
    const asked = (id: string) => run({ id, exitCode: DEPLOY_RUN_AGAIN_EXIT_CODE });
    await r.service.onDeployUpdate('p', asked('r1'));
    await r.service.onDeployUpdate('p', asked('r2'));
    expect(r.loop()).toMatchObject({ failures: 0, runAgain: 2 });
    // Cut off by a restart (exit 75 or not: a cut-off run's exit is no request).
    await r.service.onDeployUpdate('p', run({ id: 'r3', interrupted: true, exitCode: DEPLOY_RUN_AGAIN_EXIT_CODE }));
    expect(r.loop()).toMatchObject({ failures: 1, runAgain: 0, lastRecordId: 'r3' });
    expect(r.deps.sendToJob).not.toHaveBeenCalled();
    await r.service.onDeployUpdate('p', asked('r4'));
    expect(r.loop()).toMatchObject({ failures: 1, runAgain: 1 });
    expect(r.deps.redeploy).toHaveBeenCalledTimes(4);
  });

  it('ignores a landing of other work', () => {
    const r = rig();
    r.arm();
    r.land('ticket-other');
    expect(r.loop()?.landedAt).toBeNull();
  });

  describe('a round with nothing to merge', () => {
    const job = { id: 'j', projectId: 'p', todoId: 't', gitBranch: 'ticket-t', readyHeadSha: 'head-1' };

    it('deploys again, once per declared commit', async () => {
      const r = rig({ nothingToLand: vi.fn(async () => true) });
      r.arm();
      r.tick(2000);
      await r.service.onJobChange(job);
      await r.service.onJobChange(job);
      expect(r.deps.redeploy).toHaveBeenCalledOnce();
      expect(r.loop()).toMatchObject({ landedAt: 2000, lastEmptyRoundHead: 'head-1', branch: 'ticket-t' });
    });

    it('leaves a round with work in it to the merge', async () => {
      const r = rig();
      r.arm();
      await r.service.onJobChange(job);
      expect(r.deps.redeploy).not.toHaveBeenCalled();
    });

    it('does not start one while the environment is deploying', async () => {
      const r = rig({ nothingToLand: vi.fn(async () => true), isRunning: () => true });
      r.arm();
      await r.service.onJobChange(job);
      expect(r.deps.redeploy).not.toHaveBeenCalled();
    });

    it('stops with the reason when the deploy cannot start', async () => {
      const r = rig({ nothingToLand: vi.fn(async () => true), redeploy: vi.fn(async () => { throw new Error('no command'); }) });
      r.arm();
      await r.service.onJobChange(job);
      expect(r.loop()?.stopReason).toContain('no command');
    });
  });

  it('reads on start the run a restart cut off while nothing was listening', async () => {
    const latestRun = vi.fn(() => run({ interrupted: true }));
    const r = rig({ latestRun });
    r.arm();
    r.tick(2000);
    r.land();
    r.service.start();
    await vi.waitFor(() => expect(r.deps.redeploy).toHaveBeenCalledOnce());
    expect(latestRun).toHaveBeenCalledWith('p', 'env');
  });

  describe('paused', () => {
    const job = { id: 'j', projectId: 'p', todoId: 't', gitBranch: 'ticket-t', readyHeadSha: 'head-1' };

    it('judges no run while paused, and keeps the job, its failures and the landing', async () => {
      const r = rig();
      r.arm();
      r.tick(2000);
      r.land();
      expect(r.service.pause({ projectId: 'p', environmentId: 'env', by: 'Ana' })).not.toBeNull();
      expect(r.deps.noteToJob).toHaveBeenCalledOnce();
      await r.service.onDeployUpdate('p', run());
      expect(r.deps.sendToJob).not.toHaveBeenCalled();
      expect(r.loop()).toMatchObject({ todoId: 't', failures: 0, landedAt: 2000, pausedAt: 2000, pausedBy: 'Ana' });
    });

    it('does not deploy a round with nothing to merge while paused', async () => {
      const r = rig({ nothingToLand: vi.fn(async () => true) });
      r.arm();
      r.service.pause({ projectId: 'p', environmentId: 'env', by: 'Ana' });
      await r.service.onJobChange(job);
      expect(r.deps.redeploy).not.toHaveBeenCalled();
    });

    it('resumes where it was and picks up the round the job finished meanwhile', async () => {
      const r = rig({ nothingToLand: vi.fn(async () => true), jobOfTask: () => job });
      r.arm();
      r.service.pause({ projectId: 'p', environmentId: 'env', by: 'Ana' });
      await r.service.onJobChange(job);
      r.tick(3000);
      expect(r.service.resume({ projectId: 'p', environmentId: 'env', by: 'Ben' })).not.toBeNull();
      await vi.waitFor(() => expect(r.deps.redeploy).toHaveBeenCalledOnce());
      expect(r.loop()).toMatchObject({ pausedAt: null, pausedBy: null, lastEmptyRoundHead: 'head-1' });
    });

    it('a failure handed back mid-pause does not undo the pause', async () => {
      let release: (v: string | null) => void = () => {};
      const r = rig({ sendToJob: vi.fn(() => new Promise<string | null>((res) => { release = res; })) });
      r.arm();
      r.tick(2000);
      r.land();
      const handling = r.service.onDeployUpdate('p', run());
      await vi.waitFor(() => expect(r.deps.sendToJob).toHaveBeenCalledOnce());
      r.service.pause({ projectId: 'p', environmentId: 'env', by: 'Ana' });
      release(null);
      await handling;
      expect(r.loop()).toMatchObject({ failures: 1, pausedBy: 'Ana' });
      expect(r.loop()?.pausedAt).toBeTruthy();
    });

    it('refuses to pause what is not running and to resume what is not paused', () => {
      const r = rig();
      expect(r.service.pause({ projectId: 'p', environmentId: 'env', by: 'Ana' })).toBeNull();
      r.arm();
      expect(r.service.resume({ projectId: 'p', environmentId: 'env', by: 'Ana' })).toBeNull();
    });
  });

  it('a new job on the environment takes over, and removing clears it', () => {
    const r = rig();
    r.arm();
    r.service.arm({ projectId: 'p', environmentId: 'env', todoId: 't2', actor: ACTOR });
    expect(r.loop()?.todoId).toBe('t2');
    r.service.remove('p', 'env');
    expect(r.loop()).toBeUndefined();
  });
});
