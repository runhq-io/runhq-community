/**
 * Storage-layer tests for the archive contract on JobService:
 *  - `archive()` is idempotent, race-safe, and records why it fired.
 *  - `findDeployedCloseCandidates()` returns the right rows in the right order.
 *  - `listByServer/Project/Agent/Channel` filter archived rows by default
 *    and surface them when `includeArchived` is set.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { JobService } from './JobService.js';
import { canonicalTaskExecutionStates, jobs } from '../db/schema.js';
import { eq } from 'drizzle-orm';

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


const SERVER_ID = 'ws_test_archive';
const CHANNEL_A = 'ch_a';
const CHANNEL_B = 'ch_b';
const PROJECT_A = 'project_a';
const PROJECT_B = 'project_b';

function createJob(svc: JobService, overrides?: { agentId?: string; projectId?: string; todoId?: string }) {
  return svc.create({
    agentId: overrides?.agentId ?? 'ae_test',
    projectId: overrides?.projectId ?? 'project_test',
    todoId: overrides?.todoId,
    name: 'Test Job',
  }, SERVER_ID);
}

/**
 * Insert a canonical_task_execution_states row mapping a todoId to a channel
 * and a canonical task. We talk directly to drizzle here because there is no
 * standalone "create execution state without a canonical task" entry point —
 * production execution states are created as a side-effect of canonical task
 * sync; for archive tests we just need the row to exist.
 */
function linkTodoToChannel(todoId: string, channelId: string, canonicalTaskId: string, deployedAt: number | null = null) {
  const db = getDb();
  const now = Date.now();
  db.insert(canonicalTaskExecutionStates).values({
    todoId,
    canonicalTaskId,
    serverId: SERVER_ID,
    projectId: 'project_test',
    channelId,
    assignedAgentId: null,
    jobId: null,
    deployedAt,
    sortOrder: 0,
    isPinned: 0,
    createdAt: now,
    updatedAt: now,
  }).run();
}

/** Force-set closed_at on a job (production sets it on transition to completed). */
function setClosedAt(jobId: string, closedAt: number) {
  getDb().update(jobs).set({ closedAt }).where(eq(jobs.id, jobId)).run();
}

