// @vitest-environment jsdom
/**
 * The Tickets list, end to end over the stores: tabs split a ticket's life,
 * groups say where each one is (and whether an agent is on it, and who filed
 * it), the filter narrows to one person's tickets, and a search finds a
 * ticket in whatever tab it got to.
 */
import { StrictMode } from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useAuthStore, useJobStore, useProjectStore } from '@runhq/ui';
import { TodoView } from './TodoView';
import { useTodoStore } from '../stores/todoStore';

// jsdom gives the scroll container zero height, so the real virtualizer would
// render zero rows. Render every item so list contents are testable.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, getItemKey }: { count: number; getItemKey: (i: number) => unknown }) => ({
    getTotalSize: () => count * 64,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, key: getItemKey(index), start: index * 64 })),
    measureElement: () => {},
  }),
}));

type Over = Record<string, unknown>;
let seq = 0;
const row = (id: string, title: string, over: Over = {}) =>
  [id, {
    id, channelId: 'c1', title, status: 'pending', gitBranch: null, jobId: null,
    upvotes: 0, isArchived: false, isDeleted: false, createdAt: 100 - seq++, updatedAt: 1,
    createdBy: 'u-charm', createdByType: 'member', sourceType: 'native', origin: null,
    ...over,
  }] as const;

beforeEach(() => {
  seq = 0;
  localStorage.clear();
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
  useAuthStore.setState({ user: { id: 'u-me', email: 'me@x', name: 'Me' } } as any);
  useProjectStore.setState({
    projects: new Map([['p1', {
      id: 'p1', name: 'P',
      deployConfig: { environments: [{ id: 'stg', name: 'staging' }, { id: 'prd', name: 'production' }] },
    } as any]]),
  });
  useJobStore.setState({
    jobs: new Map<string, any>([
      ['j-work', { id: 'j-work', status: 'working', archivedAt: null }],
      ['j-help', { id: 'j-help', status: 'needs_help', archivedAt: null }],
    ]),
  });
  useTodoStore.setState({
    todos: new Map<string, any>([
      row('t-wait', 'Waiting one'),
      row('t-mine', 'My own ticket', { createdBy: 'u-me' }),
      row('t-work', 'Being worked on', { status: 'in_progress', jobId: 'j-work' }),
      row('t-help', 'Agent is stuck', { status: 'in_progress', jobId: 'j-help' }),
      row('t-rev', 'PR up on a branch', { status: 'done', gitBranch: 'ticket-rev' }),
      row('t-pub', 'Visitor request', { createdBy: 'v1', createdByName: 'Dana', createdByType: 'external', sourceType: 'widget' }),
      row('t-stg', 'Shipped to staging', { status: 'deployed:stg' }),
      row('t-prd', 'Shipped to production', { status: 'deployed:prd' }),
      row('t-arch', 'Put away', { status: 'cancelled', isArchived: true }),
    ]),
    todoIndex: null,
    settledLoaded: new Map(),
    fetchTodos: vi.fn(),
  } as any);
});

const channels = [{ id: 'c1', name: 'Roadmap', type: 'todo', projectId: 'p1' }] as any;

function renderView() {
  return render(
    <MemoryRouter>
      <TodoView channels={channels} activeChannelId="c1" projectId="p1" isAdmin />
    </MemoryRouter>,
  );
}

/** The list as [group heading → its ticket titles], in screen order. */
function groupsOnScreen(): Array<[string, string[]]> {
  const list = screen.getByTestId('ticket-list');
  const out: Array<[string, string[]]> = [];
  for (const li of Array.from(list.querySelectorAll('li'))) {
    const heading = li.querySelector('[data-testid="ticket-group"]');
    if (heading) { out.push([heading.querySelector('.truncate')!.textContent!, []]); continue; }
    out[out.length - 1]?.[1].push(li.querySelector('[data-testid="todo-row-open"] .truncate')!.textContent!);
  }
  return out;
}

