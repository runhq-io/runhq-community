// @vitest-environment jsdom
//
// Regression coverage for "switching tools forgets the open task".
//
// The Todo pane stays mounted across tool switches, but which task it shows
// lives only in the URL's `?todo=` param — and the store→URL effect rewrote
// the URL to the bare tool path on every switch. So open a task → switch to
// Jobs → back to Todo landed on the plain list. todoTabMemory records the
// Todo tab's settled task per project and the routing layer restores it.
import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from 'vitest';
import { render, waitFor, cleanup, act } from '@testing-library/react';
import type { ReactNode } from 'react';
import { BrowserRouter, useNavigate, type NavigateFunction } from 'react-router-dom';
import {
  useProjectStore,
  useJobStore,
  useTabStore,
  useChannelStore,
  useTodoStore,
  useAgentEntityStore,
  useConnectionStore,
} from '@runhq/ui';
import { useServerTabRouting } from './useServerTabRouting';
import { useServerHomeNav, type ServerHomeNav } from './useServerHomeNav';
import { resetJobsViewMemory } from '@/stores/jobsTabMemory';
import { resetTodoViewMemory } from '@/stores/todoTabMemory';

const SERVER = 'ws_a';

vi.mock('@/api/projectTabLayout', () => ({
  getTabLayout: vi.fn(async () => null),
  putTabLayout: vi.fn(async () => null),
}));

beforeAll(async () => {
  // @ts-ignore
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { configurePlatform } = await import('@runhq/ui');
  const mem = new Map<string, string>();
  const storage = {
    get: async (k: string) => mem.get(k) ?? null,
    set: async (k: string, v: string) => { mem.set(k, v); },
    remove: async (k: string) => { mem.delete(k); },
  };
  try {
    configurePlatform({
      storage,
      secureStorage: { ...storage, isSecure: true },
      env: { apiUrl: '', consoleUrl: '', isDev: true },
      navigator: { open: async () => {}, currentUrl: () => '', origin: () => '' },
      timing: { now: () => 0, scheduleFrame: () => ({ cancel: () => {} }) },
    } as any);
  } catch {
    // Already configured by an earlier import in this module graph.
  }
});

let nav: ServerHomeNav | undefined;
let navigateFn: NavigateFunction | undefined;

function Harness({ urlSyncRef }: { urlSyncRef: { current: boolean } }) {
  useServerTabRouting({ serverId: SERVER, ready: true, urlSyncRef });
  nav = useServerHomeNav(SERVER);
  navigateFn = useNavigate();
  return null;
}

function wrapper({ children }: { children: ReactNode }) {
  return <BrowserRouter>{children}</BrowserRouter>;
}

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });

const TODO_PATH = `/server/${SERVER}/project/p_a/tickets`;
const JOBS_PATH = `/server/${SERVER}/project/p_a/jobs`;
const openTask = () => new URLSearchParams(window.location.search).get('todo');

const selectTool = (tab: 'todo' | 'jobs') =>
  act(async () => { useTabStore.getState().selectTab('p_a', tab); });

/** Land on project A's Todo tab with task_1 open, as a real session would. */
async function openTaskInTodoTab() {
  window.history.replaceState({}, '', `${TODO_PATH}?todo=task_1`);
  render(<Harness urlSyncRef={{ current: false }} />, { wrapper });
  await settle();
  expect(window.location.pathname).toBe(TODO_PATH);
  expect(openTask()).toBe('task_1');
}

beforeEach(() => {
  resetJobsViewMemory();
  resetTodoViewMemory();
  useConnectionStore.setState({ serverId: SERVER } as any);
  useProjectStore.setState({
    projects: new Map([['p_a', { id: 'p_a', name: 'Alpha', sortOrder: 0 } as any]]),
    selectedProjectId: 'p_a',
  } as any);
  useTabStore.setState({ layouts: { p_a: { selection: { kind: 'tab', tab: 'todo' } } } } as any);
  useChannelStore.setState({
    channels: new Map([
      ['chan_todo', { id: 'chan_todo', projectId: 'p_a', type: 'todo', name: 'todo', enabledFeatures: [] } as any],
    ]),
    selectedChannelId: null,
  } as any);
  useTodoStore.setState({
    todos: new Map([
      ['task_1', { id: 'task_1', channelId: 'chan_todo', title: 'One' } as any],
      ['task_2', { id: 'task_2', channelId: 'chan_todo', title: 'Two' } as any],
    ]),
  } as any);
  useJobStore.setState({ jobs: new Map(), selectedJobId: null } as any);
  useAgentEntityStore.setState({ selectedAgentEntityId: null } as any);
});

afterEach(() => {
  cleanup();
  nav = undefined;
  navigateFn = undefined;
  window.history.replaceState({}, '', '/');
});

describe('useServerTabRouting — Tickets remembers its open ticket', () => {
  it('reopens the task after switching to Jobs and back', async () => {
    await openTaskInTodoTab();

    await selectTool('jobs');
    await waitFor(() => expect(window.location.pathname).toBe(JOBS_PATH));
    expect(openTask()).toBeNull();

    await selectTool('todo');
    await waitFor(() => expect(window.location.pathname).toBe(TODO_PATH));
    expect(openTask()).toBe('task_1');
  });

  it('remembers a task switched to inside the tab', async () => {
    await openTaskInTodoTab();
    await act(async () => { navigateFn!(`${TODO_PATH}?todo=task_2`, { replace: true }); });
    await settle();

    await selectTool('jobs');
    await waitFor(() => expect(window.location.pathname).toBe(JOBS_PATH));
    await selectTool('todo');
    await waitFor(() => expect(window.location.pathname).toBe(TODO_PATH));
    expect(openTask()).toBe('task_2');
  });

  it('does not reopen a task the user closed', async () => {
    await openTaskInTodoTab();
    await act(async () => { navigateFn!(TODO_PATH, { replace: true }); });
    await settle();

    await selectTool('jobs');
    await waitFor(() => expect(window.location.pathname).toBe(JOBS_PATH));
    await selectTool('todo');
    await waitFor(() => expect(window.location.pathname).toBe(TODO_PATH));
    expect(openTask()).toBeNull();
  });

  it('does not reopen a task that has since been deleted', async () => {
    await openTaskInTodoTab();
    await selectTool('jobs');
    await waitFor(() => expect(window.location.pathname).toBe(JOBS_PATH));

    useTodoStore.setState({ todos: new Map([['task_2', useTodoStore.getState().todos.get('task_2')!]]) } as any);
    await selectTool('todo');
    await waitFor(() => expect(window.location.pathname).toBe(TODO_PATH));
    expect(openTask()).toBeNull();
  });

  it("the Dashboard's ticket click opens that ticket in Tickets, not the remembered one", async () => {
    await openTaskInTodoTab();
    await selectTool('jobs');
    await waitFor(() => expect(window.location.pathname).toBe(JOBS_PATH));

    await act(async () => { nav!.onOpenTodo(useTodoStore.getState().todos.get('task_2')!); });
    await waitFor(() => expect(window.location.search).toBe('?todo=task_2'));
    expect(window.location.pathname).toBe(TODO_PATH);
  });

  it('opens a saved /todo address in Tickets at /tickets, keeping the ticket it named', async () => {
    window.history.replaceState({}, '', `/server/${SERVER}/project/p_a/todo?todo=task_2`);
    render(<Harness urlSyncRef={{ current: false }} />, { wrapper });
    await waitFor(() => expect(window.location.pathname).toBe(TODO_PATH));
    expect(openTask()).toBe('task_2');
  });
});
