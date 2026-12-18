// @vitest-environment jsdom
/**
 * Regression test for the server-switch crash (React #185, "Maximum update
 * depth exceeded").
 *
 * ServerPage's persistent channel layer renders `<TodoView channels={[ch]}>`
 * — a NEW array literal on every ServerPage render. TodoView's refetch
 * effect used the `activeIds` ARRAY (derived from that prop) as a dependency,
 * so every parent re-render refired `fetchTodos()`. Each `fetchTodos` call
 * synchronously notifies the todo store, which re-renders ServerPage (it
 * subscribes to the whole store), producing a new `[ch]` identity → effect
 * refires → synchronous infinite loop → React throws #185 and unmounts the
 * app (black screen) when switching servers.
 *
 * The fix keys the refetch effect on the VALUE of the channel set (a joined
 * string), not the array identity: re-rendering with an equal-but-new
 * channels array must NOT refetch.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Channel } from '@runhq/server-protocol';
import { useChannelStore, useTodoStore } from '@runhq/ui';
import { TodoView } from './TodoView';

// jsdom gives the scroll container zero height, so the real virtualizer would
// render zero rows. Mock it to render every item so the list mounts cleanly.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, getItemKey }: { count: number; getItemKey: (i: number) => unknown }) => ({
    getTotalSize: () => count * 64,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, key: getItemKey(index), start: index * 64 })),
    measureElement: () => {},
  }),
}));

const channel = { id: 'c1', name: 'todo', type: 'todo', projectId: 'p1' } as unknown as Channel;

beforeEach(() => {
  (globalThis as any).window.server = {
    todos: { listActivityBatch: vi.fn().mockResolvedValue({}), fetchImageBlob: vi.fn() },
    activityLog: { onCreated: vi.fn().mockReturnValue(() => {}) },
    cloud: { getServerMembers: vi.fn().mockResolvedValue({ success: true, members: [] }) },
  };
  (window as any).matchMedia = (q: string) => ({ matches: false, media: q, onchange: null, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() });
  useChannelStore.setState({ channels: new Map<string, any>([['c1', channel]]) } as any);
});

function renderView(fetchTodos: ReturnType<typeof vi.fn>) {
  useTodoStore.setState({ todos: new Map(), fetchTodos } as any);
  const props = {
    activeChannelId: 'c1' as const,
    projectId: 'p1',
    isAdmin: false,
    onSelectChannel: () => {},
    onSelectJob: () => {},
  };
  const view = render(
    <MemoryRouter>
      <TodoView channels={[channel]} {...props} />
    </MemoryRouter>,
  );
  const rerenderWithFreshArray = () =>
    view.rerender(
      <MemoryRouter>
        {/* Same channel set, NEW array identity — mirrors ServerPage's
            persistent layer passing `channels={[ch]}` inline. */}
        <TodoView channels={[channel]} {...props} />
      </MemoryRouter>,
    );
  return { ...view, rerenderWithFreshArray };
}

describe('TodoView refetch effect', () => {
  it('fetches once on mount', () => {
    const fetchTodos = vi.fn();
    renderView(fetchTodos);
    expect(fetchTodos).toHaveBeenCalledWith({ channelId: 'c1', includeArchived: false, lean: true });
  });

  it('does NOT refetch when re-rendered with an equal-but-new channels array', () => {
    const fetchTodos = vi.fn();
    const { rerenderWithFreshArray } = renderView(fetchTodos);
    const callsAfterMount = fetchTodos.mock.calls.length;

    rerenderWithFreshArray();
    rerenderWithFreshArray();
    rerenderWithFreshArray();

    expect(fetchTodos.mock.calls.length).toBe(callsAfterMount);
  });
});
