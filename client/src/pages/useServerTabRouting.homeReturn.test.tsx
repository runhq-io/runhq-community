// @vitest-environment jsdom
//
// Regression coverage for "I was on server A's jobs, clicked Home, clicked A
// again — and got a URL that named nothing".
//
// The rail's "back into the connected server" click lands on the BARE server
// URL (`/server/:id`). While the hub was on screen the project tab store was
// deliberately parked (effect #2 bails on hub paths), so returning must settle
// the URL on the parked selection — the jobs view, selected job included —
// rather than leave a bare path that only canonicalises on the next store
// change.
import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from 'vitest';
import { render, waitFor, cleanup, act } from '@testing-library/react';
import type { ReactNode } from 'react';
import { BrowserRouter, useNavigate } from 'react-router-dom';
import { useProjectStore, useJobStore, useTabStore, useAgentEntityStore, useConnectionStore } from '@runhq/ui';
import { useServerTabRouting } from './useServerTabRouting';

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

let navigateTo: ((path: string) => void) | undefined;

function Harness({ urlSyncRef }: { urlSyncRef: { current: boolean } }) {
  useServerTabRouting({ serverId: SERVER, ready: true, urlSyncRef });
  navigateTo = useNavigate();
  return null;
}

function wrapper({ children }: { children: ReactNode }) {
  return <BrowserRouter>{children}</BrowserRouter>;
}

function renderShell(initialPath: string) {
  window.history.replaceState({}, '', initialPath);
  return render(<Harness urlSyncRef={{ current: false }} />, { wrapper });
}

beforeEach(() => {
  useConnectionStore.setState({ serverId: SERVER } as any);
  useProjectStore.setState({
    projects: new Map([['p_ret', { id: 'p_ret', name: 'Return', sortOrder: 0 } as any]]),
    selectedProjectId: 'p_ret',
  } as any);
  // The user was on the jobs view with a job open when they clicked Home.
  useTabStore.setState({ layouts: { p_ret: { selection: { kind: 'tab', tab: 'jobs' } } } } as any);
  useJobStore.setState({
    jobs: new Map([['j1', { id: 'j1', projectId: 'p_ret' } as any]]),
    selectedJobId: 'j1',
  } as any);
  useAgentEntityStore.setState({ selectedAgentEntityId: null } as any);
});

afterEach(() => {
  cleanup();
  navigateTo = undefined;
  window.history.replaceState({}, '', '/');
});

describe('useServerTabRouting — returning from the Home hub', () => {
  it('settles the bare server URL on the parked jobs view, job included', async () => {
    renderShell(`/server/${SERVER}/home`);
    // On the hub nothing moves: the parked selection must not yank the URL.
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(window.location.pathname).toBe(`/server/${SERVER}/home`);

    // The rail's "back into A" click.
    await act(async () => { navigateTo!(`/server/${SERVER}`); });

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_ret/jobs/j1`);
    });
    // The store is untouched — the URL caught up with it, not the other way round.
    expect(useProjectStore.getState().selectedProjectId).toBe('p_ret');
    expect(useJobStore.getState().selectedJobId).toBe('j1');
  });

  it('leaves a bare server URL alone when no project is selected yet (the seed owns that)', async () => {
    useProjectStore.setState({ selectedProjectId: null } as any);
    renderShell(`/server/${SERVER}`);
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(window.location.pathname).toBe(`/server/${SERVER}`);
  });
});
