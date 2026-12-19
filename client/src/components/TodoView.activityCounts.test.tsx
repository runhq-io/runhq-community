// @vitest-environment jsdom
/**
 * The Todo list's activity/comment counts are read once per task, not once per
 * change to the list.
 *
 * Regression: a cloud API crash loop. The counts effect sent
 * EVERY active task id to `POST /api/todos/batch-activity` whenever the set of
 * ids changed (a task created, archived, a channel added to "All"), and each of
 * those ids cost the cloud a task + comments + activity read. A counted task's
 * badge is kept current by the live activityLog listener, so only new ids are
 * read; big lists go in chunks the workspace server accepts (≤500).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { Channel } from '@runhq/server-protocol';
import { useChannelStore, useTodoStore } from '@runhq/ui';
import { TodoView } from './TodoView';

// Like the real virtualizer, renders only a screenful of rows: the counts are
// read for every listed task, not for the rows on screen, and rendering all
// 1201 rows in jsdom took ~14 s on its own.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, getItemKey }: { count: number; getItemKey: (i: number) => unknown }) => ({
    getTotalSize: () => count * 64,
    getVirtualItems: () =>
      Array.from({ length: Math.min(count, 20) }, (_, index) => ({ index, key: getItemKey(index), start: index * 64 })),
    measureElement: () => {},
  }),
}));

const channel = { id: 'c1', name: 'todo', type: 'todo', projectId: 'p1' } as unknown as Channel;

function todo(id: string) {
  return {
    id, channelId: 'c1', projectId: 'p1', title: id, status: 'pending', isArchived: false, isDeleted: false,
    sortOrder: 0, createdAt: 1, updatedAt: 1, upvotes: 0, attachments: [],
  };
}

let listActivityBatch: ReturnType<typeof vi.fn>;

beforeEach(() => {
  listActivityBatch = vi.fn(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, [{ type: 'comment' }]])));
  (globalThis as any).window.server = {
    todos: { listActivityBatch, fetchImageBlob: vi.fn() },
    activityLog: { onCreated: vi.fn().mockReturnValue(() => {}) },
    cloud: { getServerMembers: vi.fn().mockResolvedValue({ success: true, members: [] }) },
  };
  (window as any).matchMedia = (q: string) => ({ matches: false, media: q, onchange: null, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() });
  useChannelStore.setState({ channels: new Map<string, any>([['c1', channel]]) } as any);
});

function setTodos(ids: string[]) {
  useTodoStore.setState({ todos: new Map(ids.map((id) => [id, todo(id)])), fetchTodos: vi.fn() } as any);
}

function renderView() {
  return render(
    <MemoryRouter>
      <TodoView channels={[channel]} activeChannelId="c1" projectId="p1" isAdmin={false} onSelectChannel={() => {}} onSelectJob={() => {}} />
    </MemoryRouter>,
  );
}

describe('TodoView activity counts', () => {
  it('reads a newly listed task alone, not the whole list again', async () => {
    setTodos(['t1', 't2']);
    renderView();
    await waitFor(() => expect(listActivityBatch).toHaveBeenCalledTimes(1));
    expect([...listActivityBatch.mock.calls[0][0]].sort()).toEqual(['t1', 't2']);

    await act(async () => { setTodos(['t1', 't2', 't3']); });
    await waitFor(() => expect(listActivityBatch).toHaveBeenCalledTimes(2));
    expect(listActivityBatch.mock.calls[1][0]).toEqual(['t3']);

    // A task leaving the list reads nothing.
    await act(async () => { setTodos(['t1', 't3']); });
    await new Promise((r) => setTimeout(r, 20));
    expect(listActivityBatch).toHaveBeenCalledTimes(2);
  });

  it('splits a list longer than the server cap into batches of at most 500', async () => {
    setTodos(Array.from({ length: 1201 }, (_, i) => `t${i}`));
    renderView();
    await waitFor(() => expect(listActivityBatch).toHaveBeenCalledTimes(3));
    expect(listActivityBatch.mock.calls.map((c) => c[0].length)).toEqual([500, 500, 201]);
  });
});
