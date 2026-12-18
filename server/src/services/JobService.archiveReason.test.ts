/**
 * Archive ATTRIBUTION on JobService.
 *
 * `archived_at` used to be a bare timestamp: a job disappeared from the list and
 * nothing anywhere said which of the two automatic sweeps had done it, so the
 * only way to find out was to line the timestamp up against the deploy history
 * by hand. These tests pin the contract that replaced that:
 *
 *  - every archive names its reason (the argument is required),
 *  - `unarchive()` clears the reason with the timestamp,
 *  - a user's own archive is not subject to the automatic guards, and
 *  - a job that goes back to WORK un-archives itself, so "archived" and
 *    "working" can never be true at once.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { sql } from 'drizzle-orm';
import { initDb, closeDb, getDb } from '../db/index.js';
import { JobService } from './JobService.js';

const SERVER_ID = 'ws_test_archive_reason';

const DEPLOY_REASON = {
  kind: 'deploy_promotion',
  environmentId: 'denv_prod',
  environmentName: 'production',
  deployId: 'dep_1',
  commitSha: '0123456789abcdef0123456789abcdef01234567',
  gitBranch: 'ticket-e0000031',
  triggeredByUserId: 'user_1',
} as const;

function createJob(svc: JobService) {
  return svc.create({ agentId: 'ae_test', projectId: 'project_test', name: 'Test Job' }, SERVER_ID);
}

describe('JobService archive attribution', () => {
  let svc: JobService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new JobService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  it('stores the reason the archiver gave and reads it back typed', () => {
    const job = createJob(svc);
    svc.updateStatus(job.id, 'completed');

    expect(svc.archive(job.id, DEPLOY_REASON)).toBe(true);

    const after = svc.get(job.id);
    expect(after?.archiveReason).toEqual(DEPLOY_REASON);
  });

  it('keeps the reasons of the two automatic sweeps apart', () => {
    const swept = createJob(svc);
    svc.updateStatus(swept.id, 'completed');
    svc.archive(swept.id, {
      kind: 'deployed_threshold',
      canonicalTaskId: 'task_1',
      taskStatus: 'deployed:denv_prod',
      environmentId: 'denv_prod',
      environmentName: 'production',
      thresholdMs: 86_400_000,
    });

    expect(svc.get(swept.id)?.archiveReason).toMatchObject({ kind: 'deployed_threshold', thresholdMs: 86_400_000 });
  });

  it('a job with no reason recorded (archived by an older build) still reads as archived', () => {
    const job = createJob(svc);
    svc.updateStatus(job.id, 'completed');
    svc.archive(job.id, DEPLOY_REASON);
    // Simulate a pre-migration row: archived, reason column never written.
    getDb().run(sql`UPDATE jobs SET archive_reason = NULL WHERE id = ${job.id}`);

    const after = svc.get(job.id);
    expect(after?.archivedAt).not.toBeNull();
    expect(after?.archiveReason).toBeNull();
  });

  it('unarchive clears the reason along with the timestamp', () => {
    const job = createJob(svc);
    svc.updateStatus(job.id, 'completed');
    svc.archive(job.id, DEPLOY_REASON);

    expect(svc.unarchive(job.id)).toBe(true);

    const after = svc.get(job.id);
    expect(after?.archivedAt).toBeNull();
    expect(after?.archiveReason).toBeNull();
  });

  describe('archiveByUser', () => {
    it('archives with a manual reason naming the user', () => {
      const job = createJob(svc);
      svc.updateStatus(job.id, 'completed');

      expect(svc.archiveByUser(job.id, 'user_7')).toBe(true);
      expect(svc.get(job.id)?.archiveReason).toEqual({ kind: 'manual', userId: 'user_7' });
    });

    it('archives a PINNED job — a pin blocks automatic removal, not the user themselves', () => {
      const job = createJob(svc);
      svc.updateStatus(job.id, 'completed');
      svc.setPinned(job.id, true);

      expect(svc.archive(job.id, DEPLOY_REASON)).toBe(false);
      expect(svc.archiveByUser(job.id, 'user_7')).toBe(true);
      expect(svc.get(job.id)?.archivedAt).not.toBeNull();
    });

    it('is idempotent — archiving an already archived job does not restamp it', () => {
      const job = createJob(svc);
      svc.updateStatus(job.id, 'completed');
      const first = Date.now();
      expect(svc.archiveByUser(job.id, 'user_7', first)).toBe(true);
      expect(svc.archiveByUser(job.id, 'user_8', first + 5_000)).toBe(false);
      expect(svc.get(job.id)?.archiveReason).toEqual({ kind: 'manual', userId: 'user_7' });
    });
  });

  describe('a job that goes back to work un-archives itself', () => {
    for (const status of ['working', 'running', 'queued', 'needs_help'] as const) {
      it(`clears the archive when the job goes ${status}`, () => {
        const job = createJob(svc);
        svc.updateStatus(job.id, 'completed');
        svc.archive(job.id, DEPLOY_REASON);

        svc.updateStatus(job.id, status);

        const after = svc.get(job.id);
        expect(after?.archivedAt, `${status} must not stay archived`).toBeNull();
        expect(after?.archiveReason).toBeNull();
      });
    }

    it("does NOT undo a USER's archive — that is a choice, not a stale sweep verdict", () => {
      const job = createJob(svc);
      svc.updateStatus(job.id, 'working');
      svc.archiveByUser(job.id, 'user_7');

      svc.updateStatus(job.id, 'working', { statusSummary: 'still going' });

      const after = svc.get(job.id);
      expect(after?.archivedAt, 'the user hid this job; work carrying on is not a reason to unhide it').not.toBeNull();
      expect(after?.archiveReason).toEqual({ kind: 'manual', userId: 'user_7' });
    });

    it('a legacy archive with no reason recorded is a sweep\'s, so work still clears it', () => {
      const job = createJob(svc);
      svc.updateStatus(job.id, 'completed');
      svc.archive(job.id, DEPLOY_REASON);
      getDb().run(sql`UPDATE jobs SET archive_reason = NULL WHERE id = ${job.id}`);

      svc.updateStatus(job.id, 'working');

      expect(svc.get(job.id)?.archivedAt).toBeNull();
    });

    it('leaves the archive alone on a rest status (the sweep sets those itself)', () => {
      const job = createJob(svc);
      svc.updateStatus(job.id, 'completed');
      svc.archive(job.id, DEPLOY_REASON);

      svc.updateStatus(job.id, 'idle');
      expect(svc.get(job.id)?.archivedAt).not.toBeNull();

      svc.updateStatus(job.id, 'completed');
      expect(svc.get(job.id)?.archivedAt).not.toBeNull();
    });

    it('leaves the archive alone while the session is CLOSING (the reaper closes, then archives)', () => {
      const job = createJob(svc);
      svc.updateStatus(job.id, 'completed');
      svc.archive(job.id, DEPLOY_REASON);

      svc.updateStatus(job.id, 'closing');
      expect(svc.get(job.id)?.archivedAt).not.toBeNull();
    });
  });
});
