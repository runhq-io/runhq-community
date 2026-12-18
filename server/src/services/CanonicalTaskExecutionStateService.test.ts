/**
 * Storage-layer tests for CanonicalTaskExecutionStateService.
 *
 * The sync method's role is to keep mirror fields (canonicalTaskId, serverId,
 * projectId, channelId) aligned with the canonical task. It must NOT bump
 * `updatedAt` when nothing has changed — otherwise every read inflates every
 * row's updatedAt to "now", which destroys the "Last updated" sort because
 * `mergeCanonicalTaskWithExecutionState` takes Math.max(canonical, exec).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { CanonicalTask } from '@runhq/server-protocol';
import { initDb, closeDb, getDb } from '../db/index.js';
import { CanonicalTaskExecutionStateService } from './CanonicalTaskExecutionStateService.js';

const makeCanonicalTask = (over: Partial<CanonicalTask> & { id: string }): CanonicalTask => ({
  serverId: 'srv_test',
  workspaceProjectId: 'proj_test',
  workspaceChannelId: 'ch_test',
  title: 'test',
  description: null,
  status: 'pending',
  visibility: 'public',
  sourceType: 'native',
  createdByType: 'member',
  createdById: null,
  createdByName: null,
  commentsDisabled: false,
  type: 'regular',
  upvoteCount: 0,
  upvotedByMe: false,
  attachments: null,
  metadata: null,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
  ...over,
}) as CanonicalTask;

describe('CanonicalTaskExecutionStateService.syncCanonicalTaskExecutionState', () => {
  let svc: CanonicalTaskExecutionStateService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new CanonicalTaskExecutionStateService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  it('does not bump updatedAt when no mirror field has changed', async () => {
    const task = makeCanonicalTask({ id: 'task_unchanged' });
    const created = svc.ensureCanonicalTaskExecutionState(task);
    const initialUpdatedAt = created.updatedAt;

    // Wait long enough that any Date.now() call would yield a strictly larger value.
    await new Promise((resolve) => setTimeout(resolve, 5));

    const synced = svc.syncCanonicalTaskExecutionState(created.todoId, task);

    expect(synced).not.toBeNull();
    expect(synced!.updatedAt).toBe(initialUpdatedAt);
  });

  it('bumps updatedAt and persists the new value when a mirror field changes', async () => {
    const task = makeCanonicalTask({ id: 'task_moved' });
    const created = svc.ensureCanonicalTaskExecutionState(task);
    const initialUpdatedAt = created.updatedAt;

    await new Promise((resolve) => setTimeout(resolve, 5));

    const moved = { ...task, workspaceChannelId: 'ch_new' } as CanonicalTask;
    const synced = svc.syncCanonicalTaskExecutionState(created.todoId, moved);

    expect(synced).not.toBeNull();
    expect(synced!.channelId).toBe('ch_new');
    expect(synced!.updatedAt).toBeGreaterThan(initialUpdatedAt);
  });

  it('syncing a row the caller already holds reads nothing when nothing changed, and writes only when it did', async () => {
    const task = makeCanonicalTask({ id: 'task_loaded' });
    const created = svc.ensureCanonicalTaskExecutionState(task);
    const reads = vi.spyOn(svc, 'getCanonicalTaskExecutionStateByTodoId');
    const readsByTask = vi.spyOn(svc, 'getCanonicalTaskExecutionStateByCanonicalTaskId');

    // The list path loads every row once and syncs each against its task: for the
    // unchanged majority (1,492 rows per /api/init on the dogfood workspace) that
    // must not be a SELECT per row.
    const same = svc.syncLoadedCanonicalTaskExecutionState(created, task);
    expect(same).toBe(created);
    expect(reads).not.toHaveBeenCalled();
    expect(readsByTask).not.toHaveBeenCalled();

    await new Promise((resolve) => setTimeout(resolve, 5));
    const moved = { ...task, workspaceChannelId: 'ch_moved' } as CanonicalTask;
    const synced = svc.syncLoadedCanonicalTaskExecutionState(created, moved);
    expect(synced.channelId).toBe('ch_moved');
    expect(synced.updatedAt).toBeGreaterThan(created.updatedAt);
    expect(svc.getCanonicalTaskExecutionStateByTodoId(created.todoId)?.channelId).toBe('ch_moved');
  });

  it('seeds a new row\'s updatedAt with the task\'s own, not the moment this server first saw it', () => {
    // Materializing the local row is not a change to the task. Seeding it with
    // Date.now() made "newest first" (Math.max(canonical, exec)) order tasks
    // by insertion time — ties within one millisecond fell back to list order.
    const older = svc.ensureCanonicalTaskExecutionState(makeCanonicalTask({ id: 'older', updatedAt: new Date(2000).toISOString() }));
    const newer = svc.ensureCanonicalTaskExecutionState(makeCanonicalTask({ id: 'newer', updatedAt: new Date(5000).toISOString() }));
    const epoch = svc.ensureCanonicalTaskExecutionState(makeCanonicalTask({ id: 'epoch', updatedAt: new Date(0).toISOString() }));

    expect(older.updatedAt).toBe(2000);
    expect(newer.updatedAt).toBe(5000);
    expect(epoch.updatedAt).toBe(0);
  });

  it('falls back to now when the task carries no parseable updatedAt', () => {
    vi.useFakeTimers({ now: 42_000 });
    try {
      const row = svc.ensureCanonicalTaskExecutionState(makeCanonicalTask({ id: 'undated', updatedAt: 'not-a-date' }));
      expect(row.updatedAt).toBe(42_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves per-row updatedAt ordering across repeated syncs of unchanged tasks', async () => {
    // Mirrors the real-world bug: WorkspaceTaskReadService.list() syncs every
    // task on every read. If sync bumps updatedAt unconditionally, all rows
    // end up with timestamps in iteration order, destroying the original
    // "last actually updated" ordering used by the client's `updated` sort.
    const taskA = makeCanonicalTask({ id: 'a', updatedAt: new Date(1000).toISOString() });
    const taskB = makeCanonicalTask({ id: 'b', updatedAt: new Date(2000).toISOString() });
    const taskC = makeCanonicalTask({ id: 'c', updatedAt: new Date(3000).toISOString() });

    const a = svc.ensureCanonicalTaskExecutionState(taskA);
    const b = svc.ensureCanonicalTaskExecutionState(taskB);
    const c = svc.ensureCanonicalTaskExecutionState(taskC);

    // c is the most recently updated, so c.updatedAt > b.updatedAt > a.updatedAt.
    expect(c.updatedAt).toBeGreaterThan(b.updatedAt);
    expect(b.updatedAt).toBeGreaterThan(a.updatedAt);

    // Re-sync in reverse iteration order. With the bug, this would reorder the
    // rows' updatedAt so the oldest task becomes newest.
    await new Promise((resolve) => setTimeout(resolve, 2));
    svc.syncCanonicalTaskExecutionState(c.todoId, taskC);
    await new Promise((resolve) => setTimeout(resolve, 2));
    svc.syncCanonicalTaskExecutionState(b.todoId, taskB);
    await new Promise((resolve) => setTimeout(resolve, 2));
    svc.syncCanonicalTaskExecutionState(a.todoId, taskA);

    const afterA = svc.getCanonicalTaskExecutionStateByTodoId(a.todoId)!;
    const afterB = svc.getCanonicalTaskExecutionStateByTodoId(b.todoId)!;
    const afterC = svc.getCanonicalTaskExecutionStateByTodoId(c.todoId)!;

    expect(afterA.updatedAt).toBe(a.updatedAt);
    expect(afterB.updatedAt).toBe(b.updatedAt);
    expect(afterC.updatedAt).toBe(c.updatedAt);
  });
});

describe('CanonicalTaskExecutionStateService — git branch ↔ task', () => {
  let svc: CanonicalTaskExecutionStateService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new CanonicalTaskExecutionStateService(getDb());
  });
  afterEach(() => { closeDb(); });

  it('records a branch on the task and resolves the task back from the branch', () => {
    const created = svc.ensureCanonicalTaskExecutionState(makeCanonicalTask({ id: 'task_branch', serverId: 'srv_test' }));
    svc.setGitBranchByCanonicalTaskId('task_branch', 'ticket-task_bra');
    expect(svc.getTodoIdByBranch('srv_test', 'ticket-task_bra')).toBe(created.todoId);
    expect(svc.getCanonicalTaskExecutionStateByCanonicalTaskId('task_branch')!.gitBranch).toBe('ticket-task_bra');
  });

  it('returns null for an unknown branch or a different server', () => {
    svc.ensureCanonicalTaskExecutionState(makeCanonicalTask({ id: 'task_branch2', serverId: 'srv_test' }));
    svc.setGitBranchByCanonicalTaskId('task_branch2', 'ticket-xyz');
    expect(svc.getTodoIdByBranch('srv_test', 'ticket-none')).toBeNull();
    expect(svc.getTodoIdByBranch('other_srv', 'ticket-xyz')).toBeNull();
  });
});

describe('CanonicalTaskExecutionStateService — start-up branch backfill', () => {
  afterEach(() => { closeDb(); });

  // Rows from before the task-level branch existed only know their branch via
  // the job that ran on it. On start-up the service copies it up, so the branch
  // outlives that job like every newer task's does.
  it('copies a job’s branch onto its task when the task has none, and leaves every other row alone', () => {
    initDb({ path: ':memory:' });
    const db = getDb();
    const now = Date.now();
    const insertJob = (id: string, gitBranch: string | null) => db.run(/*sql*/`
      INSERT INTO jobs (id, server_id, project_id, status, git_branch, created_at, updated_at)
      VALUES ('${id}', 'srv_test', 'proj_test', 'idle', ${gitBranch === null ? 'NULL' : `'${gitBranch}'`}, ${now}, ${now})
    `);
    insertJob('job_legacy', 'session/job_legacy/ticket-legacy');
    insertJob('job_branchless', null);
    insertJob('job_newer', 'ticket-newer');

    const seed = new CanonicalTaskExecutionStateService(db);
    const legacy = seed.ensureCanonicalTaskExecutionState(makeCanonicalTask({ id: 'task_legacy' }));
    const branchless = seed.ensureCanonicalTaskExecutionState(makeCanonicalTask({ id: 'task_branchless' }));
    const newer = seed.ensureCanonicalTaskExecutionState(makeCanonicalTask({ id: 'task_newer' }));
    const jobless = seed.ensureCanonicalTaskExecutionState(makeCanonicalTask({ id: 'task_jobless' }));
    seed.assignCanonicalTask(legacy.todoId, 'agent_test', 'job_legacy');
    seed.assignCanonicalTask(branchless.todoId, 'agent_test', 'job_branchless');
    seed.assignCanonicalTask(newer.todoId, 'agent_test', 'job_newer');
    seed.setGitBranchByCanonicalTaskId('task_newer', 'ticket-newer');
    const before = seed.getCanonicalTaskExecutionStateByTodoId(newer.todoId)!;

    const svc = new CanonicalTaskExecutionStateService(db); // a boot

    expect(svc.getCanonicalTaskExecutionStateByTodoId(legacy.todoId)!.gitBranch).toBe('session/job_legacy/ticket-legacy');
    expect(svc.getCanonicalTaskExecutionStateByTodoId(branchless.todoId)!.gitBranch).toBeNull();
    expect(svc.getCanonicalTaskExecutionStateByTodoId(jobless.todoId)!.gitBranch).toBeNull();
    expect(svc.getCanonicalTaskExecutionStateByTodoId(newer.todoId)).toEqual(before);
  });
});

