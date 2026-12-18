/**
 * Tests for JobService methods that don't have a dedicated test file.
 *
 * Uses a real in-memory SQLite (same pattern as JobService.archive.test.ts)
 * so the assertions exercise actual DB behaviour.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { initDb, closeDb, getDb } from '../db/index.js';
import { jobs } from '../db/schema.js';
import { JobService } from './JobService.js';

const SERVER_A = 'ws_test_preview_svc_a';
const SERVER_B = 'ws_test_preview_svc_b';

function createJob(svc: JobService, serverId: string) {
  return svc.create({
    agentId: 'ae_test',
    projectId: 'project_test',
    name: 'Test Job',
  }, serverId);
}

describe('queued status (CPU admission queue)', () => {
  let svc: JobService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new JobService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  it('persists status=queued with a queuedAt anchor and clears it on release', () => {
    const job = createJob(svc, SERVER_A);

    const queued = svc.updateStatus(job.id, 'queued', { queuedAt: 1_700_000_000_000 });
    expect(queued!.status).toBe('queued');
    expect(queued!.queuedAt).toBe(1_700_000_000_000);

    // listByStatus surfaces queued jobs (used by boot recovery).
    const stuck = svc.listByStatus(SERVER_A, 'queued');
    expect(stuck.map((j) => j.id)).toContain(job.id);

    // Releasing to 'working' clears the queue anchor.
    const working = svc.updateStatus(job.id, 'working', { queuedAt: null });
    expect(working!.status).toBe('working');
    expect(working!.queuedAt).toBeNull();
    expect(svc.listByStatus(SERVER_A, 'queued')).toHaveLength(0);
  });
});

describe('clearPreviewPortsForServer', () => {
  let svc: JobService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new JobService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  it('nulls previewPort and previewUrl on all jobs for the given serverId', () => {
    const job = createJob(svc, SERVER_A);
    svc.setPreview(job.id, 'http://localhost:3000', 3000);

    expect(svc.get(job.id)!.previewPort).toBe(3000);
    expect(svc.get(job.id)!.previewUrl).toBe('http://localhost:3000');

    svc.clearPreviewPortsForServer(SERVER_A);

    expect(svc.get(job.id)!.previewPort).toBeNull();
    expect(svc.get(job.id)!.previewUrl).toBeNull();
  });

  it('does NOT affect jobs on a different serverId', () => {
    const jobA = createJob(svc, SERVER_A);
    const jobB = createJob(svc, SERVER_B);
    svc.setPreview(jobA.id, 'http://localhost:3000', 3000);
    svc.setPreview(jobB.id, 'http://localhost:4000', 4000);

    svc.clearPreviewPortsForServer(SERVER_A);

    // SERVER_A job is cleared
    expect(svc.get(jobA.id)!.previewPort).toBeNull();
    expect(svc.get(jobA.id)!.previewUrl).toBeNull();

    // SERVER_B job is untouched
    expect(svc.get(jobB.id)!.previewPort).toBe(4000);
    expect(svc.get(jobB.id)!.previewUrl).toBe('http://localhost:4000');
  });

  it('returns the count of rows updated', () => {
    const job1 = createJob(svc, SERVER_A);
    const job2 = createJob(svc, SERVER_A);
    const job3 = createJob(svc, SERVER_B);
    svc.setPreview(job1.id, 'http://localhost:3001', 3001);
    svc.setPreview(job2.id, 'http://localhost:3002', 3002);
    svc.setPreview(job3.id, 'http://localhost:3003', 3003);

    const count = svc.clearPreviewPortsForServer(SERVER_A);

    // Two jobs on SERVER_A were updated
    expect(count).toBe(2);
  });

  it('returns 0 and is safe when no jobs exist for the server', () => {
    const count = svc.clearPreviewPortsForServer('ws_nonexistent');
    expect(count).toBe(0);
  });
});

describe('create — ownerUserId', () => {
  let svc: JobService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new JobService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  it('initialises the owner to the actor userId when provided', () => {
    const job = svc.create(
      { agentId: 'ae_test', projectId: 'project_test', name: 'J' },
      'ws_test',
      'user_alice',
    );
    expect(svc.get(job.id)!.ownerUserId).toBe('user_alice');
  });

  it('defaults ownerUserId to null when no actor is given', () => {
    const job = svc.create(
      { agentId: 'ae_test', projectId: 'project_test', name: 'J' },
      'ws_test',
    );
    expect(svc.get(job.id)!.ownerUserId).toBeNull();
  });

  it('launches every creator in chat unless the creator records terminal', () => {
    // A system creator (cron, workflow, widget, deploy fix) names no mode and no person.
    const system = svc.create({ agentId: 'ae_test', projectId: 'project_test' }, 'ws_test');
    const terminal = svc.create(
      { agentId: 'ae_test', projectId: 'project_test', coderLaunchMode: 'terminal' },
      'ws_test',
    );
    expect(svc.get(system.id)!.coderLaunchMode).toBe('chat');
    expect(svc.get(terminal.id)!.coderLaunchMode).toBe('terminal');
  });
});

describe('setOwner', () => {
  let svc: JobService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new JobService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  it('reassigns the owner to another user', () => {
    const job = svc.create(
      { agentId: 'ae_test', projectId: 'project_test', name: 'J' },
      'ws_test',
      'user_alice',
    );
    const updated = svc.setOwner(job.id, 'user_bob');
    expect(updated!.ownerUserId).toBe('user_bob');
    expect(svc.get(job.id)!.ownerUserId).toBe('user_bob');
  });

  it('unassigns the owner when set to null (dragged to System)', () => {
    const job = svc.create(
      { agentId: 'ae_test', projectId: 'project_test', name: 'J' },
      'ws_test',
      'user_alice',
    );
    const updated = svc.setOwner(job.id, null);
    expect(updated!.ownerUserId).toBeNull();
  });

  it('leaves who started the job alone when the owner is reassigned', () => {
    const job = svc.create(
      { agentId: 'ae_test', projectId: 'project_test', name: 'J' },
      'ws_test',
      'user_alice',
    );
    expect(job.startedByUserId).toBe('user_alice');
    svc.setOwner(job.id, 'user_bob');
    expect(svc.get(job.id)!.startedByUserId).toBe('user_alice');
  });

  it('records no starter for a system-created job', () => {
    const job = svc.create({ agentId: 'ae_test', projectId: 'project_test' }, 'ws_test');
    expect(job.startedByUserId).toBeNull();
  });
});

describe('untrusted flag', () => {
  let svc: JobService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new JobService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  it('persists and reads back the untrusted flag', () => {
    const trusted = svc.create({ projectId: 'p1', agentId: null }, 'srv1');
    expect(trusted.untrusted).toBe(false);
    const widget = svc.create({ projectId: 'p1', agentId: null, untrusted: true }, 'srv1');
    expect(widget.untrusted).toBe(true);
    expect(svc.get(widget.id)!.untrusted).toBe(true);
  });

  it('setUntrusted flips the flag on an existing job', () => {
    const job = svc.create({ projectId: 'p1', agentId: null }, 'srv1');
    expect(job.untrusted).toBe(false);

    const updated = svc.setUntrusted(job.id, true);
    expect(updated!.untrusted).toBe(true);
    expect(svc.get(job.id)!.untrusted).toBe(true);
  });
});

describe('listBackfillCandidatesWithTodo', () => {
  let svc: JobService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new JobService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  it('returns non-archived, non-terminal jobs that have a todoId; excludes completed/closing (those are now classified inline at restoration instead)', () => {
    const active = svc.create({ projectId: 'p1', agentId: null, todoId: 'todo_active' }, 'srv1');
    svc.create({ projectId: 'p1', agentId: null, todoId: 'todo_no_status_change' }, 'srv1'); // stays 'idle', has todo — should be included too
    const noTodo = svc.create({ projectId: 'p1', agentId: null }, 'srv1');
    const completed = svc.create({ projectId: 'p1', agentId: null, todoId: 'todo_completed' }, 'srv1');
    svc.updateStatus(completed.id, 'completed');
    const closing = svc.create({ projectId: 'p1', agentId: null, todoId: 'todo_closing' }, 'srv1');
    svc.updateStatus(closing.id, 'closing');

    const ids = svc.listBackfillCandidatesWithTodo().map((j) => j.id);
    expect(ids).toContain(active.id);
    expect(ids).not.toContain(noTodo.id);
    // Completed and closing jobs are excluded from this narrow background
    // sweep: a completed widget job that gets *resumed* is classified inline
    // in server.ts's restoration loop right before its PTY is recreated, so
    // this candidate set no longer needs to (expensively) cover every status.
    expect(ids).not.toContain(completed.id);
    expect(ids).not.toContain(closing.id);
  });

  it('orders by most-recently-updated first (the ORDER BY that makes the 500-row cost cap meaningful)', () => {
    const older = svc.create({ projectId: 'p1', agentId: null, todoId: 'todo_older' }, 'srv1');
    const newer = svc.create({ projectId: 'p1', agentId: null, todoId: 'todo_newer' }, 'srv1');
    // Force explicit, unambiguous updatedAt values rather than relying on
    // real-clock ordering between two back-to-back `create()` calls.
    const db = getDb();
    db.update(jobs).set({ updatedAt: 1_000 }).where(eq(jobs.id, older.id)).run();
    db.update(jobs).set({ updatedAt: 2_000 }).where(eq(jobs.id, newer.id)).run();

    const ids = svc.listBackfillCandidatesWithTodo().map((j) => j.id);
    expect(ids.indexOf(newer.id)).toBeLessThan(ids.indexOf(older.id));
  });
});
