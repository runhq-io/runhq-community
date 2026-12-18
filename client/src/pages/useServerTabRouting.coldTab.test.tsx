// @vitest-environment jsdom
//
// Regression coverage for the "project forgets my tab on first open" bug.
//
// When a project is opened for the FIRST time in a session, its persisted tab
// layout hasn't been fetched yet, so `onOpenProject` used to read the store's
// DEFAULT_TOOL ('jobs'), navigate there, and that eager `/…/jobs` URL was then
// read back by the project-change effect as a deep-link — pinning (and even
// re-saving) 'jobs' over the user's actually-remembered tab once hydration
// resolved. The fix awaits the persisted layout before navigating, so a cold
// open lands on the remembered tab.
import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from 'vitest';
import { render, waitFor, cleanup, act } from '@testing-library/react';
import type { ReactNode } from 'react';
import { BrowserRouter } from 'react-router-dom';
import {
  useProjectStore,
  useJobStore,
  useTabStore,
  useAgentEntityStore,
  useConnectionStore,
} from '@runhq/ui';
import type { PaneLayoutWire } from '@runhq/ui';
import { useServerTabRouting } from './useServerTabRouting';
import { useServerHomeNav, type ServerHomeNav } from './useServerHomeNav';
import { putTabLayout } from '@/api/projectTabLayout';

const SERVER = 'ws_a';

// Persisted layouts the (mocked) workspace server returns, keyed by project id.
const serverLayouts = new Map<string, PaneLayoutWire>();

vi.mock('@/api/projectTabLayout', () => ({
  getTabLayout: vi.fn(async (projectId: string) => serverLayouts.get(projectId) ?? null),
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

function Harness({ urlSyncRef }: { urlSyncRef: { current: boolean } }) {
  useServerTabRouting({ serverId: SERVER, ready: true, urlSyncRef });
  nav = useServerHomeNav(SERVER);
  return null;
}

function wrapper({ children }: { children: ReactNode }) {
  return <BrowserRouter>{children}</BrowserRouter>;
}

function renderShell(initialPath: string) {
  window.history.replaceState({}, '', initialPath);
  const urlSyncRef = { current: false };
  return render(<Harness urlSyncRef={urlSyncRef} />, { wrapper });
}

beforeEach(() => {
  serverLayouts.clear();
  vi.mocked(putTabLayout).mockClear();
  useConnectionStore.setState({ serverId: SERVER } as any);
  useProjectStore.setState({
    projects: new Map([
      ['p_cold', { id: 'p_cold', name: 'Cold', sortOrder: 0 } as any],
      // A second project, because `hydrateTabLayout` hydrates each project at
      // most once per session (module-level, so it outlives this reset) — a
      // test that reuses p_cold would silently skip hydration.
      ['p_link', { id: 'p_link', name: 'Linked', sortOrder: 1 } as any],
    ]),
    selectedProjectId: null,
  } as any);
  // Store starts EMPTY — the project has not been hydrated this session (cold).
  useTabStore.setState({ layouts: {} } as any);
  useJobStore.setState({ jobs: new Map(), selectedJobId: null } as any);
  useAgentEntityStore.setState({ selectedAgentEntityId: null } as any);
});

afterEach(() => {
  cleanup();
  nav = undefined;
  window.history.replaceState({}, '', '/');
});

describe('useServerTabRouting — cold-open remembers the persisted tab', () => {
  it('lands on the persisted tab (deploy) when a project is opened for the first time', async () => {
    // The user previously left this project on the Deploy tab; the server has it.
    serverLayouts.set('p_cold', { openTabs: ['jobs', 'deploy', 'preview'], activeTab: 'deploy' });

    renderShell(`/server/${SERVER}/home`);

    // Open the project from the Dashboard / picker — same handler both use.
    await act(async () => {
      nav!.onOpenProject('p_cold');
    });

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_cold/deploy`);
    });
  });

  // A project's TAB-LESS URL (`buildProjectPath`) is its addressable entry point
  // (`/project/:pid`) — it names the project, not a tab, so a cmd+click's new
  // tab lands on whatever tab the user left the project on. Arriving there must
  // therefore NOT read a tab out of the URL: DEFAULT_TOOL ('jobs') would both pin
  // the wrong tab and, through the tab store's saver, PERSIST it over the
  // remembered one.
  it('resolves the tab-less project URL to the remembered tab, without re-saving the layout', async () => {
    serverLayouts.set('p_link', { openTabs: ['jobs', 'deploy', 'preview'], activeTab: 'deploy' });

    renderShell(`/server/${SERVER}/project/p_link`);

    // A cold load: ServerPage seeds the project named by the URL (see
    // seedEntryProject), which is what kicks the routing effects off.
    await act(async () => {
      useProjectStore.getState().selectProject('p_link');
    });

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_link/deploy`);
    });
    expect(useTabStore.getState().layouts.p_link?.selection).toEqual({ kind: 'tab', tab: 'deploy' });

    // Nothing was written back: the layout came FROM the server, and a stray
    // selectTab would have queued a debounced PUT of the guessed tab.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400)); // > the 300ms save debounce
    });
    expect(putTabLayout).not.toHaveBeenCalled();
  });

  // Same URL shape, but arriving while the project's layout is ALREADY known
  // (hydrated earlier this session). Reading a tab out of a tab-less URL here
  // is destructive: it would activate 'jobs' over the remembered tab AND — the
  // tab store saves on every mutation — persist that guess as the new memory.
  it('never overwrites a known layout with the default tab', async () => {
    // Known locally; the server has no layout for it (a first-ever save that
    // hasn't landed, or a failed fetch), so hydration can't restore the memory.
    useTabStore.setState({
      layouts: { p_warm: { selection: { kind: 'tab', tab: 'deploy' } } },
    } as any);
    useProjectStore.setState({
      projects: new Map([['p_warm', { id: 'p_warm', name: 'Warm', sortOrder: 0 } as any]]),
      selectedProjectId: null,
    } as any);

    renderShell(`/server/${SERVER}/project/p_warm`);

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_warm/deploy`);
    });
    expect(useTabStore.getState().layouts.p_warm?.selection).toEqual({ kind: 'tab', tab: 'deploy' });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400)); // > the 300ms save debounce
    });
    expect(putTabLayout).not.toHaveBeenCalled();
  });
});
