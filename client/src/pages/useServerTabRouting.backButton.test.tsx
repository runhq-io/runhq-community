// @vitest-environment jsdom
//
// The phone's Back button (Android Chrome's system Back is a browser Back)
// must step back through the app — job → jobs list, tool → previous tool,
// project → previous project — instead of leaving RunHQ. Every in-app move
// used to rewrite the URL in place (`replace`), so the history held one entry
// and Back left the site.
import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from 'vitest';
import { render, waitFor, cleanup, act } from '@testing-library/react';
import type { ReactNode } from 'react';
import { BrowserRouter } from 'react-router';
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
import { resetJobsViewMemory } from '@/stores/jobsTabMemory';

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

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });

beforeEach(() => {
  serverLayouts.clear();
  resetJobsViewMemory();
  useConnectionStore.setState({ serverId: SERVER } as any);
  useProjectStore.setState({
    projects: new Map([
      ['p_a', { id: 'p_a', name: 'Alpha', sortOrder: 0 } as any],
      ['p_b', { id: 'p_b', name: 'Beta', sortOrder: 1 } as any],
    ]),
    selectedProjectId: null,
  } as any);
  useTabStore.setState({ layouts: {} } as any);
  useJobStore.setState({
    jobs: new Map([
      ['job_a', { id: 'job_a', projectId: 'p_a', name: 'A job' } as any],
      ['job_b', { id: 'job_b', projectId: 'p_b', name: 'B job' } as any],
    ]),
    selectedJobId: null,
  } as any);
  useAgentEntityStore.setState({ selectedAgentEntityId: null } as any);
});

afterEach(() => {
  cleanup();
  nav = undefined;
  window.history.replaceState({}, '', '/');
});


async function back() {
  await act(async () => { window.history.back(); });
  // jsdom delivers popstate asynchronously.
  await settle();
}

async function openJobsListInA() {
  useTabStore.setState({
    layouts: {
      p_a: { selection: { kind: 'tab', tab: 'jobs' } },
      p_b: { selection: { kind: 'tab', tab: 'deploy' } },
    },
  } as any);
  renderShell(`/server/${SERVER}/project/p_a/jobs`);
  await waitFor(() => {
    expect(useProjectStore.getState().selectedProjectId).toBe('p_a');
  });
  await settle();
}

describe('useServerTabRouting — Back steps back through the app', () => {
  it('Back from an open job returns to the jobs list', async () => {
    await openJobsListInA();
    const before = window.history.length;

    // Tap a job in the list.
    await act(async () => { useJobStore.getState().selectJob('job_a'); });
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_a/jobs/job_a`);
    });
    expect(window.history.length).toBe(before + 1);

    // Back moves the address at once; React Router renders the move as a
    // transition, and the stores follow when it commits.
    await back();
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_a/jobs`);
      expect(useJobStore.getState().selectedJobId).toBeNull();
    });

    // Forward reopens it.
    await act(async () => { window.history.forward(); });
    await settle();
    await waitFor(() => {
      expect(useJobStore.getState().selectedJobId).toBe('job_a');
    });
  });

  it('Back after switching tool returns to the previous tool', async () => {
    await openJobsListInA();

    await act(async () => { useTabStore.getState().selectTab('p_a', 'deploy'); });
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_a/deploy`);
    });

    await back();
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_a/jobs`);
      expect(useTabStore.getState().layouts.p_a?.selection).toEqual({ kind: 'tab', tab: 'jobs' });
    });
  });

  it('Back after switching project returns to the previous project', async () => {
    await openJobsListInA();

    await act(async () => { useProjectStore.getState().selectProject('p_b'); });
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_b/deploy`);
    });

    await back();
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_a/jobs`);
      expect(useProjectStore.getState().selectedProjectId).toBe('p_a');
    });
  });

  it('a deep link is canonicalised in place, never leaving an extra Back stop', async () => {
    useTabStore.setState({ layouts: { p_a: { selection: { kind: 'tab', tab: 'deploy' } } } } as any);
    const before = window.history.length;
    renderShell(`/server/${SERVER}/project/p_a`);
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_a/deploy`);
    });
    expect(window.history.length).toBe(before);
  });
});
