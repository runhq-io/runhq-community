// @vitest-environment jsdom
/**
 * The phone's Back button (Android Chrome's system Back is a browser Back)
 * must close an open ticket, not leave RunHQ: opening a ticket used to rewrite
 * `?todo=` in place, so the history never held the list to go back to.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, fireEvent, render } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { MemoryRouter, useNavigate, type NavigateFunction } from 'react-router-dom';
import type { Channel } from '@runhq/server-protocol';
import { useChannelStore, useConnectionStore, useTodoStore } from '@runhq/ui';
import { PaneVisibleContext } from './navbar/paneVisibility';
import { TodoView } from './TodoView';

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, getItemKey }: { count: number; getItemKey: (i: number) => unknown }) => ({
    getTotalSize: () => count * 64,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, key: getItemKey(index), start: index * 64 })),
    measureElement: () => {},
  }),
}));

// The detail panel loads the task's activity when it mounts; count mounts.
const panelMounts = vi.fn();
vi.mock('./TodoDetailPanel', () => ({
  TodoDetailPanel: ({ todo }: { todo: { id: string } }) => {
    useEffect(() => { panelMounts(todo.id); }, [todo.id]);
    return <div data-testid="detail">{todo.id}</div>;
  },
}));

const SERVER = 'ws';
const TODO = `/server/${SERVER}/project/p1/todo`;
const JOBS = `/server/${SERVER}/project/p1/jobs`;
const channel = { id: 'c1', name: 'todo', type: 'todo', projectId: 'p1' } as unknown as Channel;

let navigate: NavigateFunction;
let setVisible: (v: boolean) => void;

function Shell() {
  const [visible, set] = useState(true);
  setVisible = set;
  navigate = useNavigate();
  return (
    <PaneVisibleContext.Provider value={visible}>
      <TodoView
        channels={[channel]}
        activeChannelId="c1"
        projectId="p1"
        isAdmin={false}
        onSelectChannel={() => {}}
        onSelectJob={() => {}}
      />
    </PaneVisibleContext.Provider>
  );
}

beforeEach(() => {
  panelMounts.mockClear();
  (globalThis as any).window.server = {
    todos: { listActivityBatch: vi.fn().mockResolvedValue({}), fetchImageBlob: vi.fn() },
    activityLog: { onCreated: vi.fn().mockReturnValue(() => {}) },
    cloud: { getServerMembers: vi.fn().mockResolvedValue({ success: true, members: [] }) },
  };
  (window as any).matchMedia = (q: string) => ({ matches: false, media: q, onchange: null, addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn() });
  useConnectionStore.setState({ serverId: SERVER } as any);
  useChannelStore.setState({ channels: new Map<string, any>([['c1', channel]]) } as any);
  useTodoStore.setState({
    todos: new Map([[
      't1',
      { id: 't1', channelId: 'c1', title: 'One', status: 'open', isArchived: false, createdAt: 1, updatedAt: 1, sortOrder: 0 } as any,
    ]]),
    fetchTodos: vi.fn(),
  } as any);
});

describe('TodoView — Back closes an open ticket', () => {
  it('opening a ticket is a history step; Back returns to the list', async () => {
    const view = render(
      <MemoryRouter initialEntries={[TODO]}>
        <Shell />
      </MemoryRouter>,
    );
    expect(view.queryByTestId('detail')).toBeNull();

    await act(async () => { fireEvent.click(view.getByText('One')); });
    expect(view.getByTestId('detail').textContent).toBe('t1');

    await act(async () => { navigate(-1); });
    expect(view.queryByTestId('detail')).toBeNull();
  });
});
