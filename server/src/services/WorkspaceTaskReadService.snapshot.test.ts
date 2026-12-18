/**
 * The client-facing task read serves the last BE answer at once and
 * refreshes behind it.
 *
 * `/api/init` — every connect, every server switch — waited on the BE's
 * workspace-tasks round trip: 0.9–3.5 s for 3 MB on the dogfood workspace,
 * the whole time-to-first-byte of a 5 MB response once the local work had
 * been cut to ~30 ms. Nothing in that answer changes between two connects
 * often enough to justify the wait: the canonical tasks are cached per read
 * key; a read served from the cache re-fetches in the background when the
 * cache is older than a few seconds, and what changed on the BE reaches
 * every client as the same todo:* events a local edit produces. Local
 * execution state (job, assignee, pin, order) is merged live on every read,
 * never cached. A local mutation (any todo:change this service did not emit)
 * invalidates, so a client that just wrote and re-lists never reads its own
 * write back stale. `list()` stays the authoritative, always-fresh read.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { CanonicalTaskExecutionStateService } from './CanonicalTaskExecutionStateService.js';
import { WorkspaceTaskReadService } from './WorkspaceTaskReadService.js';
import type { TaskStore } from '../edition/contracts.js';
import { ServerEventBus } from '../events/ServerEventBus.js';
import type { CanonicalTask, Todo } from '@runhq/server-protocol';

function task(i: number, over: Partial<CanonicalTask> = {}): CanonicalTask {
  return {
    id: `ct_${i}`, serverId: 'srv', title: `Task ${i}`, description: null, status: 'pending',
    visibility: 'private', isPublished: false, workspaceChannelId: 'ch_1', workspaceProjectId: 'proj_1',
    upvoteCount: 0, commentsDisabled: false, type: 'regular', createdAt: new Date(1000 + i).toISOString(), updatedAt: new Date(1000 + i).toISOString(),
    createdByType: 'member', attachments: null, sourceType: 'workspace', moderationStatus: 'approved', metadata: null, ...over,
  } as unknown as CanonicalTask;
}

/** A BE whose answer we control and whose calls we count; each call resolves when released. */
function fakeBe(initial: CanonicalTask[]) {
  let answer = initial;
  const calls: Array<() => void> = [];
  const api = {
    listTasks: vi.fn(() => new Promise<CanonicalTask[]>((resolve) => { calls.push(() => resolve(answer)); })),
  };
  return { api, calls, release: () => { const c = calls.shift(); c?.(); }, releaseAll: () => { while (calls.length) calls.shift()!(); }, set: (t: CanonicalTask[]) => { answer = t; } };
}