describe('CanonicalTaskExecutionStateService — deploy anchor', () => {
  let svc: CanonicalTaskExecutionStateService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new CanonicalTaskExecutionStateService(getDb());
  });
  afterEach(() => { closeDb(); });

  it('markDeployed stamps deployedAt and is set-once (earliest wins)', () => {
    const created = svc.ensureCanonicalTaskExecutionState(makeCanonicalTask({ id: 'task_dep' }));
    expect(svc.getCanonicalTaskExecutionStateByTodoId(created.todoId)!.deployedAt).toBeNull();

    svc.markDeployed(created.todoId, 1000);
    expect(svc.getCanonicalTaskExecutionStateByTodoId(created.todoId)!.deployedAt).toBe(1000);

    // Re-promotion (e.g. staging→prod) must NOT reset the clock.
    svc.markDeployed(created.todoId, 5000);
    expect(svc.getCanonicalTaskExecutionStateByTodoId(created.todoId)!.deployedAt).toBe(1000);
  });

  it('clearDeployed resets the anchor so a re-deploy can re-stamp', () => {
    const created = svc.ensureCanonicalTaskExecutionState(makeCanonicalTask({ id: 'task_dep2' }));
    svc.markDeployed(created.todoId, 1000);
    svc.clearDeployed(created.todoId);
    expect(svc.getCanonicalTaskExecutionStateByTodoId(created.todoId)!.deployedAt).toBeNull();

    svc.markDeployed(created.todoId, 7000);
    expect(svc.getCanonicalTaskExecutionStateByTodoId(created.todoId)!.deployedAt).toBe(7000);
  });

  it('markDeployed is a no-op when no state row exists', () => {
    expect(() => svc.markDeployed('nonexistent', 1000)).not.toThrow();
    expect(svc.getCanonicalTaskExecutionStateByTodoId('nonexistent')).toBeNull();
  });
});
