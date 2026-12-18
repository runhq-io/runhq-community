// @vitest-environment jsdom
//
// Regression coverage for "switching projects forgets the job view".
//
// The jobs-tab selection (`selectedJobId`) is a single global, but the job
// view the user had open is PER-PROJECT state. The picker's project switch
// (`onOpenProject` → `goProjectTab`) used to clear the selection whenever the
// target project landed on the jobs tab, so:  view a job in A → switch to B →
// return to A  dumped the user on the bare jobs list. The fix introduces a
// session-scoped per-project memory of the last settled jobs view
// (jobsTabMemory) that project entry restores from — and re-scopes the global
// selection on every project entry so project A's job can never leak into
// project B's jobs URL.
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

/** Land on project A's job view via deep-link, as a real session would. */
async function openJobViewInA() {
  serverLayouts.set('p_a', { openTabs: ['jobs', 'deploy'], activeTab: 'jobs' });
  serverLayouts.set('p_b', { openTabs: ['jobs', 'deploy'], activeTab: 'deploy' });
  // Seed the tab store with the same layouts: hydrateTabLayout dedupes per
  // SESSION (module-level set), so tests after the first would otherwise see
  // an empty store and fall back to DEFAULT_TOOL. A warm store is also the
  // realistic state for a picker round-trip.
  useTabStore.setState({
    layouts: {
      p_a: { selection: { kind: 'tab', tab: 'jobs' } },
      p_b: { selection: { kind: 'tab', tab: 'deploy' } },
    },
  } as any);
  renderShell(`/server/${SERVER}/project/p_a/jobs/job_a`);
  await waitFor(() => {
    expect(useJobStore.getState().selectedJobId).toBe('job_a');
  });
  await settle();
}

describe('useServerTabRouting — project switch remembers the per-project job view', () => {
  it('restores the job view after switching to another project and back', async () => {
    await openJobViewInA();

    // Switch to project B (lands on its persisted todo tab) …
    await act(async () => { nav!.onOpenProject('p_b'); });
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_b/deploy`);
    });
    await settle();

    // … and back to A: the job view must be restored.
    await act(async () => { nav!.onOpenProject('p_a'); });
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_a/jobs/job_a`);
    });
    expect(useJobStore.getState().selectedJobId).toBe('job_a');
  });

  it('re-scopes the global selection on entry — A\'s job never leaks into B', async () => {
    await openJobViewInA();

    await act(async () => { nav!.onOpenProject('p_b'); });
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_b/deploy`);
    });
    await settle();

    // The selection must not still point at A's job while we're in B: clicking
    // B's Jobs tab would otherwise canonicalise /project/p_b/jobs/job_a.
    expect(useJobStore.getState().selectedJobId).not.toBe('job_a');
  });

  it('an explicitly closed job view stays closed across a project round-trip', async () => {
    await openJobViewInA();

    // User closes the job view (JobView onClose → selectJob(null)).
    await act(async () => { useJobStore.getState().selectJob(null); });
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_a/jobs`);
    });
    await settle();

    await act(async () => { nav!.onOpenProject('p_b'); });
    await settle();
    await act(async () => { nav!.onOpenProject('p_a'); });
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_a/jobs`);
    });
    expect(useJobStore.getState().selectedJobId).toBeNull();
  });

  it('falls back to the jobs list when the remembered job no longer exists', async () => {
    await openJobViewInA();

    await act(async () => { nav!.onOpenProject('p_b'); });
    await settle();

    // The job is deleted while the user is away.
    await act(async () => {
      const jobs = new Map(useJobStore.getState().jobs);
      jobs.delete('job_a');
      useJobStore.setState({ jobs } as any);
    });

    await act(async () => { nav!.onOpenProject('p_a'); });
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_a/jobs`);
    });
    expect(useJobStore.getState().selectedJobId).toBeNull();
  });
});
