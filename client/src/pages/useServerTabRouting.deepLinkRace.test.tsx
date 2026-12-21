// @vitest-environment jsdom
//
// A cold deep link loads the project's saved layout from the workspace server
// before it settles. A tool the member picks while that load is in flight is
// newer than both the saved layout and the address they opened: it must stay.
import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from 'vitest';
import { renderHook, waitFor, cleanup, act } from '@testing-library/react';
import type { ReactNode } from 'react';
import { BrowserRouter } from 'react-router';
import { useProjectStore, useJobStore, useTabStore, useConnectionStore } from '@runhq/ui';

const SERVER = 'ws_a';

let resolveLayout: (wire: unknown) => void = () => {};
vi.mock('@/api/projectTabLayout', () => ({
  getTabLayout: vi.fn(() => new Promise((resolve) => { resolveLayout = resolve; })),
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

const wrapper = ({ children }: { children: ReactNode }) => <BrowserRouter>{children}</BrowserRouter>;

beforeEach(() => {
  useConnectionStore.setState({ serverId: SERVER } as any);
  useProjectStore.setState({
    projects: new Map([
      ['p1', { id: 'p1', name: 'Proj', sortOrder: 0 } as any],
      ['p2', { id: 'p2', name: 'Other', sortOrder: 1 } as any],
    ]),
    selectedProjectId: 'p1',
  } as any);
  useTabStore.setState({ layouts: {} } as any);
  useJobStore.setState({ jobs: new Map(), selectedJobId: null } as any);
});

afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', '/');
});

describe('useServerTabRouting — a cold deep link and the member\'s own choice', () => {
  it('keeps the tool the member picked while the saved layout was loading, over the link and the saved layout', async () => {
    window.history.replaceState({}, '', `/server/${SERVER}/project/p1/jobs`);
    const { useServerTabRouting } = await import('./useServerTabRouting');
    const urlSyncRef = { current: false }; // one ref for the hook's lifetime, as ServerPage holds it
    renderHook(() => useServerTabRouting({ serverId: SERVER, ready: true, urlSyncRef }), { wrapper });

    // The layout load is in flight; the member opens Tickets.
    act(() => { useTabStore.getState().select('p1', { kind: 'tab', tab: 'todo' }); });
    // The saved layout arrives: it was left on Preview.
    await act(async () => { resolveLayout({ openTabs: ['preview'], activeTab: 'preview' }); });

    await waitFor(() => expect(window.location.pathname).toBe(`/server/${SERVER}/project/p1/tickets`));
    expect(useTabStore.getState().layouts['p1']?.selection).toEqual({ kind: 'tab', tab: 'todo' });
  });

  it('keeps a tool picked after the layout settled but before the URL sync resumed', async () => {
    useProjectStore.setState({ selectedProjectId: 'p2' } as any);
    window.history.replaceState({}, '', `/server/${SERVER}/project/p2/tickets`);
    const { useServerTabRouting } = await import('./useServerTabRouting');
    const urlSyncRef = { current: false };
    renderHook(() => useServerTabRouting({ serverId: SERVER, ready: true, urlSyncRef }), { wrapper });

    // The layout arrives and the address is settled; the URL sync resumes on
    // the next task — and the member opens Jobs before it does.
    await act(async () => { resolveLayout(null); });
    expect(window.location.pathname).toBe(`/server/${SERVER}/project/p2/tickets`);
    expect(urlSyncRef.current).toBe(true);
    act(() => { useTabStore.getState().selectTab('p2', 'jobs'); });

    await waitFor(() => expect(window.location.pathname).toBe(`/server/${SERVER}/project/p2/jobs`));
  });

  it('never takes back an address that is not this server\'s while the page is being left', async () => {
    window.history.replaceState({}, '', `/server/${SERVER}/project/p1/tickets`);
    const { useServerTabRouting } = await import('./useServerTabRouting');
    const urlSyncRef = { current: false };
    renderHook(() => useServerTabRouting({ serverId: SERVER, ready: true, urlSyncRef }), { wrapper });
    await waitFor(() => expect(urlSyncRef.current).toBe(false));

    // The member left for the app's root; this render is still the
    // workspace's, and a store change lands in it.
    window.history.pushState({}, '', '/');
    act(() => { useTabStore.getState().selectTab('p1', 'jobs'); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

    expect(window.location.pathname).toBe('/');
  });
});
