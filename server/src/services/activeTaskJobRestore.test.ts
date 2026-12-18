/**
 * The rule that stops a task being worked on from having its job hidden.
 *
 * The bug it was written for: a task whose job the deployed-jobs reaper
 * archived, then reopened to `in_progress`. The job stayed archived, so it was
 * filtered out of every job list while the task still pointed at it — reachable
 * only through the Todo panel's "View Process" deep link, which made the row
 * appear in that one tab and nowhere else.
 *
 * Driven against the REAL JobService and a real (in-memory) database, because
 * what is being pinned down is the archive flag on the row and the list query
 * that reads it, not a mock's bookkeeping.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Job, Todo } from '@runhq/server-protocol';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ServerEventBus } from '../events/ServerEventBus.js';
import { JobService } from './JobService.js';
import {
  reconcileActiveTaskJobs,
  restoreArchivedJobForTask,
  wireActiveTaskJobRestore,
  type ActiveTaskJobRestoreDeps,
} from './activeTaskJobRestore.js';

/**
 * A stand-in for the reason an automatic sweep gives. `archive()` requires one,
 * so every archive in these tests names itself the way production does.
 */
const SWEEP_REASON = {
  kind: 'deploy_promotion',
  environmentId: 'denv_test',
  environmentName: 'production',
  deployId: 'dep_test',
  commitSha: 'abc1234',
  gitBranch: 'ticket-test',
  triggeredByUserId: null,
} as const;

const SERVER_ID = 'ws_restore_test';
const PROJECT_ID = 'proj_restore_test';

const taskView = (over: { id: string; status: string; jobId: string | null }): Todo =>
  over as unknown as Todo;

