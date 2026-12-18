// @vitest-environment jsdom
//
// Regression coverage for "'Sync in a job' opens a completely irrelevant
// project + job".
//
// The post-merge base-sync / resolve-conflicts actions dispatch a coder
// server-side and then open its live chat. They USED to navigate by the bare
// channelId (`/server/:ws/channel/:cid`). When that coder channel wasn't loaded
// in the client store — the common case for a background coder — the legacy
// channel router couldn't resolve its project and fell back to the CURRENT /
// FIRST project, dropping the selection: the user was yanked into an unrelated
// project + job (and, even for the right job, refreshed off the job they were
// viewing).
//
// The fix routes those actions through `onOpenJobById(projectId, jobId)`, which
// navigates on the CANONICAL job route keyed on the ids the dispatch response
// returns — so it lands in the right project every time, no channel-store
// lookup involved. These tests pin that contract.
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
import { useServerTabRouting } from './useServerTabRouting';
import { useServerHomeNav, type ServerHomeNav } from './useServerHomeNav';
import { resetJobsViewMemory } from '@/stores/jobsTabMemory';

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
  resetJobsViewMemory();
  useConnectionStore.setState({ serverId: SERVER } as any);
  useProjectStore.setState({
    projects: new Map([
      ['p_a', { id: 'p_a', name: 'Alpha', sortOrder: 0 } as any],
      ['p_b', { id: 'p_b', name: 'Beta', sortOrder: 1 } as any],
    ]),
    selectedProjectId: null,
  } as any);
  useTabStore.setState({
    layouts: {
      p_a: { selection: { kind: 'tab', tab: 'jobs' } },
      p_b: { selection: { kind: 'tab', tab: 'todo' } },
    },
  } as any);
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

describe('useServerHomeNav.onOpenJobById — canonical coder-dispatch navigation', () => {
  it('opens the dispatched job in ITS project even when the user is in another project', async () => {
    // The user is looking at project B (its todo tab) when a coder is dispatched
    // for a job that lives in project A. The old bare-channel navigation would
    // resolve to the current/first project; onOpenJobById must land squarely on
    // project A's job.
    renderShell(`/server/${SERVER}/project/p_b/todo`);
    await settle();

    await act(async () => { nav!.onOpenJobById('p_a', 'job_a'); });

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_a/jobs/job_a`);
    });
    expect(useProjectStore.getState().selectedProjectId).toBe('p_a');
    expect(useJobStore.getState().selectedJobId).toBe('job_a');
  });

  it('re-opening the job already on screen is a no-op that keeps the user put', async () => {
    // JobView calls onOpenJobById only when the dispatched coder is a DIFFERENT
    // job; syncing the job on screen stays put. Even so, asking to open the job
    // we are already viewing must not bounce us elsewhere.
    renderShell(`/server/${SERVER}/project/p_a/jobs/job_a`);
    await waitFor(() => {
      expect(useJobStore.getState().selectedJobId).toBe('job_a');
    });
    await settle();

    await act(async () => { nav!.onOpenJobById('p_a', 'job_a'); });
    await settle();

    expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_a/jobs/job_a`);
    expect(useJobStore.getState().selectedJobId).toBe('job_a');
  });
});
