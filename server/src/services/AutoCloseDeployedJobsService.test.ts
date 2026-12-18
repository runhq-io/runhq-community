/**
 * AutoCloseDeployedJobsService unit tests. Uses stubs for every dependency — the
 * service is pure orchestration logic and depends only on service interfaces,
 * not on a database. These tests verify the orchestration contract:
 *
 *  - Candidate selection is scoped per PROJECT (the policy is project-wide).
 *  - Disabled / absent rules are skipped.
 *  - Threshold floor (1h) is enforced.
 *  - The BE status is the authoritative gate: only tasks CURRENTLY deployed are
 *    acted on; a stale anchor on a reopened task never fires.
 *  - Acting = reclaimSession (terminate the live session) THEN archive.
 *  - A 404 (getTask → null) skips the candidate.
 *  - Per-candidate errors don't stop the loop.
 *  - start() runs tick() immediately.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AutoCloseDeployedJobsConfig, Project } from '@runhq/server-protocol';
import { AUTO_CLOSE_MIN_THRESHOLD_MS, makeDeployedStatus } from '@runhq/server-protocol';
import { AutoCloseDeployedJobsService } from './AutoCloseDeployedJobsService.js';

const NOW = 10_000_000;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function makeRule(overrides: Partial<AutoCloseDeployedJobsConfig> = {}): AutoCloseDeployedJobsConfig {
  return {
    enabled: overrides.enabled ?? true,
    deployedThresholdMs: overrides.deployedThresholdMs ?? 7 * DAY,
    ...(overrides.environmentIds !== undefined ? { environmentIds: overrides.environmentIds } : {}),
  };
}

function makeProject(overrides: { id?: string; autoCloseDeployedJobs?: AutoCloseDeployedJobsConfig | null } = {}): Project {
  return {
    id: overrides.id ?? 'p1',
    autoCloseDeployedJobs: overrides.autoCloseDeployedJobs === undefined ? makeRule() : overrides.autoCloseDeployedJobs,
  } as unknown as Project;
}

interface Stubs {
  jobService: {
    findDeployedCloseCandidates: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
    archive: ReturnType<typeof vi.fn>;
  };
  jobLifecycleService: { reclaimSession: ReturnType<typeof vi.fn> };
  canonicalTaskApi: { getTask: ReturnType<typeof vi.fn> };
  projectService: { list: ReturnType<typeof vi.fn> };
}

function makeStubs(): Stubs {
  return {
    jobService: {
      findDeployedCloseCandidates: vi.fn(() => []),
      // Default: the candidate still exists and is unpinned at teardown time.
      get: vi.fn((jobId: string) => ({ id: jobId, pinnedAt: null })),
      archive: vi.fn(() => true),
    },
    jobLifecycleService: { reclaimSession: vi.fn(async () => ({ totalFailures: 0 })) },
    canonicalTaskApi: { getTask: vi.fn() },
    projectService: { list: vi.fn(() => [makeProject()]) },
  };
}

function withRule(stubs: Stubs, ruleOverrides: Partial<AutoCloseDeployedJobsConfig> = {}) {
  stubs.projectService.list.mockReturnValue([makeProject({ autoCloseDeployedJobs: makeRule(ruleOverrides) })]);
}

function candidate(over: Partial<{ jobId: string; canonicalTaskId: string; deployedAt: number | null; closedAt: number | null }> = {}) {
  return {
    jobId: over.jobId ?? 'job_1',
    canonicalTaskId: over.canonicalTaskId ?? 'ct_1',
    deployedAt: over.deployedAt === undefined ? NOW - 8 * DAY : over.deployedAt,
    closedAt: over.closedAt === undefined ? NOW - 9 * DAY : over.closedAt,
  };
}

function makeService(stubs: Stubs, coderMidTurn?: (jobId: string) => string | null) {
  return new AutoCloseDeployedJobsService({
    jobService: stubs.jobService as any,
    jobLifecycleService: stubs.jobLifecycleService as any,
    canonicalTaskApi: stubs.canonicalTaskApi as any,
    eventBus: { emit: () => true },
    projectService: stubs.projectService as any,
    serverId: 'ws_test',
    now: () => NOW,
    ...(coderMidTurn ? { coderMidTurn } : {}),
  });
}

describe('AutoCloseDeployedJobsService', () => {
  let stubs: Stubs;

  beforeEach(() => {
    stubs = makeStubs();
  });

  it('skips projects whose rule is disabled', async () => {
    withRule(stubs, { enabled: false });

    const result = await makeService(stubs).runOnce();

    expect(result).toEqual({ closed: 0 });
    expect(stubs.jobService.findDeployedCloseCandidates).not.toHaveBeenCalled();
    expect(stubs.canonicalTaskApi.getTask).not.toHaveBeenCalled();
  });

  it('skips projects with no rule', async () => {
    stubs.projectService.list.mockReturnValue([makeProject({ autoCloseDeployedJobs: null })]);

    const result = await makeService(stubs).runOnce();

    expect(result).toEqual({ closed: 0 });
    expect(stubs.jobService.findDeployedCloseCandidates).not.toHaveBeenCalled();
  });

  it('scopes candidate selection to the project id', async () => {
    stubs.projectService.list.mockReturnValue([makeProject({ id: 'proj_X' })]);

    await makeService(stubs).runOnce();

    expect(stubs.jobService.findDeployedCloseCandidates).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'proj_X' }),
    );
  });

  it('clamps the deployed threshold to the 1h floor', async () => {
    withRule(stubs, { deployedThresholdMs: 5 * 60 * 1000 });

    await makeService(stubs).runOnce();

    expect(stubs.jobService.findDeployedCloseCandidates).toHaveBeenCalledWith(
      expect.objectContaining({ deployedBefore: NOW - AUTO_CLOSE_MIN_THRESHOLD_MS }),
    );
  });

  it('closes the session then archives when the task is currently deployed', async () => {
    stubs.jobService.findDeployedCloseCandidates.mockReturnValue([candidate({ jobId: 'job_1' })]);
    stubs.canonicalTaskApi.getTask.mockResolvedValue({ status: makeDeployedStatus('prod') });

    const result = await makeService(stubs).runOnce();

    expect(result).toEqual({ closed: 1 });
    expect(stubs.jobLifecycleService.reclaimSession).toHaveBeenCalledWith('job_1');
    // The archive says which rule fired, on what, and at what threshold — and
    // names the deployment it judged (the candidate's anchor) as its cause, so
    // the write itself refuses a job un-archived since that deployment.
    expect(stubs.jobService.archive).toHaveBeenCalledWith('job_1', expect.objectContaining({
      kind: 'deployed_threshold',
      canonicalTaskId: 'ct_1',
      taskStatus: 'deployed:prod',
    }), NOW, NOW - 8 * DAY);
  });

  it('names the closed_at fallback as the cause when the task has no deployed_at anchor', async () => {
    stubs.jobService.findDeployedCloseCandidates.mockReturnValue([candidate({ jobId: 'job_1', deployedAt: null })]);
    stubs.canonicalTaskApi.getTask.mockResolvedValue({ status: makeDeployedStatus('prod') });

    await makeService(stubs).runOnce();

    expect(stubs.jobService.archive).toHaveBeenCalledWith('job_1', expect.anything(), NOW, NOW - 9 * DAY);
  });

  it('acts on the legacy bare `deployed` status too', async () => {
    stubs.jobService.findDeployedCloseCandidates.mockReturnValue([candidate()]);
    stubs.canonicalTaskApi.getTask.mockResolvedValue({ status: 'deployed' });

    const result = await makeService(stubs).runOnce();

    expect(result).toEqual({ closed: 1 });
    expect(stubs.jobLifecycleService.reclaimSession).toHaveBeenCalled();
  });

  it('closes only tasks deployed to a scoped environment when environmentIds is set', async () => {
    withRule(stubs, { environmentIds: ['prod'] });
    stubs.jobService.findDeployedCloseCandidates.mockReturnValue([candidate({ jobId: 'job_prod' })]);
    stubs.canonicalTaskApi.getTask.mockResolvedValue({ status: makeDeployedStatus('prod') });

    const result = await makeService(stubs).runOnce();

    expect(result).toEqual({ closed: 1 });
    expect(stubs.jobLifecycleService.reclaimSession).toHaveBeenCalledWith('job_prod');
  });

  it('does NOT close a task deployed to an environment outside the scope', async () => {
    withRule(stubs, { environmentIds: ['prod'] });
    stubs.jobService.findDeployedCloseCandidates.mockReturnValue([candidate({ jobId: 'job_staging' })]);
    stubs.canonicalTaskApi.getTask.mockResolvedValue({ status: makeDeployedStatus('staging') });

    const result = await makeService(stubs).runOnce();

    expect(result).toEqual({ closed: 0 });
    expect(stubs.jobLifecycleService.reclaimSession).not.toHaveBeenCalled();
    expect(stubs.jobService.archive).not.toHaveBeenCalled();
  });

  it('excludes the legacy bare `deployed` status from a scoped rule', async () => {
    withRule(stubs, { environmentIds: ['prod'] });
    stubs.jobService.findDeployedCloseCandidates.mockReturnValue([candidate()]);
    stubs.canonicalTaskApi.getTask.mockResolvedValue({ status: 'deployed' });

    const result = await makeService(stubs).runOnce();

    expect(result).toEqual({ closed: 0 });
    expect(stubs.jobLifecycleService.reclaimSession).not.toHaveBeenCalled();
  });

  it('applies to every environment when environmentIds is empty/absent', async () => {
    // Default rule has no environmentIds → all deployed envs qualify.
    stubs.jobService.findDeployedCloseCandidates.mockReturnValue([candidate({ jobId: 'job_any' })]);
    stubs.canonicalTaskApi.getTask.mockResolvedValue({ status: makeDeployedStatus('anything') });

    const result = await makeService(stubs).runOnce();

    expect(result).toEqual({ closed: 1 });
    expect(stubs.jobLifecycleService.reclaimSession).toHaveBeenCalledWith('job_any');
  });

  it('does NOT act when the task is no longer deployed (reopened / stale anchor)', async () => {
    stubs.jobService.findDeployedCloseCandidates.mockReturnValue([candidate()]);
    stubs.canonicalTaskApi.getTask.mockResolvedValue({ status: 'in_progress' });

    const result = await makeService(stubs).runOnce();

    expect(result).toEqual({ closed: 0 });
    expect(stubs.jobLifecycleService.reclaimSession).not.toHaveBeenCalled();
    expect(stubs.jobService.archive).not.toHaveBeenCalled();
  });

  it('does NOT act on a candidate that was pinned after selection (pin wins the race)', async () => {
    // Selection excludes pinned rows in SQL, but a batch is processed one BE
    // round-trip at a time; a pin placed mid-batch must still keep the session.
    stubs.jobService.findDeployedCloseCandidates.mockReturnValue([candidate({ jobId: 'job_1' })]);
    stubs.canonicalTaskApi.getTask.mockResolvedValue({ status: makeDeployedStatus('prod') });
    stubs.jobService.get.mockReturnValue({ id: 'job_1', pinnedAt: NOW - 1 });

    const result = await makeService(stubs).runOnce();

    expect(result).toEqual({ closed: 0 });
    expect(stubs.jobLifecycleService.reclaimSession).not.toHaveBeenCalled();
    expect(stubs.jobService.archive).not.toHaveBeenCalled();
  });

  it('does NOT act on a candidate a person un-archived after selection (the keep wins the race)', async () => {
    stubs.jobService.findDeployedCloseCandidates.mockReturnValue([candidate({ jobId: 'job_1' })]);
    stubs.canonicalTaskApi.getTask.mockResolvedValue({ status: makeDeployedStatus('prod') });
    stubs.jobService.get.mockReturnValue({ id: 'job_1', pinnedAt: null, keptAt: NOW - 1 });

    const result = await makeService(stubs).runOnce();

    expect(result).toEqual({ closed: 0 });
    expect(stubs.jobLifecycleService.reclaimSession).not.toHaveBeenCalled();
    expect(stubs.jobService.archive).not.toHaveBeenCalled();
  });

  it('does NOT tear down or archive a job whose coder is mid-turn, whatever its status says', async () => {
    // `ready-for-review` marks a job `completed` from inside a turn, so the
    // status cache can read "at rest" while the coder is still working. The
    // coder's own account decides — and it must be asked BEFORE the session
    // teardown, which would kill the turn outright.
    stubs.jobService.findDeployedCloseCandidates.mockReturnValue([candidate({ jobId: 'job_1' })]);
    stubs.canonicalTaskApi.getTask.mockResolvedValue({ status: makeDeployedStatus('prod') });
    const coderMidTurn = vi.fn(() => 'the Claude Code in its terminal is mid-turn');

    const result = await makeService(stubs, coderMidTurn).runOnce();

    expect(coderMidTurn).toHaveBeenCalledWith('job_1');
    expect(result).toEqual({ closed: 0 });
    expect(stubs.jobLifecycleService.reclaimSession).not.toHaveBeenCalled();
    expect(stubs.jobService.archive).not.toHaveBeenCalled();
  });

  it('does NOT act on a candidate un-archived after selection, at or after the deployment it judges', async () => {
    // Selection excludes these rows in SQL too, but an Unarchive clicked while
    // the batch is mid-flight must not lose its session to a stale select.
    const deployedAt = NOW - 8 * DAY;
    stubs.jobService.findDeployedCloseCandidates.mockReturnValue([candidate({ jobId: 'job_1', deployedAt })]);
    stubs.canonicalTaskApi.getTask.mockResolvedValue({ status: makeDeployedStatus('prod') });
    stubs.jobService.get.mockReturnValue({ id: 'job_1', pinnedAt: null, unarchivedAt: deployedAt });

    const result = await makeService(stubs).runOnce();

    expect(result).toEqual({ closed: 0 });
    expect(stubs.jobLifecycleService.reclaimSession).not.toHaveBeenCalled();
    expect(stubs.jobService.archive).not.toHaveBeenCalled();
  });

  it('still acts on a job whose un-archive predates the deployment it judges (a newer deploy is a new verdict)', async () => {
    const deployedAt = NOW - 8 * DAY;
    stubs.jobService.findDeployedCloseCandidates.mockReturnValue([candidate({ jobId: 'job_1', deployedAt })]);
    stubs.canonicalTaskApi.getTask.mockResolvedValue({ status: makeDeployedStatus('prod') });
    stubs.jobService.get.mockReturnValue({ id: 'job_1', pinnedAt: null, unarchivedAt: deployedAt - 1 });

    const result = await makeService(stubs).runOnce();

    expect(result).toEqual({ closed: 1 });
    expect(stubs.jobService.archive).toHaveBeenCalledTimes(1);
  });

  it('skips a candidate whose task 404s (getTask → null)', async () => {
    stubs.jobService.findDeployedCloseCandidates.mockReturnValue([candidate()]);
    stubs.canonicalTaskApi.getTask.mockResolvedValue(null);

    const result = await makeService(stubs).runOnce();

    expect(result).toEqual({ closed: 0 });
    expect(stubs.jobLifecycleService.reclaimSession).not.toHaveBeenCalled();
  });

  it('aborts a candidate when getTask throws, without acting', async () => {
    stubs.jobService.findDeployedCloseCandidates.mockReturnValue([candidate()]);
    stubs.canonicalTaskApi.getTask.mockRejectedValue(new Error('500 Internal Server Error'));

    const result = await makeService(stubs).runOnce();

    expect(result).toEqual({ closed: 0 });
    expect(stubs.jobLifecycleService.reclaimSession).not.toHaveBeenCalled();
    expect(stubs.jobService.archive).not.toHaveBeenCalled();
  });

  it('continues to the next candidate after one fails', async () => {
    stubs.jobService.findDeployedCloseCandidates.mockReturnValue([
      candidate({ jobId: 'job_bad', canonicalTaskId: 'ct_bad' }),
      candidate({ jobId: 'job_good', canonicalTaskId: 'ct_good' }),
    ]);
    stubs.canonicalTaskApi.getTask
      .mockRejectedValueOnce(new Error('500'))
      .mockResolvedValueOnce({ status: makeDeployedStatus('prod') });

    const result = await makeService(stubs).runOnce();

    expect(result).toEqual({ closed: 1 });
    expect(stubs.jobService.archive).toHaveBeenCalledTimes(1);
    expect(stubs.jobService.archive).toHaveBeenCalledWith('job_good', expect.objectContaining({ kind: 'deployed_threshold' }), NOW, NOW - 8 * DAY);
  });

  it('still counts a close even if archive() reports no row changed (already archived)', async () => {
    stubs.jobService.findDeployedCloseCandidates.mockReturnValue([candidate()]);
    stubs.canonicalTaskApi.getTask.mockResolvedValue({ status: makeDeployedStatus('prod') });
    stubs.jobService.archive.mockReturnValue(false);

    const result = await makeService(stubs).runOnce();

    // The session was still reclaimed; archive being a no-op doesn't undo that.
    expect(result).toEqual({ closed: 1 });
    expect(stubs.jobLifecycleService.reclaimSession).toHaveBeenCalled();
  });

  it('start() runs a tick immediately, before the interval would fire', async () => {
    stubs.projectService.list.mockReturnValue([]);
    const svc = new AutoCloseDeployedJobsService({
      jobService: stubs.jobService as any,
      jobLifecycleService: stubs.jobLifecycleService as any,
      canonicalTaskApi: stubs.canonicalTaskApi as any,
    eventBus: { emit: () => true },
      projectService: stubs.projectService as any,
      serverId: 'ws_test',
      now: () => NOW,
      tickMs: 60 * 60 * 1000,
    });

    svc.start();
    await new Promise(resolve => setImmediate(resolve));
    svc.stop();

    expect(stubs.projectService.list).toHaveBeenCalled();
  });

  it('skips reentrant ticks while a previous tick is awaiting BE', async () => {
    stubs.jobService.findDeployedCloseCandidates.mockReturnValue([candidate()]);
    let resolveGetTask: (value: unknown) => void = () => {};
    stubs.canonicalTaskApi.getTask.mockImplementation(
      () => new Promise(resolve => { resolveGetTask = resolve as (value: unknown) => void; }),
    );

    const svc = makeService(stubs);
    const firstTick = svc.tick();
    await Promise.resolve();
    const second = await svc.tick();
    expect(second).toEqual({ closed: 0 });
    expect(stubs.canonicalTaskApi.getTask).toHaveBeenCalledTimes(1);

    resolveGetTask({ status: makeDeployedStatus('prod') });
    await firstTick;
  });
});
