// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useChannelStore, useTodoStore } from '@runhq/ui';
import { TabContent } from './TabContent';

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
  (globalThis as any).window.server = {
    todos: { listActivityBatch: vi.fn().mockResolvedValue({}), fetchImageBlob: vi.fn() },
    activityLog: { onCreated: vi.fn().mockReturnValue(() => {}) },
    cloud: { getServerMembers: vi.fn().mockResolvedValue({ success: true, members: [] }) },
  };
  (window as any).matchMedia = (q: string) => ({ matches: false, media: q, onchange: null, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() });
  useChannelStore.setState({
    channels: new Map<string, any>([
      ['c1', { id: 'c1', name: 'Roadmap', type: 'todo', projectId: 'p1' }],
      ['c2', { id: 'c2', name: 'Bugs', type: 'todo', projectId: 'p1' }],
    ]),
  } as any);
  useTodoStore.setState({
    todos: new Map<string, any>([
      ['t1', { id: 't1', channelId: 'c1', title: 'Roadmap task', status: 'pending', upvotes: 0, isArchived: false, isDeleted: false, createdAt: 1, updatedAt: 1 }],
      ['t2', { id: 't2', channelId: 'c2', title: 'Bug task', status: 'pending', upvotes: 0, isArchived: false, isDeleted: false, createdAt: 2, updatedAt: 2 }],
    ]),
    fetchTodos: vi.fn(),
  } as any);
});

function renderTodoTab() {
  return render(
    <MemoryRouter>
      <TabContent projectId="p1" selection={{ kind: 'tab', tab: 'todo' }} onSelectJob={() => {}} selectedJobId={null} isAdmin={false} />
    </MemoryRouter>,
  );
}

describe('TabContent: the Tickets tab', () => {
  it('lists every channel\'s tickets, each marked with its channel', async () => {
    renderTodoTab();
    expect(await screen.findByText('Roadmap task')).toBeTruthy();
    expect(screen.getByText('Bug task')).toBeTruthy();
    expect(screen.getAllByTestId('todo-channel-chip').map((c) => c.textContent).sort()).toEqual(['#Bugs', '#Roadmap']);
  });

  it('narrows to one channel from the filter, says so as a chip, and widens again from it', async () => {
    renderTodoTab();
    await screen.findByText('Roadmap task');
    fireEvent.click(screen.getByRole('button', { name: 'Filter and sort tickets' }));
    const channelGroup = screen.getByRole('group', { name: 'Channel' });
    fireEvent.click(within(channelGroup).getByRole('menuitemradio', { name: '#Bugs' }));
    expect(await screen.findByText('Bug task')).toBeTruthy();
    expect(screen.queryByText('Roadmap task')).toBeNull();
    expect(screen.getByTestId('ticket-filter-chips').textContent).toContain('#Bugs');

    fireEvent.click(screen.getByRole('button', { name: 'Clear #Bugs' }));
    expect(await screen.findByText('Roadmap task')).toBeTruthy();
  });

  it('offers grouping by channel only where there are channels to tell apart', async () => {
    renderTodoTab();
    await screen.findByText('Roadmap task');
    fireEvent.click(screen.getByRole('button', { name: /^Group by/ }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Channel' }));
    const headings = screen.getAllByTestId('ticket-group').map((h) => h.getAttribute('data-group'));
    expect(headings).toEqual(['channel:c1', 'channel:c2']);
  });
});
