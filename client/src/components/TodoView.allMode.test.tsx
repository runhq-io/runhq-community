// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { TodoView } from './TodoView';
import { useTodoStore } from '../stores/todoStore';

// jsdom gives the scroll container zero height, so the real virtualizer would
// render zero rows. Mock it to render every item so list contents are testable.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, getItemKey }: { count: number; getItemKey: (i: number) => unknown }) => ({
    getTotalSize: () => count * 64,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, key: getItemKey(index), start: index * 64 })),
    measureElement: () => {},
  }),
}));

beforeEach(() => {
  // jsdom has no matchMedia; useIsMobile() needs it. Unconditional so a prior
  // test's shim can't leak in.
  (window as any).matchMedia = (query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  });
  (globalThis as any).window.server = {
    todos: { listActivityBatch: vi.fn().mockResolvedValue({}), fetchImageBlob: vi.fn() },
    activityLog: { onCreated: vi.fn().mockReturnValue(() => {}) },
    cloud: { getServerMembers: vi.fn().mockResolvedValue({ success: true, members: [] }) },
  };
  useTodoStore.setState({
    todos: new Map<string, any>([
      ['t1', { id: 't1', channelId: 'c1', title: 'Roadmap task', status: 'pending', upvotes: 2, isArchived: false, isDeleted: false, createdAt: 1, updatedAt: 1 }],
      ['t2', { id: 't2', channelId: 'c2', title: 'Bug task',     status: 'pending', upvotes: 5, isArchived: false, isDeleted: false, createdAt: 2, updatedAt: 2 }],
    ]),
    fetchTodos: vi.fn(),
  } as any);
});

const channels = [
  { id: 'c1', name: 'Roadmap', type: 'todo', projectId: 'p1' },
  { id: 'c2', name: 'Bugs', type: 'todo', projectId: 'p1' },
] as any;

function renderView(activeChannelId: string) {
  return render(
    <MemoryRouter>
      <TodoView channels={channels} activeChannelId={activeChannelId} projectId="p1" />
    </MemoryRouter>,
  );
}

describe('TodoView All mode', () => {
  it('does NOT render the old channel-name header row', () => {
    renderView('all');
    expect(screen.queryByRole('heading', { level: 2 })).toBeNull();
  });
  it('All mode shows todos from every channel', async () => {
    renderView('all');
    expect(await screen.findByText('Roadmap task')).toBeTruthy();
    expect(screen.getByText('Bug task')).toBeTruthy();
  });
  it('single-channel mode shows only that channel\'s todos', async () => {
    renderView('c2');
    expect(await screen.findByText('Bug task')).toBeTruthy();
    expect(screen.queryByText('Roadmap task')).toBeNull();
  });
  it('All mode renders a channel chip on each todo', async () => {
    renderView('all');
    await screen.findByText('Roadmap task');
    // chips use data-testid="todo-channel-chip"; one per rendered row in All mode
    const chips = screen.getAllByTestId('todo-channel-chip');
    expect(chips.length).toBe(2);
    const labels = chips.map((c) => c.textContent);
    expect(labels).toContain('#Roadmap');
    expect(labels).toContain('#Bugs');
  });
});
