/**
 * Tests for the close-state-machine additions: startClose, finishClose,
 * listByStatus. The point is the atomic transition — concurrent close
 * requests must not both run teardown.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { JobService } from './JobService.js';

const SERVER_ID = 'ws_test_lifecycle';

function createJob(svc: JobService, overrides?: { agentId?: string; projectId?: string }) {
  return svc.create({
    agentId: overrides?.agentId ?? 'ae_test',
    projectId: overrides?.projectId ?? 'project_test',
    name: 'Test Job',
  }, SERVER_ID);
}

describe('JobService close state machine', () => {
  let svc: JobService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new JobService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  describe('startClose', () => {
    it('transitions an idle job to closing and returns it', () => {
      const job = createJob(svc);
      expect(job.status).toBe('idle');

      const closing = svc.startClose(job.id);

      expect(closing).not.toBeNull();
      expect(closing!.status).toBe('closing');
    });

    it('transitions a working job to closing', () => {
      const job = createJob(svc);
      svc.updateStatus(job.id, 'working');

      const closing = svc.startClose(job.id);

      expect(closing).not.toBeNull();
      expect(closing!.status).toBe('closing');
    });

    it('transitions a needs_help job to closing', () => {
      const job = createJob(svc);
      svc.updateStatus(job.id, 'needs_help');

      const closing = svc.startClose(job.id);
      expect(closing!.status).toBe('closing');
    });

    it('transitions a queued job to closing and drops its queue anchor', () => {
      // A job held at the CPU/memory admission door is still the user's to end.
      // Refusing it left End Session failing with "the request failed" until
      // the box freed up and the job started on its own.
      const job = createJob(svc);
      svc.updateStatus(job.id, 'queued', { queuedAt: 123, queuedStart: '{"kind":"k"}' });

      const closing = svc.startClose(job.id);

      expect(closing!.status).toBe('closing');
      expect(closing!.queuedAt).toBeNull();
      // No start descriptor survives, so boot recovery can't resume it.
      expect(svc.getQueuedStart(job.id)).toBeNull();
    });

    it('returns null when the job is already closing', () => {
      const job = createJob(svc);
      const first = svc.startClose(job.id);
      expect(first).not.toBeNull();

      const second = svc.startClose(job.id);
      expect(second).toBeNull();
    });

    it('returns null when the job is already completed', () => {
      const job = createJob(svc);
      svc.close(job.id);

      expect(svc.startClose(job.id)).toBeNull();
    });

    it('returns null when the job does not exist', () => {
      expect(svc.startClose('job_nonexistent')).toBeNull();
    });

    it('serializes concurrent calls so only one wins', async () => {
      // SQLite's per-statement atomicity guarantees one UPDATE wins. We
      // simulate concurrency by firing both calls without awaiting between
      // them; both run synchronously in this thread but the second sees
      // the row already updated.
      const job = createJob(svc);

      const results = [svc.startClose(job.id), svc.startClose(job.id)];
      const won = results.filter(r => r !== null);
      const lost = results.filter(r => r === null);

      expect(won.length).toBe(1);
      expect(lost.length).toBe(1);
      expect(won[0]!.status).toBe('closing');
    });
  });

  describe('finishClose', () => {
    it('transitions closing → completed', () => {
      const job = createJob(svc);
      svc.startClose(job.id);

      const completed = svc.finishClose(job.id);

      expect(completed!.status).toBe('completed');
      expect(completed!.closedAt).not.toBeNull();
    });

    it('is idempotent on already-completed jobs', () => {
      const job = createJob(svc);
      svc.close(job.id);

      const result = svc.finishClose(job.id);
      expect(result!.status).toBe('completed');
    });

    it('returns null for missing jobs', () => {
      expect(svc.finishClose('job_nonexistent')).toBeNull();
    });

    it('writes statusSummary when provided', () => {
      const job = createJob(svc);
      svc.startClose(job.id);
      const completed = svc.finishClose(job.id, 'Done with it');

      expect(completed!.statusSummary).toBe('Done with it');
    });
  });

  describe('settleStaleCompleted (boot)', () => {
    const DAY = 24 * 60 * 60 * 1000;

    it('rests a round the agent finished more than a day ago', () => {
      const job = createJob(svc);
      svc.updateStatus(job.id, 'working');
      svc.updateStatus(job.id, 'completed');

      expect(svc.settleStaleCompleted(SERVER_ID, Date.now() + DAY + 1)).toBe(1);
      expect(svc.get(job.id)!.status).toBe('idle');
    });

    it('leaves a round finished within the day alone', () => {
      const job = createJob(svc);
      svc.updateStatus(job.id, 'working');
      svc.updateStatus(job.id, 'completed');

      expect(svc.settleStaleCompleted(SERVER_ID, Date.now() + DAY - 60_000)).toBe(0);
      expect(svc.get(job.id)!.status).toBe('completed');
    });

    it('never reopens a session a person ended (End session, then a restart a day later)', () => {
      const job = createJob(svc);
      svc.startClose(job.id);
      svc.finishClose(job.id, undefined, { endedByPerson: true });

      expect(svc.settleStaleCompleted(SERVER_ID, Date.now() + DAY + 1)).toBe(0);
      const after = svc.get(job.id)!;
      expect(after.status).toBe('completed');
      expect(after.endedAt).not.toBeNull();
    });
  });

  describe('listByStatus', () => {
    it('returns jobs matching the given status', () => {
      const a = createJob(svc);
      const b = createJob(svc);
      const c = createJob(svc);

      svc.startClose(a.id);
      svc.startClose(b.id);
      // c stays idle

      const closing = svc.listByStatus(SERVER_ID, 'closing');
      const idle = svc.listByStatus(SERVER_ID, 'idle');

      expect(closing.map(j => j.id).sort()).toEqual([a.id, b.id].sort());
      expect(idle.map(j => j.id)).toEqual([c.id]);
    });

    it('scopes by serverId', () => {
      const job = createJob(svc);
      svc.startClose(job.id);

      const otherServer = svc.listByStatus('ws_other_server', 'closing');
      expect(otherServer).toEqual([]);
    });
  });
});