describe('Tickets list', () => {
  it('opens on Open, grouped by where each ticket is', async () => {
    renderView();
    await screen.findByText('Waiting one');
    expect(groupsOnScreen()).toEqual([
      ['Waiting for an agent', ['Waiting one', 'My own ticket', 'Visitor request']],
      ['Agent working', ['Being worked on', 'Agent is stuck']],
      ['In review', ['PR up on a branch']],
    ]);
    const tabs = screen.getByRole('tablist', { name: 'Tickets' });
    expect(within(tabs).getByRole('tab', { name: /Open/ }).textContent).toBe('Open6');
    expect(within(tabs).getByRole('tab', { name: /Closed/ }).textContent).toBe('Closed2');
  });

  it('shows shipped tickets under Closed by the environment they are live on, staging first', async () => {
    renderView();
    await screen.findByText('Waiting one');
    fireEvent.click(screen.getByRole('tab', { name: /Closed/ }));
    expect(groupsOnScreen()).toEqual([
      ['Live on staging', ['Shipped to staging']],
      ['Live on production', ['Shipped to production']],
    ]);
  });

  it('groups by agent with what needs a person first and no agent last', async () => {
    renderView();
    await screen.findByText('Waiting one');
    fireEvent.click(screen.getByRole('button', { name: /^Group by/ }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Agent' }));
    expect(groupsOnScreen().map(([g, items]) => [g, items.length])).toEqual([
      ['Needs you', 1],
      ['Agent working', 1],
      ['No agent', 4],
    ]);
  });

  it('groups by who filed it: you first, colleagues, then each widget reporter by name', async () => {
    useTodoStore.setState((s: any) => ({
      todos: new Map([...s.todos, row('t-pub2', 'Another visitor request', {
        createdBy: 'v2', createdByName: 'Ahn', createdByType: 'external', sourceType: 'widget',
      })]),
    }));
    renderView();
    await screen.findByText('Waiting one');
    fireEvent.click(screen.getByRole('button', { name: /^Group by/ }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Created by' }));
    expect(groupsOnScreen()).toEqual([
      ['You', ['My own ticket']],
      ['Former member', expect.any(Array)],
      ['Ahn', ['Another visitor request']],
      ['Dana', ['Visitor request']],
    ]);
  });

  it('narrows to one widget reporter, or to everyone from the widget', async () => {
    useTodoStore.setState((s: any) => ({
      todos: new Map([...s.todos, row('t-pub2', 'Another visitor request', {
        createdBy: 'v2', createdByName: 'Ahn', createdByType: 'external', sourceType: 'widget',
      })]),
    }));
    renderView();
    await screen.findByText('Waiting one');
    fireEvent.click(screen.getByRole('button', { name: 'Filter and sort tickets' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: /^Dana/ }));
    expect(groupsOnScreen()).toEqual([['Waiting for an agent', ['Visitor request']]]);
    expect(screen.getByTestId('ticket-filter-chips').textContent).toContain('Created by Dana');

    fireEvent.click(screen.getByRole('button', { name: 'Filter and sort tickets' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: /^Public/ }));
    expect(groupsOnScreen()).toEqual([['Waiting for an agent', ['Visitor request', 'Another visitor request']]]);
  });

  it('narrows to one creator from the filter, names it as a chip, and clears it from the chip', async () => {
    renderView();
    await screen.findByText('Waiting one');
    fireEvent.click(screen.getByRole('button', { name: 'Filter and sort tickets' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: /^You/ }));
    expect(groupsOnScreen()).toEqual([['Waiting for an agent', ['My own ticket']]]);
    expect(screen.getByTestId('ticket-filter-chips').textContent).toContain('Created by You');

    fireEvent.click(screen.getByRole('button', { name: 'Clear Created by You' }));
    expect(screen.queryByTestId('ticket-filter-chips')).toBeNull();
    expect(screen.getByText('Waiting one')).toBeTruthy();
  });

  it('narrows to tickets no agent is on', async () => {
    renderView();
    await screen.findByText('Waiting one');
    fireEvent.click(screen.getByRole('button', { name: 'Filter and sort tickets' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'No agent' }));
    expect(screen.queryByText('Being worked on')).toBeNull();
    expect(screen.getByText('PR up on a branch')).toBeTruthy();
  });

  it('finds a ticket by search in whatever tab it got to', async () => {
    renderView();
    await screen.findByText('Waiting one');
    fireEvent.change(screen.getByPlaceholderText('Search tickets'), { target: { value: 'shipped' } });
    expect(screen.getByText('Shipped to staging')).toBeTruthy();
    expect(screen.getByText('Shipped to production')).toBeTruthy();
    expect(screen.queryByText('Waiting one')).toBeNull();
    for (const tab of screen.getAllByRole('tab')) expect(tab.getAttribute('aria-selected')).toBe('false');
  });

  it('saves each choice once, outside the state updater (StrictMode runs updaters twice)', async () => {
    render(
      <StrictMode>
        <MemoryRouter>
          <TodoView channels={channels} activeChannelId="c1" projectId="p1" isAdmin />
        </MemoryRouter>
      </StrictMode>,
    );
    await screen.findByText('Waiting one');
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    try {
      fireEvent.click(screen.getByRole('tab', { name: /Closed/ }));
      const writes = setItem.mock.calls.filter(([key]) => key === 'runhq:tickets:u-me:p1');
      expect(writes).toHaveLength(1);
      expect(JSON.parse(writes[0]![1])).toMatchObject({ view: 'closed' });
    } finally {
      setItem.mockRestore();
    }
  });

  it('builds two choices in a row on each other', async () => {
    renderView();
    await screen.findByText('Waiting one');
    fireEvent.click(screen.getByRole('tab', { name: /Closed/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Group by/ }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'Agent' }));
    expect(JSON.parse(localStorage.getItem('runhq:tickets:u-me:p1')!)).toMatchObject({ view: 'closed', groupBy: 'agent' });
  });

  it('remembers a folded group', async () => {
    const { unmount } = renderView();
    await screen.findByText('Waiting one');
    fireEvent.click(screen.getByText('In review').closest('button')!);
    expect(screen.queryByText('PR up on a branch')).toBeNull();
    unmount();
    renderView();
    await screen.findByText('Waiting one');
    expect(screen.queryByText('PR up on a branch')).toBeNull();
  });
});
