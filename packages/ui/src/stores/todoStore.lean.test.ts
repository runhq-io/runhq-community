/**
 * The store on a lean hydration: list-shaped rows for what is rendered, an
 * index of everything for counts, bodies fetched on open, settled history and
 * search paged in from the server. What used to arrive as 2.7 MB of full rows
 * on every connect (the dogfood workspace) now arrives as ~0.3 MB.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useTodoStore, selectTodoStatus } from './todoStore';
import type { Todo, TodoIndexEntry } from '@runhq/server-protocol';

const row = (id: string, status: string, over: Partial<Todo> = {}): Todo => ({ id, channelId: 'ch_1', projectId: 'p1', title: id, status, upvotes: 0, sortOrder: 0, isPublished: false, createdAt: 1, updatedAt: 1, type: 'regular', descriptionPreview: `preview ${id}`, ...over } as unknown as Todo);
const idx = (id: string, status: string, channelId = 'ch_1'): TodoIndexEntry => ({ id, channelId, status, isArchived: false, updatedAt: 1 } as TodoIndexEntry);

let api: { get: ReturnType<typeof vi.fn>; listPage: ReturnType<typeof vi.fn> };
beforeEach(() => {
  api = {
    get: vi.fn(async (id: string) => ({ ...row(id, 'pending'), description: `full body of ${id}`, attachments: [], metadata: { k: 1 } })),
    listPage: vi.fn(async () => ({ todos: [row('old_1', 'done'), row('old_2', 'cancelled')], total: 12 })),
  };
  (globalThis as any).window = { server: { todos: api } };
  useTodoStore.getState().clearAll();
});

describe('todoStore — lean hydration', () => {
  it('counts a channel from the index, not from the rows it happens to hold', () => {
    useTodoStore.getState().hydrateTodos([row('a', 'pending'), row('b', 'done')], [idx('a', 'pending'), idx('b', 'done'), idx('c', 'done'), idx('d', 'deployed:x'), idx('e', 'pending', 'ch_2')]);
    expect(useTodoStore.getState().getTodoCountByChannel('ch_1')).toBe(4);
    expect(useTodoStore.getState().getTodoCountByChannel('ch_2')).toBe(1);
    expect(useTodoStore.getState().todos.size).toBe(2);
  });

  /**
   * A settled ticket outlives the slice of history the hydration carries, but
   * its STAGE never stops mattering: a job row, a badge, a filter all ask what
   * became of it. Reading that off the rows alone answers `undefined` for the
   * older ones, which is how a deployed ticket kept being reported as merely
   * merged — the deploy moved the ticket, and the reader was looking at a row
   * that no longer existed.
   */
  it('answers a status for a todo the hydration left as an index entry', () => {
    useTodoStore.getState().hydrateTodos([row('a', 'pending')], [idx('a', 'pending'), idx('shipped', 'deployed:env-prod')]);
    expect(useTodoStore.getState().todos.has('shipped')).toBe(false);
    expect(selectTodoStatus(useTodoStore.getState(), 'shipped')).toBe('deployed:env-prod');
  });

  it('prefers the loaded row over the index entry', () => {
    useTodoStore.getState().hydrateTodos([row('a', 'deployed:env-prod')], [idx('a', 'merged')]);
    expect(selectTodoStatus(useTodoStore.getState(), 'a')).toBe('deployed:env-prod');
  });

  it('follows the index as a promotion arrives for an unloaded todo', () => {
    useTodoStore.getState().hydrateTodos([row('a', 'pending')], [idx('a', 'pending'), idx('shipped', 'merged')]);
    expect(selectTodoStatus(useTodoStore.getState(), 'shipped')).toBe('merged');
    useTodoStore.getState().upsertRows([row('shipped', 'deployed:env-prod')]);
    expect(selectTodoStatus(useTodoStore.getState(), 'shipped')).toBe('deployed:env-prod');
  });

  it('answers null for a todo neither source knows', () => {
    useTodoStore.getState().hydrateTodos([row('a', 'pending')], [idx('a', 'pending')]);
    expect(selectTodoStatus(useTodoStore.getState(), 'nope')).toBeNull();
  });

  it('answers from the rows alone after a full (non-lean) hydration', () => {
    useTodoStore.getState().hydrateTodos([row('a', 'deployed:env-prod')]);
    expect(useTodoStore.getState().todoIndex).toBeNull();
    expect(selectTodoStatus(useTodoStore.getState(), 'a')).toBe('deployed:env-prod');
    expect(selectTodoStatus(useTodoStore.getState(), 'nope')).toBeNull();
  });

  it('without an index (a full hydration), counts the rows as before', () => {
    useTodoStore.getState().hydrateTodos([row('a', 'pending'), row('b', 'done')]);
    expect(useTodoStore.getState().getTodoCountByChannel('ch_1')).toBe(2);
  });

  it('fetches a body once, on request, and keeps it when a later list row arrives without one', async () => {
    useTodoStore.getState().hydrateTodos([row('a', 'pending')], [idx('a', 'pending')]);
    await useTodoStore.getState().ensureTodoBody('a');
    await useTodoStore.getState().ensureTodoBody('a');
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(useTodoStore.getState().todos.get('a')!.description).toBe('full body of a');
    // a paged/list row for the same todo carries no body — the loaded one survives
    useTodoStore.getState().upsertRows([row('a', 'in_progress')]);
    const a = useTodoStore.getState().todos.get('a')!;
    expect(a.status).toBe('in_progress');
    expect(a.description).toBe('full body of a');
    expect(a.metadata).toEqual({ k: 1 });
  });

  it('pages settled history in from the server and remembers how much of it is loaded', async () => {
    useTodoStore.getState().hydrateTodos([row('a', 'pending')], [idx('a', 'pending'), ...Array.from({ length: 12 }, (_, i) => idx(`old_${i}`, 'done'))]);
    const res = await useTodoStore.getState().fetchSettledPage({ channelId: 'ch_1' }, 0);
    expect(api.listPage).toHaveBeenCalledWith({ channelId: 'ch_1', settled: true, limit: expect.any(Number), offset: 0 });
    expect(res.total).toBe(12);
    expect(useTodoStore.getState().todos.has('old_2')).toBe(true);
    expect(useTodoStore.getState().settledLoaded.get('settled:ch_1')).toEqual({ loaded: 2, total: 12 });
  });

  it('searches server-side and answers with the matching ids, merging the rows', async () => {
    api.listPage.mockResolvedValueOnce({ todos: [row('hit_1', 'done'), row('hit_2', 'pending')], total: 2 });
    const ids = await useTodoStore.getState().searchTodos({ channelId: 'ch_1' }, 'widget');
    expect(api.listPage).toHaveBeenCalledWith({ channelId: 'ch_1', q: 'widget', limit: expect.any(Number), offset: 0 });
    expect([...ids].sort()).toEqual(['hit_1', 'hit_2']);
    expect(useTodoStore.getState().todos.has('hit_1')).toBe(true);
  });

  it('keeps the index in step with todo events', () => {
    useTodoStore.getState().hydrateTodos([], [idx('a', 'pending')]);
    useTodoStore.getState().upsertRows([row('b', 'pending')]);
    expect(useTodoStore.getState().getTodoCountByChannel('ch_1')).toBe(2);
    useTodoStore.getState().removeRow('a');
    expect(useTodoStore.getState().getTodoCountByChannel('ch_1')).toBe(1);
  });
});