describe('activeTaskJobRestore', () => {
  let jobService: JobService;
  let restoredEvents: Job[];
  let deps: ActiveTaskJobRestoreDeps;

  /** A job at rest, archived exactly as the deployed-jobs reaper leaves it. */
  const archivedJob = (todoId: string): Job => {
    const job = jobService.create(
      { agentId: 'ae_1', projectId: PROJECT_ID, todoId, name: 'shipped work' },
      SERVER_ID,
    );
    jobService.updateStatus(job.id, 'completed');
    expect(jobService.archive(job.id, SWEEP_REASON)).toBe(true);
    return jobService.get(job.id)!;
  };

  beforeEach(() => {
    initDb({ path: ':memory:' });
    jobService = new JobService(getDb());
    restoredEvents = [];
    deps = {
      getJob: (jobId) => jobService.get(jobId),
      unarchiveJob: (jobId) => jobService.unarchive(jobId),
      onRestored: (job) => restoredEvents.push(job),
    };
  });

  afterEach(() => {
    closeDb();
  });

  it('restores the archived job of a task that is back in progress, so the job list holds it again', () => {
    const job = archivedJob('todo_reopened');
    expect(jobService.listByProject(PROJECT_ID).map((j) => j.id)).not.toContain(job.id);

    const restored = restoreArchivedJobForTask(
      deps,
      taskView({ id: 'todo_reopened', status: 'in_progress', jobId: job.id }),
    );

    expect(restored).toBe(true);
    expect(jobService.get(job.id)!.archivedAt).toBeNull();
    expect(jobService.listByProject(PROJECT_ID).map((j) => j.id)).toContain(job.id);
    expect(restoredEvents.map((j) => j.id)).toEqual([job.id]);
  });

  it('leaves a finished task\'s archived job alone — `done` is work at rest, and the retired idle-time archiver left hundreds of those rows', () => {
    const job = archivedJob('todo_done');

    for (const status of ['done', 'reviewed', 'merged', 'pending', 'planned']) {
      expect(restoreArchivedJobForTask(deps, taskView({ id: 'todo_done', status, jobId: job.id }))).toBe(false);
    }

    expect(jobService.get(job.id)!.archivedAt).not.toBeNull();
    expect(restoredEvents).toEqual([]);
  });

  it('leaves a shipped task\'s archived job alone — a deployed status is why it was archived', () => {
    const job = archivedJob('todo_deployed');

    for (const status of ['deployed', 'deployed:denv_prod', 'cancelled']) {
      expect(restoreArchivedJobForTask(deps, taskView({ id: 'todo_deployed', status, jobId: job.id }))).toBe(false);
    }

    expect(jobService.get(job.id)!.archivedAt).not.toBeNull();
  });

  it('is a no-op for an in-progress task whose job was never archived, and announces nothing', () => {
    const job = jobService.create(
      { agentId: 'ae_1', projectId: PROJECT_ID, todoId: 'todo_live', name: 'live work' },
      SERVER_ID,
    );
    const before = jobService.get(job.id)!.updatedAt;

    expect(restoreArchivedJobForTask(deps, taskView({ id: 'todo_live', status: 'in_progress', jobId: job.id }))).toBe(false);

    expect(jobService.get(job.id)!.updatedAt).toBe(before);
    expect(restoredEvents).toEqual([]);
  });

  // The reported bug: a person archives a finished job, and it comes back on
  // its own. Its task is still `in_progress` (the coder never declared it ready
  // for review, so nothing moved the ticket on), and that standing status
  // undid the archive on the task's next `todo:change` and on every server
  // start. The rule exists to overrule a SWEEP whose verdict went stale; a
  // person who archived the job while its task read `in_progress` has already
  // seen that status and said "hide it anyway".
  it('leaves a job a PERSON archived alone, even while its task is in progress', () => {
    const job = jobService.create(
      { agentId: 'ae_1', projectId: PROJECT_ID, todoId: 'todo_user_archived', name: 'finished work' },
      SERVER_ID,
    );
    jobService.updateStatus(job.id, 'completed');
    expect(jobService.archiveByUser(job.id, 'user_1')).toBe(true);

    const bus = new ServerEventBus();
    wireActiveTaskJobRestore(bus, deps);
    bus.emit('todo:change', taskView({ id: 'todo_user_archived', status: 'in_progress', jobId: job.id }), 'updated');
    const count = reconcileActiveTaskJobs(deps, [
      taskView({ id: 'todo_user_archived', status: 'in_progress', jobId: job.id }),
    ]);

    expect(count).toBe(0);
    expect(jobService.get(job.id)!.archivedAt).not.toBeNull();
    expect(jobService.get(job.id)!.archiveReason).toEqual({ kind: 'manual', userId: 'user_1' });
    expect(jobService.listByProject(PROJECT_ID).map((j) => j.id)).not.toContain(job.id);
    expect(restoredEvents).toEqual([]);
  });

  it('tolerates a task pointing at no job, or at a job that no longer exists', () => {
    expect(restoreArchivedJobForTask(deps, taskView({ id: 'todo_x', status: 'in_progress', jobId: null }))).toBe(false);
    expect(restoreArchivedJobForTask(deps, taskView({ id: 'todo_x', status: 'in_progress', jobId: 'job_gone' }))).toBe(false);
    expect(restoredEvents).toEqual([]);
  });

  describe('wireActiveTaskJobRestore', () => {
    it('restores on the todo:change that reopens the task', () => {
      const job = archivedJob('todo_wired');
      const bus = new ServerEventBus();
      wireActiveTaskJobRestore(bus, deps);

      bus.emit('todo:change', taskView({ id: 'todo_wired', status: 'in_progress', jobId: job.id }), 'updated');

      expect(jobService.get(job.id)!.archivedAt).toBeNull();
    });

    // A shipped ticket is no longer demoted to `in_progress` when its session
    // resumes (resumedRoundTicketSync): a stray file edit may not destroy a shipping
    // fact. So the task status can no longer be what un-hides its job — the
    // job going `working` is, and it is the better signal anyway: whatever its
    // task says, a job with a live session is not "at rest".
    it('restores the archived job of a SHIPPED task when its session goes working', () => {
      const job = archivedJob('todo_shipped');
      const bus = new ServerEventBus();
      wireActiveTaskJobRestore(bus, deps);

      bus.emit('job:change', { ...jobService.get(job.id)!, status: 'working' }, 'updated');

      expect(jobService.get(job.id)!.archivedAt).toBeNull();
      expect(jobService.listByProject(PROJECT_ID).map((j) => j.id)).toContain(job.id);
      expect(restoredEvents.map((j) => j.id)).toEqual([job.id]);
    });

    it('leaves an archived job alone while its session is at rest', () => {
      const job = archivedJob('todo_at_rest');
      const bus = new ServerEventBus();
      wireActiveTaskJobRestore(bus, deps);

      for (const status of ['idle', 'completed', 'needs_help'] as const) {
        bus.emit('job:change', { ...jobService.get(job.id)!, status }, 'updated');
      }

      expect(jobService.get(job.id)!.archivedAt).not.toBeNull();
      expect(restoredEvents).toEqual([]);
    });

    it('ignores a delete — a removed task says nothing about where its job belongs', () => {
      const job = archivedJob('todo_deleted');
      const bus = new ServerEventBus();
      wireActiveTaskJobRestore(bus, deps);

      bus.emit('todo:change', taskView({ id: 'todo_deleted', status: 'in_progress', jobId: job.id }), 'deleted');

      expect(jobService.get(job.id)!.archivedAt).not.toBeNull();
    });
  });

  describe('reconcileActiveTaskJobs', () => {
    it('catches up at boot on tasks reopened before the rule existed, and touches nothing else', () => {
      const reopened = archivedJob('todo_a');
      const shipped = archivedJob('todo_b');
      const settled = archivedJob('todo_c');

      const count = reconcileActiveTaskJobs(deps, [
        taskView({ id: 'todo_a', status: 'in_progress', jobId: reopened.id }),
        taskView({ id: 'todo_b', status: 'deployed:denv_prod', jobId: shipped.id }),
        taskView({ id: 'todo_c', status: 'done', jobId: settled.id }),
      ]);

      expect(count).toBe(1);
      expect(jobService.get(reopened.id)!.archivedAt).toBeNull();
      expect(jobService.get(shipped.id)!.archivedAt).not.toBeNull();
      expect(jobService.get(settled.id)!.archivedAt).not.toBeNull();
    });

    it('keeps going past a task that throws', () => {
      const job = archivedJob('todo_ok');
      const exploding: ActiveTaskJobRestoreDeps = {
        ...deps,
        getJob: (jobId) => {
          if (jobId === 'job_bad') throw new Error('boom');
          return jobService.get(jobId);
        },
      };

      const count = reconcileActiveTaskJobs(exploding, [
        taskView({ id: 'todo_bad', status: 'in_progress', jobId: 'job_bad' }),
        taskView({ id: 'todo_ok', status: 'in_progress', jobId: job.id }),
      ]);

      expect(count).toBe(1);
      expect(jobService.get(job.id)!.archivedAt).toBeNull();
    });
  });
});

describe('JobService.unarchive', () => {
  let jobService: JobService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    jobService = new JobService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  it('clears the flag once and reports the write, then is a no-op', () => {
    const job = jobService.create(
      { agentId: 'ae_1', projectId: PROJECT_ID, todoId: 'todo_1', name: 'job' },
      SERVER_ID,
    );
    jobService.updateStatus(job.id, 'completed');
    jobService.archive(job.id, SWEEP_REASON);

    expect(jobService.unarchive(job.id)).toBe(true);
    expect(jobService.get(job.id)!.archivedAt).toBeNull();
    expect(jobService.unarchive(job.id)).toBe(false);
  });

  it('reports nothing for a job that does not exist', () => {
    expect(jobService.unarchive('job_missing')).toBe(false);
  });
});
