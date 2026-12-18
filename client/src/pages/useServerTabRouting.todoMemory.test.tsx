// @vitest-environment jsdom
//
// "Switching tools forgets the open job" — for a job not started yet.
//
// The Jobs pane stays mounted across tool switches, but which not-started job
// it shows lives only in the URL's `?todo=` param, and the store→URL effect
// rewrites the URL to the bare tool path on every switch. todoTabMemory records
// the settled one per project and the routing layer restores it on return.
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

const JOBS_PATH = `/server/${SERVER}/project/p_a/jobs`;
const PREVIEW_PATH = `/server/${SERVER}/project/p_a/preview`;
const openTask = () => new URLSearchParams(window.location.search).get('todo');

const selectTool = (tab: 'preview' | 'jobs') =>
  act(async () => { useTabStore.getState().selectTab('p_a', tab); });

/** Land on project A's Jobs tool with task_1 open beside the list. */
async function openTaskInJobs() {
  window.history.replaceState({}, '', `${JOBS_PATH}?todo=task_1`);
  // Landed = the hook's mount-time hydrate + deep-link settle has finished
  // (it holds urlSyncRef until then). A fixed sleep raced it under load: a
  // tool switch made before it finishes is overwritten by the deep link.
  const urlSyncRef = { current: false };
  render(<Harness urlSyncRef={urlSyncRef} />, { wrapper });
  await waitFor(() => expect(urlSyncRef.current).toBe(false));
  expect(window.location.pathname).toBe(JOBS_PATH);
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
  useTabStore.setState({ layouts: { p_a: { selection: { kind: 'tab', tab: 'jobs' } } } } as any);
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

describe('useServerTabRouting — Jobs remembers its open not-started job', () => {
  const away = async () => {
    await selectTool('preview');
    await waitFor(() => expect(window.location.pathname).toBe(PREVIEW_PATH));
    expect(openTask()).toBeNull();
  };
  const back = async () => {
    await selectTool('jobs');
    await waitFor(() => expect(window.location.pathname).toBe(JOBS_PATH));
  };

  it('reopens it after switching to another tool and back', async () => {
    await openTaskInJobs();
    await away();
    await back();
    expect(openTask()).toBe('task_1');
  });

  it('remembers one switched to inside the tool', async () => {
    await openTaskInJobs();
    await act(async () => { navigateFn!(`${JOBS_PATH}?todo=task_2`, { replace: true }); });
    await settle();
    await away();
    await back();
    expect(openTask()).toBe('task_2');
  });

  it('does not reopen one the user closed', async () => {
    await openTaskInJobs();
    await act(async () => { navigateFn!(JOBS_PATH, { replace: true }); });
    await settle();
    await away();
    await back();
    expect(openTask()).toBeNull();
  });

  it('does not reopen one that has since been deleted', async () => {
    await openTaskInJobs();
    await away();
    useTodoStore.setState({ todos: new Map([['task_2', useTodoStore.getState().todos.get('task_2')!]]) } as any);
    await back();
    expect(openTask()).toBeNull();
  });
});
