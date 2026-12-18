/**
 * The deployed-jobs reaper against a REAL JobService: what happens to a job a
 * user has un-archived.
 *
 * Regression: an un-archived job showed as archived again when opened in a
 * new tab. The reaper archived the job on the boot tick, the user
 * un-archived it, and the tick 20 minutes later archived it again —
 * `archive()` only writes to a row whose `archived_at` is null, so the second
 * stamp proves the un-archive had landed. Nothing recorded that a person had
 * brought the job back, and the rule's condition (task deployed for longer
 * than the threshold) was still true, so every tick undid the user's click.
 *
 * The contract these tests pin: an un-archive is a verdict on the deployment
 * the rule was judging. The rule may not re-fire for that same deployment; it
 * fires again only once the task has a NEWER deploy anchor than the moment the
 * job came back.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Project } from '@runhq/server-protocol';
import { makeDeployedStatus } from '@runhq/server-protocol';
import { eq } from 'drizzle-orm';
import { initDb, closeDb, getDb } from '../db/index.js';
import { canonicalTaskExecutionStates, jobs } from '../db/schema.js';
import { JobService } from './JobService.js';
import { AutoCloseDeployedJobsService } from './AutoCloseDeployedJobsService.js';

const SERVER_ID = 'ws_reaper_unarchive';
const PROJECT_ID = 'proj_reaper_unarchive';
const TODO_ID = 'todo_shipped';
const CANONICAL_TASK_ID = 'ct_shipped';
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** The clock the reaper reads; each test advances it by hand. */
let now = 0;

function linkTodo(deployedAt: number | null): void {
  getDb().insert(canonicalTaskExecutionStates).values({
    todoId: TODO_ID,
    canonicalTaskId: CANONICAL_TASK_ID,
    serverId: SERVER_ID,
    projectId: PROJECT_ID,
    channelId: 'ch_shipped',
    assignedAgentId: null,
    jobId: null,
    deployedAt,
    sortOrder: 0,
    isPinned: 0,
    createdAt: now,
    updatedAt: now,
  }).run();
}

function setDeployedAt(deployedAt: number | null): void {
  getDb().update(canonicalTaskExecutionStates)
    .set({ deployedAt })
    .where(eq(canonicalTaskExecutionStates.todoId, TODO_ID))
    .run();
}

/** Production stamps `closed_at` from the wall clock; these tests run on a fake one. */
function setClosedAt(jobId: string, closedAt: number): void {
  getDb().update(jobs).set({ closedAt }).where(eq(jobs.id, jobId)).run();
}

function makeReaper(jobService: JobService) {
  const project = {
    id: PROJECT_ID,
    autoCloseDeployedJobs: { enabled: true, deployedThresholdMs: DAY },
    deployConfig: { environments: [{ id: 'denv_prod', name: 'production' }] },
  } as unknown as Project;
  const reclaimSession = vi.fn(async () => ({ totalFailures: 0 }));
  const reaper = new AutoCloseDeployedJobsService({
    jobService,
    jobLifecycleService: { reclaimSession } as any,
    projectService: { list: () => [project] } as any,
    canonicalTaskApi: { getTask: async () => ({ status: makeDeployedStatus('denv_prod') }) } as any,
    eventBus: { emit: () => true },
    serverId: SERVER_ID,
    now: () => now,
  });
  return { reaper, reclaimSession };
}

