/**
 * `list()` at the dogfood workspace's scale: 1,492 canonical tasks from the
 * BE, each merged with its local execution-state row. It backs /api/init (every
 * connect) and every todo list, and it used to re-SELECT each row it had just
 * loaded, per task, to sync a no-op.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { CanonicalTaskExecutionStateService } from './CanonicalTaskExecutionStateService.js';
import { WorkspaceTaskReadService } from './WorkspaceTaskReadService.js';
import type { TaskStore } from '../edition/contracts.js';
import type { CanonicalTask } from '@runhq/server-protocol';
import { ServerEventBus } from '../events/ServerEventBus.js';

const TASKS = 1492;

function task(i: number): CanonicalTask {
  return {
    id: `ct_${i}`, serverId: 'srv_test', title: `Task ${i}`, description: 'x'.repeat(500), status: i % 3 ? 'done' : 'pending',
    visibility: 'private', isPublished: false, workspaceChannelId: `ch_${i % 7}`, workspaceProjectId: 'proj_1',
    upvoteCount: 0, commentsDisabled: false, type: 'regular', createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
    createdByType: 'member', attachments: null, sourceType: 'workspace', moderationStatus: 'approved', metadata: null,
  } as unknown as CanonicalTask;
}

describe('WorkspaceTaskReadService.list at scale', () => {
  let states: CanonicalTaskExecutionStateService;
  let svc: WorkspaceTaskReadService;
  const tasks = Array.from({ length: TASKS }, (_, i) => task(i));

  beforeEach(() => {
    initDb({ path: ':memory:' });
    states = new CanonicalTaskExecutionStateService(getDb());
    for (const t of tasks) states.ensureCanonicalTaskExecutionState(t);
    svc = new WorkspaceTaskReadService({ serverId: 'srv_test' } as any, { listTasks: async () => tasks } as unknown as TaskStore, states);
  });
  afterEach(() => closeDb());

  it('syncs the rows it already loaded without a SELECT per task', async () => {
    const reads = vi.spyOn(states, 'getCanonicalTaskExecutionStateByTodoId');
    const t0 = performance.now();
    const todos = await svc.list({ serverId: 'srv_test' });
    const ms = performance.now() - t0;
    console.log(`[list @ ${TASKS} tasks] ${ms.toFixed(0)} ms, ${reads.mock.calls.length} row re-reads`);
    expect(todos).toHaveLength(TASKS);
    expect(reads).not.toHaveBeenCalled();
  });

  it('announces a stranded row (task gone on the BE, job still active) as deleted once, not on every list', async () => {
    const eventBus = new ServerEventBus();
    const deleted: string[] = [];
    eventBus.on('todo:change', (todo, action) => { if (action === 'deleted') deleted.push(todo.id); });
    const jobService = { getMany: (ids: string[]) => ids.map((id) => ({ id, status: 'working' })) } as any;
    const strandedSvc = new WorkspaceTaskReadService(
      { serverId: 'srv_test' } as any,
      { listTasks: async () => tasks.slice(1) } as unknown as TaskStore,
      states,
      jobService,
      eventBus,
    );
    // The BE no longer returns the first task; its row points at an active job.
    const stranded = states.listCanonicalTaskExecutionStatesByServer('srv_test').find((r) => r.canonicalTaskId === 'ct_0')!;
    states.updateCanonicalTaskExecutionState(stranded.todoId, { jobId: 'job_live' });

    await strandedSvc.list({ serverId: 'srv_test' });
    await strandedSvc.list({ serverId: 'srv_test' });
    await strandedSvc.list({ serverId: 'srv_test' });
    expect(deleted).toEqual([stranded.todoId]);
    // The row is kept while the job is active…
    expect(states.getCanonicalTaskExecutionStateByTodoId(stranded.todoId)).not.toBeNull();
    // …and once the job is gone, the next list drops it (no second announcement needed).
    jobService.getMany = () => [];
    await strandedSvc.list({ serverId: 'srv_test' });
    expect(states.getCanonicalTaskExecutionStateByTodoId(stranded.todoId)).toBeNull();
    expect(deleted).toEqual([stranded.todoId]);
  });

  it('(baseline) the previous per-task re-read, for the record', async () => {
    // Same work the old list() did: sync each row by todoId, which SELECTs it again.
    const reads = vi.spyOn(states, 'getCanonicalTaskExecutionStateByTodoId');
    const rows = states.listCanonicalTaskExecutionStatesByServer('srv_test');
    const byTask = new Map(rows.map((r) => [r.canonicalTaskId, r]));
    const t0 = performance.now();
    for (const t of tasks) states.syncCanonicalTaskExecutionState(byTask.get(t.id)!.todoId, t);
    const ms = performance.now() - t0;
    console.log(`[old sync @ ${TASKS} tasks] ${ms.toFixed(0)} ms, ${reads.mock.calls.length} row re-reads`);
    expect(reads.mock.calls.length).toBe(TASKS);
  });
});