describe('JobService.archive', () => {
  let svc: JobService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new JobService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  it('archives a completed job and stamps archived_at + updated_at', () => {
    const job = createJob(svc);
    svc.updateStatus(job.id, 'completed');
    const now = Date.now() + 1000;

    const result = svc.archive(job.id, SWEEP_REASON, now);

    expect(result).toBe(true);
    const after = svc.get(job.id);
    expect(after?.archivedAt).toBe(now);
    expect(after?.updatedAt).toBe(now);
  });

  it('archives an idle job (the existing completed→idle cleanup may have run first)', () => {
    const job = createJob(svc);
    svc.updateStatus(job.id, 'completed');
    svc.updateStatus(job.id, 'idle'); // simulate the existing 24h cleanup
    const now = Date.now() + 1000;

    expect(svc.archive(job.id, SWEEP_REASON, now)).toBe(true);
    expect(svc.get(job.id)?.archivedAt).toBe(now);
  });

  it('is idempotent — second archive() call is a no-op', () => {
    const job = createJob(svc);
    svc.updateStatus(job.id, 'completed');
    const firstNow = Date.now();
    expect(svc.archive(job.id, SWEEP_REASON, firstNow)).toBe(true);

    const secondResult = svc.archive(job.id, SWEEP_REASON, firstNow + 5000);
    expect(secondResult).toBe(false);
    // First archive's timestamp must be preserved.
    expect(svc.get(job.id)?.archivedAt).toBe(firstNow);
  });

  it('refuses to archive a working job (reopen-race guard)', () => {
    const job = createJob(svc);
    svc.updateStatus(job.id, 'completed');
    svc.updateStatus(job.id, 'working'); // user reopened

    expect(svc.archive(job.id, SWEEP_REASON)).toBe(false);
    expect(svc.get(job.id)?.archivedAt).toBeNull();
  });

  it('refuses to archive a needs_help job', () => {
    const job = createJob(svc);
    svc.updateStatus(job.id, 'needs_help');
    expect(svc.archive(job.id, SWEEP_REASON)).toBe(false);
  });

  it('refuses to archive a closing job', () => {
    const job = createJob(svc);
    svc.startClose(job.id);
    expect(svc.archive(job.id, SWEEP_REASON)).toBe(false);
  });

  it('refuses to archive a pinned job even when it is at rest (completed)', () => {
    const job = createJob(svc);
    svc.updateStatus(job.id, 'completed');
    svc.setPinned(job.id, true);

    expect(svc.archive(job.id, SWEEP_REASON)).toBe(false);
    expect(svc.get(job.id)?.archivedAt).toBeNull();
  });

  it('archives a job again once it has been unpinned', () => {
    const job = createJob(svc);
    svc.updateStatus(job.id, 'completed');
    svc.setPinned(job.id, true);
    svc.setPinned(job.id, false);

    expect(svc.archive(job.id, SWEEP_REASON)).toBe(true);
  });

  /**
   * An un-archive overrules the archive it undoes. `archive()` names WHEN its
   * cause happened (`causeAt`) and refuses one the job was un-archived at or
   * after: the deployed-jobs reaper's condition never stops being true, so
   * without this every Unarchive was undone on the reaper's next tick.
   */
  describe('after an un-archive', () => {
    it('refuses a cause that predates the un-archive (the same verdict, re-applied)', () => {
      const job = createJob(svc);
      svc.updateStatus(job.id, 'completed');
      expect(svc.archive(job.id, SWEEP_REASON, 1000, 500)).toBe(true);
      expect(svc.unarchive(job.id, 2000)).toBe(true);

      expect(svc.archive(job.id, SWEEP_REASON, 3000, 500)).toBe(false);
      expect(svc.get(job.id)?.archivedAt).toBeNull();
    });

    it('refuses a cause at the very moment of the un-archive', () => {
      const job = createJob(svc);
      svc.updateStatus(job.id, 'completed');
      svc.archive(job.id, SWEEP_REASON, 1000, 500);
      svc.unarchive(job.id, 2000);

      expect(svc.archive(job.id, SWEEP_REASON, 3000, 2000)).toBe(false);
    });

    it('archives for a cause NEWER than the un-archive (a fresh deployment is a fresh verdict)', () => {
      const job = createJob(svc);
      svc.updateStatus(job.id, 'completed');
      svc.archive(job.id, SWEEP_REASON, 1000, 500);
      svc.unarchive(job.id, 2000);

      expect(svc.archive(job.id, SWEEP_REASON, 3000, 2500)).toBe(true);
      expect(svc.get(job.id)?.archivedAt).toBe(3000);
    });

    it('a sweep reacting to an event it is part of (cause = now) is never blocked by an earlier un-archive', () => {
      const job = createJob(svc);
      svc.updateStatus(job.id, 'completed');
      svc.archive(job.id, SWEEP_REASON, 1000);
      svc.unarchive(job.id, 2000);

      expect(svc.archive(job.id, SWEEP_REASON, 3000)).toBe(true);
    });

    it('unarchive() stamps unarchived_at, exposed on the job', () => {
      const job = createJob(svc);
      expect(svc.get(job.id)?.unarchivedAt).toBeNull();
      svc.updateStatus(job.id, 'completed');
      svc.archive(job.id, SWEEP_REASON, 1000);

      svc.unarchive(job.id, 2000);

      expect(svc.get(job.id)?.unarchivedAt).toBe(2000);
    });

    /**
     * A person clicking Unarchive is an instruction about automatic removal,
     * the same one a pin gives — not merely a verdict on the deploy that
     * archived it. Regression: a job was un-archived and the very next deploy
     * of its own branch archived it again 13 minutes later, because a NEWER
     * cause got past the check above.
     */
    it('a job a person un-archived is not archived again by a NEWER automatic cause', () => {
      const job = createJob(svc);
      svc.updateStatus(job.id, 'completed');
      svc.archive(job.id, SWEEP_REASON, 1000);
      expect(svc.unarchiveByUser(job.id, 2000)).toBe(true);

      expect(svc.archive(job.id, SWEEP_REASON, 3000)).toBe(false);
      expect(svc.archive(job.id, SWEEP_REASON, 4000, 3500)).toBe(false);
      const after = svc.get(job.id);
      expect(after?.archivedAt).toBeNull();
      expect(after?.keptAt).toBe(2000);
      expect(after?.unarchivedAt).toBe(2000);
    });

    it('archiving by hand ends the keep, so automatic archives apply again', () => {
      const job = createJob(svc);
      svc.updateStatus(job.id, 'completed');
      svc.archive(job.id, SWEEP_REASON, 1000);
      svc.unarchiveByUser(job.id, 2000);

      expect(svc.archiveByUser(job.id, 'user_1', 3000)).toBe(true);
      expect(svc.get(job.id)?.keptAt).toBeNull();
      // The task going back to work brings it back — that is not a person's keep.
      expect(svc.unarchive(job.id, 4000)).toBe(true);
      expect(svc.get(job.id)?.keptAt).toBeNull();

      expect(svc.archive(job.id, SWEEP_REASON, 5000)).toBe(true);
    });

    it('unarchiveByUser() of a job that is not archived keeps nothing', () => {
      const job = createJob(svc);

      expect(svc.unarchiveByUser(job.id, 2000)).toBe(false);

      expect(svc.get(job.id)?.keptAt).toBeNull();
    });

    it('unarchive() of a job that is not archived stamps nothing', () => {
      const job = createJob(svc);

      expect(svc.unarchive(job.id, 2000)).toBe(false);

      expect(svc.get(job.id)?.unarchivedAt).toBeNull();
    });

    it('a Resume that clears a sweep\'s archive (going back to work) records the override too', () => {
      // Resume on an archived job never calls unarchive(): updateStatus clears
      // the archive on the way to `working`. That is a way back from the
      // archive all the same, and the sweep it undid must not re-fire for the
      // same old cause once the round ends — the reaper took the terminal the
      // user had just worked in back down ten minutes later.
      const job = createJob(svc);
      svc.updateStatus(job.id, 'completed');
      svc.archive(job.id, SWEEP_REASON, 1000, 500);

      const before = Date.now();
      svc.updateStatus(job.id, 'working');
      const resumed = svc.get(job.id);
      expect(resumed?.archivedAt).toBeNull();
      expect(resumed?.unarchivedAt).toBeGreaterThanOrEqual(before);

      svc.updateStatus(job.id, 'completed');
      expect(svc.archive(job.id, SWEEP_REASON, Date.now(), 500)).toBe(false);
    });

    it('a USER\'s archive is not cleared by work, so it stamps nothing either', () => {
      const job = createJob(svc);
      svc.archiveByUser(job.id, 'user_1', 1000);

      svc.updateStatus(job.id, 'working');

      const after = svc.get(job.id);
      expect(after?.archivedAt).toBe(1000);
      expect(after?.unarchivedAt).toBeNull();
    });
  });
});