describe('AutoCloseDeployedJobsService × a job the user un-archived', () => {
  let jobService: JobService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    jobService = new JobService(getDb());
    // Day 0: the task ships. Day 2: the job has long rested and the reaper runs.
    now = 2 * DAY;
    linkTodo(0);
  });

  afterEach(() => {
    closeDb();
  });

  /** A job of the shipped task, at rest since an hour ago. */
  function shippedRestedJob() {
    const job = jobService.create({ agentId: 'ae_1', projectId: PROJECT_ID, todoId: TODO_ID, name: 'shipped' }, SERVER_ID);
    jobService.updateStatus(job.id, 'completed');
    setClosedAt(job.id, now - HOUR);
    return job;
  }

  it('the reported sequence: archived by the rule, un-archived by the user, left alone by the next tick', async () => {
    const job = shippedRestedJob();
    const { reaper, reclaimSession } = makeReaper(jobService);

    // Tick 1 (the boot tick on the reporter's machine): the rule fires.
    expect(await reaper.runOnce()).toEqual({ closed: 1 });
    expect(jobService.get(job.id)?.archivedAt).toBe(now);
    expect(jobService.get(job.id)?.archiveReason?.kind).toBe('deployed_threshold');

    // The user presses Unarchive a few minutes later.
    now += 5 * MINUTE;
    expect(jobService.unarchive(job.id, now)).toBe(true);
    expect(jobService.get(job.id)?.archivedAt).toBeNull();

    // Tick 2, ten minutes on. Before the fix this archived the job again
    // (`closed: 1`, a fresh `archived_at`), which is what the new tab showed.
    now += 10 * MINUTE;
    reclaimSession.mockClear();
    expect(await reaper.runOnce()).toEqual({ closed: 0 });
    expect(reclaimSession).not.toHaveBeenCalled();
    expect(jobService.get(job.id)?.archivedAt).toBeNull();

    // Nor any later tick: the condition never stops being true for this
    // deployment, so the guard cannot be a delay.
    now += DAY;
    expect(await reaper.runOnce()).toEqual({ closed: 0 });
    expect(jobService.get(job.id)?.archivedAt).toBeNull();
  });

  it('Resume instead of Unarchive: going back to work overrules the verdict the same way', async () => {
    const job = shippedRestedJob();
    const { reaper, reclaimSession } = makeReaper(jobService);

    expect(await reaper.runOnce()).toEqual({ closed: 1 });

    // The user opens the archived job and presses Resume — no Unarchive click.
    // updateStatus clears the archive on the way to `working` (wall clock).
    jobService.updateStatus(job.id, 'working');
    expect(jobService.get(job.id)?.archivedAt).toBeNull();
    // The round ends; the job is at rest again with the SAME old deployment.
    jobService.updateStatus(job.id, 'completed');
    setClosedAt(job.id, now + HOUR);

    // Before the fix the next tick took the terminal the user had just worked
    // in back down and archived the job again.
    now += 2 * HOUR;
    reclaimSession.mockClear();
    expect(await reaper.runOnce()).toEqual({ closed: 0 });
    expect(reclaimSession).not.toHaveBeenCalled();
    expect(jobService.get(job.id)?.archivedAt).toBeNull();
  });

  it('a NEWER deployment than the un-archive is a new verdict: the rule fires again for it', async () => {
    const job = shippedRestedJob();
    const { reaper } = makeReaper(jobService);

    await reaper.runOnce();
    now += 5 * MINUTE;
    jobService.unarchive(job.id, now);

    // The task is reopened (its anchor clears — see deployedAnchorSync) and,
    // an hour on, ships again. The job rests again after that round.
    setDeployedAt(null);
    now += HOUR;
    setDeployedAt(now);
    setClosedAt(job.id, now);

    // Inside the threshold of the new deploy: nothing.
    now += HOUR;
    expect(await reaper.runOnce()).toEqual({ closed: 0 });
    expect(jobService.get(job.id)?.archivedAt).toBeNull();

    // Past it: the rule is judging a deployment the user has NOT overruled.
    now += DAY;
    expect(await reaper.runOnce()).toEqual({ closed: 1 });
    expect(jobService.get(job.id)?.archivedAt).toBe(now);
  });

  it('a PERSON\'s un-archive holds even against a newer deployment, until they archive the job again', async () => {
    const job = shippedRestedJob();
    const { reaper, reclaimSession } = makeReaper(jobService);

    await reaper.runOnce();
    now += 5 * MINUTE;
    expect(jobService.unarchiveByUser(job.id, now)).toBe(true);

    // The task ships again and the job rests well past the threshold.
    setDeployedAt(null);
    now += HOUR;
    setDeployedAt(now);
    setClosedAt(job.id, now);
    now += 2 * DAY;
    reclaimSession.mockClear();
    expect(await reaper.runOnce()).toEqual({ closed: 0 });
    expect(reclaimSession).not.toHaveBeenCalled();
    expect(jobService.get(job.id)?.archivedAt).toBeNull();

    // Archiving it by hand ends the keep; brought back by its task going back
    // to work, it is the rule's again.
    jobService.archiveByUser(job.id, 'user_1', now);
    jobService.unarchive(job.id, now);
    setDeployedAt(null);
    now += MINUTE;
    setDeployedAt(now);
    setClosedAt(job.id, now);
    now += 2 * DAY;
    expect(await reaper.runOnce()).toEqual({ closed: 1 });
  });

  it('a legacy task with no deploy anchor: the un-archive stands against the closed_at it postdates', async () => {
    setDeployedAt(null);
    const job = shippedRestedJob();
    setClosedAt(job.id, now - 7 * DAY);
    const { reaper } = makeReaper(jobService);

    expect(await reaper.runOnce()).toEqual({ closed: 1 });
    now += MINUTE;
    jobService.unarchive(job.id, now);

    now += 10 * MINUTE;
    expect(await reaper.runOnce()).toEqual({ closed: 0 });
    expect(jobService.get(job.id)?.archivedAt).toBeNull();
  });
});
