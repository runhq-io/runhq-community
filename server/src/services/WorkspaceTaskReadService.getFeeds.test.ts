/**
 * `getFeeds()`: the activity/comment feeds of a whole list in ONE cloud request.
 *
 * Regression for a cloud API crash loop: `POST /api/todos/batch-activity`
 * (the todo list's activity counts, up to 500 tasks) read each task, then its
 * comments and its activity, one task at a time — ~12 cloud queries per task, the
 * task reads all at once. A 500-task batch queued ~2,000 waiters on the cloud's
 * 10-connection pool and the API ran out of memory.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { CanonicalTaskExecutionStateService } from './CanonicalTaskExecutionStateService.js';
import { WorkspaceTaskReadService } from './WorkspaceTaskReadService.js';
import type { TaskStore } from '../edition/contracts.js';
import type { CanonicalTask, CanonicalTaskFeed } from '@runhq/server-protocol';

const TASKS = 500;

function task(i: number): CanonicalTask {
  return {
    id: `ct_${i}`, serverId: 'srv_test', title: `Task ${i}`, description: null, status: 'pending',
    visibility: 'private', isPublished: false, workspaceChannelId: 'ch_1', workspaceProjectId: 'proj_1',
    upvoteCount: 0, commentsDisabled: false, type: 'regular', createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
    createdByType: 'member', attachments: null, sourceType: 'workspace', moderationStatus: 'approved', metadata: null,
  } as unknown as CanonicalTask;
}

describe('WorkspaceTaskReadService.getFeeds', () => {
  let states: CanonicalTaskExecutionStateService;
  let svc: WorkspaceTaskReadService;
  const tasks = Array.from({ length: TASKS }, (_, i) => task(i));
  let api: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    states = new CanonicalTaskExecutionStateService(getDb());
    for (const t of tasks.slice(0, 250)) states.ensureCanonicalTaskExecutionState(t);
    api = {
      getTaskFeeds: vi.fn(async (ids: string[]): Promise<CanonicalTaskFeed[]> =>
        tasks.filter((t) => ids.includes(t.id)).map((t) => ({
          task: t,
          comments: [],
          activity: [{ id: `a_${t.id}`, taskId: t.id, type: 'status_changed', content: null, metadata: null, createdAt: new Date(1).toISOString() } as never],
        }))),
      getTask: vi.fn(),
      listComments: vi.fn(),
      listActivity: vi.fn(),
    };
    svc = new WorkspaceTaskReadService({ serverId: 'srv_test' } as any, api as unknown as TaskStore, states);
  });
  afterEach(() => closeDb());

  it('reads 500 tasks’ feeds in one cloud request, never per task', async () => {
    const todoIds = states.listCanonicalTaskExecutionStatesByServer('srv_test').map((r) => r.todoId);
    // Half asked by local todo id, half by canonical id (no local row yet), as get() accepts both.
    const asked = [...todoIds, ...tasks.slice(250).map((t) => t.id)];
    const feeds = await svc.getFeeds(asked, 'user_1');

    expect(api.getTaskFeeds).toHaveBeenCalledTimes(1);
    expect(api.getTaskFeeds.mock.calls[0][0]).toHaveLength(TASKS);
    expect(api.getTaskFeeds.mock.calls[0][1]).toEqual({ viewerId: 'user_1', viewerType: 'member' });
    expect(api.getTask).not.toHaveBeenCalled();
    expect(api.listComments).not.toHaveBeenCalled();
    expect(api.listActivity).not.toHaveBeenCalled();

    expect(feeds.size).toBe(TASKS);
    const first = feeds.get(todoIds[0])!;
    expect(first.todo.id).toBe(todoIds[0]);
    expect(first.activity).toHaveLength(1);
    // A task with no local row gets one, as get() ensures it.
    expect(states.getCanonicalTaskExecutionStateByCanonicalTaskId('ct_499')).toBeTruthy();
  });

  it('leaves out ids the cloud has no task for', async () => {
    const feeds = await svc.getFeeds(['ct_1', 'ct_gone'], undefined);
    expect([...feeds.keys()]).toEqual(['ct_1']);
    expect(api.getTaskFeeds).toHaveBeenCalledWith(['ct_1', 'ct_gone'], { viewerId: null, viewerType: undefined });
  });
});