/**
 * A pinned job is the user saying "keep this around, whatever the automation
 * decides". The pin is a nullable timestamp so the row records WHEN it was
 * pinned, mirroring the sibling `closed_at` / `archived_at` anchors.
 */
describe('JobService.setPinned', () => {
  let svc: JobService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new JobService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  it('a brand-new job is not pinned', () => {
    const job = createJob(svc);
    expect(job.pinnedAt).toBeNull();
  });

  it('pinning stamps pinned_at and returns the refreshed job', () => {
    const job = createJob(svc);
    const now = Date.now() + 1000;

    const pinned = svc.setPinned(job.id, true, now);

    expect(pinned?.pinnedAt).toBe(now);
    expect(svc.get(job.id)?.pinnedAt).toBe(now);
  });

  it('re-pinning an already pinned job keeps the original pinned_at', () => {
    const job = createJob(svc);
    svc.setPinned(job.id, true, 1000);

    const again = svc.setPinned(job.id, true, 2000);

    expect(again?.pinnedAt).toBe(1000);
  });

  it('unpinning clears pinned_at', () => {
    const job = createJob(svc);
    svc.setPinned(job.id, true, 1000);

    const unpinned = svc.setPinned(job.id, false);

    expect(unpinned?.pinnedAt).toBeNull();
    expect(svc.get(job.id)?.pinnedAt).toBeNull();
  });

  it('returns null for an unknown job', () => {
    expect(svc.setPinned('nope', true)).toBeNull();
  });

  it('does not stop an explicit delete — the pin guards against automation only', () => {
    // The Delete route is a hard SQL DELETE (JobLifecycleService.delete →
    // JobService.delete), never archive(); a user who pinned a job must still
    // be able to remove it without unpinning first.
    const job = createJob(svc);
    svc.updateStatus(job.id, 'completed');
    svc.setPinned(job.id, true);

    expect(svc.delete(job.id)).toBe(true);
    expect(svc.get(job.id)).toBeNull();
  });
});