describe('WorkspaceTaskReadService.listForClients', () => {
  let states: CanonicalTaskExecutionStateService;
  let svc: WorkspaceTaskReadService;
  let be: ReturnType<typeof fakeBe>;
  let eventBus: ServerEventBus;
  let events: Array<[string, string]>;
  const tasks = [task(1), task(2), task(3)];
  const F = { serverId: 'srv', userId: 'u1' };

  beforeEach(() => {
    vi.useFakeTimers();
    initDb({ path: ':memory:' });
    states = new CanonicalTaskExecutionStateService(getDb());
    eventBus = new ServerEventBus();
    events = [];
    eventBus.on('todo:change', (todo: Todo, action: string) => events.push([action, todo.canonicalTaskId ?? todo.id]));
    be = fakeBe(tasks);
    svc = new WorkspaceTaskReadService({ serverId: 'srv' } as any, be.api as unknown as TaskStore, states, undefined, eventBus);
  });
  afterEach(() => { closeDb(); vi.useRealTimers(); });

  it('the first read waits for the BE; the next one is answered from the cache with no BE call', async () => {
    const first = svc.listForClients(F);
    expect(be.api.listTasks).toHaveBeenCalledTimes(1);
    be.release();
    expect((await first).map((t) => t.canonicalTaskId)).toEqual(['ct_1', 'ct_2', 'ct_3']);
    const second = await svc.listForClients(F);
    expect(second.map((t) => t.title)).toEqual(['Task 1', 'Task 2', 'Task 3']);
    expect(be.api.listTasks).toHaveBeenCalledTimes(1);
  });

  it('concurrent first reads share one BE call', async () => {
    const [a, b] = [svc.listForClients(F), svc.listForClients(F)];
    expect(be.api.listTasks).toHaveBeenCalledTimes(1);
    be.release();
    expect((await a).length).toBe(3);
    expect((await b).length).toBe(3);
  });

  it('a read served from an ageing cache refreshes behind it, and what changed on the BE becomes todo events', async () => {
    const first = svc.listForClients(F); be.release(); await first;
    vi.advanceTimersByTime(10_000);
    be.set([task(1, { title: 'Task 1 (renamed)', updatedAt: new Date(5000).toISOString() }), task(2), task(4)]); // ct_3 gone, ct_4 new
    const stale = await svc.listForClients(F);
    expect(stale.map((t) => t.title)).toEqual(['Task 1', 'Task 2', 'Task 3']); // answered at once, from the cache
    expect(be.api.listTasks).toHaveBeenCalledTimes(2); // …and the refresh is in flight
    be.release();
    await vi.waitFor(() => expect(events.length).toBeGreaterThanOrEqual(3));
    expect(events).toEqual(expect.arrayContaining([['updated', 'ct_1'], ['created', 'ct_4'], ['deleted', 'ct_3']]));
    expect(events).toHaveLength(3); // ct_2 did not change: no event
    const fresh = await svc.listForClients(F);
    expect(fresh.map((t) => t.title)).toEqual(['Task 1 (renamed)', 'Task 2', 'Task 4']);
  });

  it('local execution state is merged live, never cached', async () => {
    const first = svc.listForClients(F); be.release(); await first;
    const row = states.listCanonicalTaskExecutionStatesByServer('srv').find((r) => r.canonicalTaskId === 'ct_2')!;
    states.updateCanonicalTaskExecutionState(row.todoId, { isPinned: true, jobId: 'job_9' });
    const again = await svc.listForClients(F);
    expect(again.find((t) => t.canonicalTaskId === 'ct_2')).toMatchObject({ isPinned: true, jobId: 'job_9' });
    expect(be.api.listTasks).toHaveBeenCalledTimes(1);
  });

  it('a local mutation invalidates: the next read waits for the BE again', async () => {
    const first = svc.listForClients(F); be.release(); await first;
    // What a route does after it wrote through to the BE: announce the todo.
    eventBus.emit('todo:change', (await first)[0], 'updated');
    const next = svc.listForClients(F);
    expect(be.api.listTasks).toHaveBeenCalledTimes(2);
    be.release(); await next;
  });

  it('different read keys (viewer, filters) are cached apart', async () => {
    const a = svc.listForClients(F); be.release(); await a;
    const b = svc.listForClients({ ...F, userId: 'u2' });
    expect(be.api.listTasks).toHaveBeenCalledTimes(2);
    be.release(); await b;
    const c = svc.listForClients({ serverId: 'srv', userId: 'u1', includeArchived: true });
    expect(be.api.listTasks).toHaveBeenCalledTimes(3);
    be.release(); await c;
  });

  // Ticket e0100018: starting a job on one ticket made every other ticket's
  // count tick down to 0 and come back. Job creation reads its task through
  // getFromSnapshotOrRemote, which merged that ONE task as if it were the BE's
  // whole answer for the server — so every other local row was "missing on the
  // BE": announced todo:deleted to every client and, unless a live job held it,
  // its execution state (job, branch, assignee, pin, order) dropped.
  it('getFromSnapshotOrRemote reads one task without touching any other', async () => {
    const first = svc.listForClients(F); be.release(); await first;
    const row = states.listCanonicalTaskExecutionStatesByServer('srv').find((r) => r.canonicalTaskId === 'ct_3')!;
    states.updateCanonicalTaskExecutionState(row.todoId, { isPinned: true });
    states.setGitBranchByTodoId(row.todoId, 'ticket-3');
    events.length = 0;

    const one = await svc.getFromSnapshotOrRemote('ct_2', 'u1');

    expect(one).toMatchObject({ canonicalTaskId: 'ct_2', title: 'Task 2' });
    expect(be.api.listTasks).toHaveBeenCalledTimes(1); // answered from the snapshot
    expect(events).toEqual([]);
    expect(states.listCanonicalTaskExecutionStatesByServer('srv').map((r) => r.canonicalTaskId).sort()).toEqual(['ct_1', 'ct_2', 'ct_3']);
    expect(states.getCanonicalTaskExecutionState(row.todoId)).toMatchObject({ isPinned: true, gitBranch: 'ticket-3' });
  });

  it('list() stays authoritative — it always asks the BE — and its answer refreshes the cache', async () => {
    const first = svc.listForClients(F); be.release(); await first;
    be.set([task(1), task(2), task(3), task(5)]);
    const auth = svc.list(F);
    expect(be.api.listTasks).toHaveBeenCalledTimes(2);
    be.release();
    expect((await auth).map((t) => t.canonicalTaskId)).toContain('ct_5');
    expect((await svc.listForClients(F)).map((t) => t.canonicalTaskId)).toContain('ct_5');
    expect(be.api.listTasks).toHaveBeenCalledTimes(2);
  });
});
