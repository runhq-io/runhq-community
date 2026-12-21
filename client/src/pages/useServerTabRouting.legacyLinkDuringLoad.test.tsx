// @vitest-environment jsdom
//
// An old-style `/channel/:cid?todo=<taskId>` link (ticket share-links, "open
// ticket" navigations) is redirected to the Tickets tool with that ticket
// open. One that lands while the project's saved layout is still loading from
// the workspace server must be redirected too, once the load has settled —
// not left on the old address.
import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from 'vitest';
import { render, waitFor, cleanup, act } from '@testing-library/react';
import type { ReactNode } from 'react';
import { BrowserRouter, useNavigate, type NavigateFunction } from 'react-router';
import { useProjectStore, useJobStore, useTabStore, useChannelStore, useConnectionStore } from '@runhq/ui';
import { resetJobsViewMemory } from '@/stores/jobsTabMemory';
import { resetTodoViewMemory } from '@/stores/todoTabMemory';

const SERVER = 'ws_a';
const LAYOUT_READ_MS = 150;

vi.mock('@/api/projectTabLayout', () => ({
  // The workspace server's layout read, as slow as a real round trip.
  getTabLayout: vi.fn(() => new Promise((resolve) => { setTimeout(() => resolve(null), 150); })),
  getAllTabLayouts: vi.fn(async () => null),
  putTabLayout: vi.fn(async () => {}),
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

let navigateFn: NavigateFunction | undefined;

function wrapper({ children }: { children: ReactNode }) {
  return <BrowserRouter>{children}</BrowserRouter>;
}

beforeEach(() => {
  resetJobsViewMemory();
  resetTodoViewMemory();
  useConnectionStore.setState({ serverId: SERVER } as any);
  useProjectStore.setState({
    projects: new Map([['p1', { id: 'p1', name: 'Proj', sortOrder: 0 } as any]]),
    selectedProjectId: 'p1',
  } as any);
  useTabStore.setState({ layouts: {} } as any);
  useJobStore.setState({ jobs: new Map(), selectedJobId: null } as any);
  useChannelStore.setState({
    channels: new Map([['c1', { id: 'c1', projectId: 'p1', type: 'project', name: 'general' } as any]]),
    selectedChannelId: null,
  } as any);
});

afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', '/');
});

describe('useServerTabRouting — a legacy ticket link while the project layout loads', () => {
  it('redirects /channel/:cid?todo= to the Tickets tool once the layout has loaded', async () => {
    window.history.replaceState({}, '', `/server/${SERVER}/project/p1/jobs`);
    const { useServerTabRouting } = await import('./useServerTabRouting');
    const urlSyncRef = { current: false }; // one ref for the hook's lifetime, as ServerPage holds it
    function Harness() {
      useServerTabRouting({ serverId: SERVER, ready: true, urlSyncRef });
      navigateFn = useNavigate();
      return null;
    }
    render(<Harness />, { wrapper });

    // The project's layout read is in flight; the old-style ticket link lands.
    await act(async () => { navigateFn!(`/server/${SERVER}/channel/c1?todo=t1`); });

    await waitFor(
      () => {
        expect(window.location.pathname).toBe(`/server/${SERVER}/project/p1/tickets`);
        expect(new URLSearchParams(window.location.search).get('todo')).toBe('t1');
      },
      { timeout: LAYOUT_READ_MS * 10 },
    );
    expect(useTabStore.getState().layouts['p1']?.selection).toEqual({ kind: 'tab', tab: 'todo' });
  });
});