/**
 * The rest-anchor (`closed_at`) is the timer the auto-archive feature keys off.
 * It must be stamped whenever a job comes to REST (idle or completed) from an
 * ACTIVE state — not only on explicit completion. Otherwise a job that simply
 * goes idle (agent finished its turn, user stopped it) never gets an anchor and
 * can never be archived, polluting the sidebar forever.
 */
describe('JobService.updateStatus rest-anchor (closed_at) stamping', () => {
  let svc: JobService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new JobService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  it('stamps closed_at when a job transitions from active (working) to idle', () => {
    const job = createJob(svc); // created idle, no anchor yet
    svc.updateStatus(job.id, 'working'); // idle → active: no anchor
    expect(svc.get(job.id)?.closedAt).toBeNull();

    svc.updateStatus(job.id, 'idle'); // active → rest: stamp anchor

    expect(svc.get(job.id)?.closedAt).not.toBeNull();
  });

  it('stamps closed_at when a job transitions from active to completed', () => {
    const job = createJob(svc);
    svc.updateStatus(job.id, 'working');
    svc.updateStatus(job.id, 'completed');
    expect(svc.get(job.id)?.closedAt).not.toBeNull();
  });

  it('preserves the original closed_at across the completed→idle cleanup (timer not reset)', () => {
    const job = createJob(svc);
    svc.updateStatus(job.id, 'working');
    svc.updateStatus(job.id, 'completed');
    const anchor = svc.get(job.id)?.closedAt;
    expect(anchor).not.toBeNull();

    svc.updateStatus(job.id, 'idle'); // completed → idle is rest → rest

    expect(svc.get(job.id)?.closedAt).toBe(anchor);
  });

  it('does not stamp closed_at on an idle→idle re-affirmation (monitor tick)', () => {
    const job = createJob(svc); // idle, no anchor
    svc.updateStatus(job.id, 'idle'); // rest → rest
    expect(svc.get(job.id)?.closedAt).toBeNull();
  });

  it('does not stamp a brand-new idle job at creation', () => {
    const job = createJob(svc);
    expect(svc.get(job.id)?.closedAt).toBeNull();
  });
});

describe('JobService.findDeployedCloseCandidates', () => {
  let svc: JobService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new JobService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  it('returns a rested job whose task has a deployed_at anchor at/older than the threshold', () => {
    const todoA = 'todo_a';
    linkTodoToChannel(todoA, CHANNEL_A, 'ct_a', 1000); // deployed_at = 1000
    const job = createJob(svc, { projectId: PROJECT_A, todoId: todoA });
    svc.updateStatus(job.id, 'completed');
    setClosedAt(job.id, 4000);

    const found = svc.findDeployedCloseCandidates({ projectId: PROJECT_A, deployedBefore: 5000, limit: 50 });
    expect(found).toHaveLength(1);
    expect(found[0]).toEqual({ jobId: job.id, canonicalTaskId: 'ct_a', deployedAt: 1000, closedAt: 4000 });
  });

  it('falls back to closed_at when deployed_at is null (legacy deployed task)', () => {
    const todoA = 'todo_a';
    linkTodoToChannel(todoA, CHANNEL_A, 'ct_a', null); // no deployed_at stamp
    const job = createJob(svc, { projectId: PROJECT_A, todoId: todoA }); // idle
    setClosedAt(job.id, 1000);

    const found = svc.findDeployedCloseCandidates({ projectId: PROJECT_A, deployedBefore: 5000, limit: 50 });
    expect(found.map(r => r.jobId)).toEqual([job.id]);
    expect(found[0].deployedAt).toBeNull();
  });

  it('uses deployed_at (not closed_at) as the authoritative anchor', () => {
    // closed_at is old (would pass) but deployed_at is recent (must not pass):
    // the task only just shipped, so its session should NOT be reclaimed yet.
    const todoA = 'todo_a';
    linkTodoToChannel(todoA, CHANNEL_A, 'ct_a', 9000); // deployed recently
    const job = createJob(svc, { projectId: PROJECT_A, todoId: todoA });
    setClosedAt(job.id, 1000); // job rested long ago

    const found = svc.findDeployedCloseCandidates({ projectId: PROJECT_A, deployedBefore: 5000, limit: 50 });
    expect(found).toHaveLength(0);
  });

  it('excludes a task whose deployed_at is newer than the threshold', () => {
    const todoA = 'todo_a';
    linkTodoToChannel(todoA, CHANNEL_A, 'ct_a', 9000);
    const job = createJob(svc, { projectId: PROJECT_A, todoId: todoA });
    setClosedAt(job.id, 9000);

    const found = svc.findDeployedCloseCandidates({ projectId: PROJECT_A, deployedBefore: 5000, limit: 50 });
    expect(found).toHaveLength(0);
  });

  it('excludes orphaned jobs with no execution-state row (cannot confirm deployment)', () => {
    const job = createJob(svc, { projectId: PROJECT_A, todoId: 'todo_orphaned' }); // no exec state
    setClosedAt(job.id, 1000);

    const found = svc.findDeployedCloseCandidates({ projectId: PROJECT_A, deployedBefore: 5000, limit: 50 });
    expect(found).toHaveLength(0);
  });

  it('excludes truly standalone jobs (todoId IS NULL)', () => {
    const job = createJob(svc, { projectId: PROJECT_A }); // no todoId, no exec state
    setClosedAt(job.id, 1000);

    const found = svc.findDeployedCloseCandidates({ projectId: PROJECT_A, deployedBefore: 5000, limit: 50 });
    expect(found).toHaveLength(0);
  });

  it('excludes jobs with no age anchor (deployed_at AND closed_at both null)', () => {
    const todoA = 'todo_a';
    linkTodoToChannel(todoA, CHANNEL_A, 'ct_a', null);
    const job = createJob(svc, { projectId: PROJECT_A, todoId: todoA }); // idle, closed_at null

    const found = svc.findDeployedCloseCandidates({ projectId: PROJECT_A, deployedBefore: 5000, limit: 50 });
    expect(found.map(r => r.jobId)).not.toContain(job.id);
  });

  it('excludes jobs already archived', () => {
    const todoA = 'todo_a';
    linkTodoToChannel(todoA, CHANNEL_A, 'ct_a', 1000);
    const job = createJob(svc, { projectId: PROJECT_A, todoId: todoA });
    setClosedAt(job.id, 1000);
    svc.archive(job.id, SWEEP_REASON);

    const found = svc.findDeployedCloseCandidates({ projectId: PROJECT_A, deployedBefore: 5000, limit: 50 });
    expect(found).toHaveLength(0);
  });

  it('excludes pinned jobs (the reaper must not even reclaim their session)', () => {
    const todoA = 'todo_a';
    linkTodoToChannel(todoA, CHANNEL_A, 'ct_a', 1000);
    const job = createJob(svc, { projectId: PROJECT_A, todoId: todoA });
    svc.updateStatus(job.id, 'completed');
    setClosedAt(job.id, 1000);
    svc.setPinned(job.id, true);

    const found = svc.findDeployedCloseCandidates({ projectId: PROJECT_A, deployedBefore: 5000, limit: 50 });
    expect(found).toHaveLength(0);
  });

  it('excludes a job un-archived after the deployment it would be judged on (the reaper must not even reclaim its session)', () => {
    const todoA = 'todo_a';
    linkTodoToChannel(todoA, CHANNEL_A, 'ct_a', 1000); // deployed_at = 1000
    const job = createJob(svc, { projectId: PROJECT_A, todoId: todoA });
    svc.updateStatus(job.id, 'completed');
    setClosedAt(job.id, 1000);
    svc.archive(job.id, SWEEP_REASON, 2000, 1000);
    svc.unarchive(job.id, 3000); // the user overrules the verdict on the deploy at 1000

    const found = svc.findDeployedCloseCandidates({ projectId: PROJECT_A, deployedBefore: 5000, limit: 50 });
    expect(found).toHaveLength(0);
  });

  it('excludes a job un-archived at exactly the anchor', () => {
    const todoA = 'todo_a';
    linkTodoToChannel(todoA, CHANNEL_A, 'ct_a', 1000);
    const job = createJob(svc, { projectId: PROJECT_A, todoId: todoA });
    svc.updateStatus(job.id, 'completed');
    setClosedAt(job.id, 1000);
    svc.archive(job.id, SWEEP_REASON, 900);
    svc.unarchive(job.id, 1000);

    const found = svc.findDeployedCloseCandidates({ projectId: PROJECT_A, deployedBefore: 5000, limit: 50 });
    expect(found).toHaveLength(0);
  });

  it('includes a job whose task was deployed again AFTER the un-archive (a newer verdict)', () => {
    const todoA = 'todo_a';
    linkTodoToChannel(todoA, CHANNEL_A, 'ct_a', 4000); // redeployed at 4000
    const job = createJob(svc, { projectId: PROJECT_A, todoId: todoA });
    svc.updateStatus(job.id, 'completed');
    setClosedAt(job.id, 1000);
    svc.archive(job.id, SWEEP_REASON, 2000, 1000);
    svc.unarchive(job.id, 3000); // overruled the deploy at 1000, not the one at 4000

    const found = svc.findDeployedCloseCandidates({ projectId: PROJECT_A, deployedBefore: 5000, limit: 50 });
    expect(found.map(r => r.jobId)).toEqual([job.id]);
  });

  it('excludes a job a person un-archived, even after its task is deployed again', () => {
    const todoA = 'todo_a';
    linkTodoToChannel(todoA, CHANNEL_A, 'ct_a', 4000); // redeployed at 4000
    const job = createJob(svc, { projectId: PROJECT_A, todoId: todoA });
    svc.updateStatus(job.id, 'completed');
    setClosedAt(job.id, 1000);
    svc.archive(job.id, SWEEP_REASON, 2000, 1000);
    svc.unarchiveByUser(job.id, 3000);

    expect(svc.findDeployedCloseCandidates({ projectId: PROJECT_A, deployedBefore: 5000, limit: 50 })).toHaveLength(0);
  });

  it('the closed_at fallback anchor is compared against the un-archive the same way', () => {
    const todoA = 'todo_a';
    linkTodoToChannel(todoA, CHANNEL_A, 'ct_a', null); // legacy: no deployed_at
    const job = createJob(svc, { projectId: PROJECT_A, todoId: todoA });
    setClosedAt(job.id, 1000);
    svc.archive(job.id, SWEEP_REASON, 2000, 1000);
    svc.unarchive(job.id, 3000);

    expect(svc.findDeployedCloseCandidates({ projectId: PROJECT_A, deployedBefore: 5000, limit: 50 })).toHaveLength(0);

    // The job rests again later than the un-archive: that rest is a new anchor.
    setClosedAt(job.id, 3500);
    expect(svc.findDeployedCloseCandidates({ projectId: PROJECT_A, deployedBefore: 5000, limit: 50 }).map(r => r.jobId)).toEqual([job.id]);
  });

  it('excludes jobs in other projects', () => {
    linkTodoToChannel('todo_a', CHANNEL_A, 'ct_a', 1000);
    linkTodoToChannel('todo_b', CHANNEL_B, 'ct_b', 1000);
    const jobA = createJob(svc, { projectId: PROJECT_A, todoId: 'todo_a' });
    const jobB = createJob(svc, { projectId: PROJECT_B, todoId: 'todo_b' });
    for (const j of [jobA, jobB]) setClosedAt(j.id, 1000);

    const found = svc.findDeployedCloseCandidates({ projectId: PROJECT_A, deployedBefore: 5000, limit: 50 });
    expect(found.map(r => r.jobId)).toEqual([jobA.id]);
  });

  it('excludes jobs in non-archivable (active) statuses', () => {
    const todoA = 'todo_a';
    linkTodoToChannel(todoA, CHANNEL_A, 'ct_a', 1000);
    const job = createJob(svc, { projectId: PROJECT_A, todoId: todoA });
    svc.updateStatus(job.id, 'working');
    setClosedAt(job.id, 1000);

    const found = svc.findDeployedCloseCandidates({ projectId: PROJECT_A, deployedBefore: 5000, limit: 50 });
    expect(found).toHaveLength(0);
  });

  it('orders by oldest anchor first and respects limit', () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      linkTodoToChannel(`todo_${i}`, CHANNEL_A, `ct_${i}`, 1000 + i); // ascending deployed_at
      const job = createJob(svc, { projectId: PROJECT_A, todoId: `todo_${i}` });
      setClosedAt(job.id, 500); // constant, so deployed_at drives ordering
      ids.push(job.id);
    }

    const found = svc.findDeployedCloseCandidates({ projectId: PROJECT_A, deployedBefore: 5000, limit: 3 });
    expect(found.map(r => r.jobId)).toEqual([ids[0], ids[1], ids[2]]);
  });
});

describe('JobService list methods filter archived rows by default', () => {
  let svc: JobService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new JobService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  it('listByServer hides archived by default and surfaces them with includeArchived', () => {
    const liveJob = createJob(svc);
    const deadJob = createJob(svc);
    svc.updateStatus(deadJob.id, 'completed');
    svc.archive(deadJob.id, SWEEP_REASON);

    expect(svc.listByServer(SERVER_ID).map(j => j.id)).toEqual([liveJob.id]);
    expect(svc.listByServer(SERVER_ID, { includeArchived: true }).map(j => j.id).sort())
      .toEqual([liveJob.id, deadJob.id].sort());
  });

  it('listByProject excludes archived by default', () => {
    const liveJob = createJob(svc, { projectId: 'p1' });
    const deadJob = createJob(svc, { projectId: 'p1' });
    svc.updateStatus(deadJob.id, 'completed');
    svc.archive(deadJob.id, SWEEP_REASON);

    expect(svc.listByProject('p1').map(j => j.id)).toEqual([liveJob.id]);
  });
});
