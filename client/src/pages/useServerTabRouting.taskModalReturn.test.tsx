// @vitest-environment jsdom
//
// REPRODUCTION: "Job page shows infinite loading bar after closing task modal".
//
// Flow: on the job page (jobs tab, a job selected) the user clicks the job's
// attached task link ("View Task" in JobView), which opens that task in the
// Todo-tab detail modal; closing the modal should return them to the job page.
// This test drives the EXACT navigations the real components issue and renders
// a faithful ServerPage/TabContent gate to observe what screen results.
import { describe, it, expect, beforeEach, afterEach, beforeAll } from 'vitest';
import { render, waitFor, cleanup, act } from '@testing-library/react';
import type { ReactNode } from 'react';
import { BrowserRouter, useNavigate, useSearchParams } from 'react-router';
import {
  useProjectStore,
  useJobStore,
  useTabStore,
  useChannelStore,
  useAgentEntityStore,
  useConnectionStore,
  DEFAULT_TOOL,
} from '@runhq/ui';
import { useServerTabRouting } from './useServerTabRouting';
import { resetJobsViewMemory } from '@/stores/jobsTabMemory';
import { taskModalCloseTarget } from '@/components/taskModalReturn';

const SERVER = 'ws_a';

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
  } catch {}
});

// Captured render-gate output + a navigate handle the test can call.
let screen = '';
let navigateFn: ((to: string, opts?: { replace?: boolean }) => void) | undefined;

/** Faithful mirror of ServerPage's desktop render gate + TabContent's switch. */
function gate(
  selectedProjectId: string | null,
  activeTab: string,
  selectedJobId: string | null,
  todoParam: string | null,
): string {
  if (!selectedProjectId) return 'LOADING'; // ServerPage !selectedProjectId spinner
  if (activeTab === 'jobs') {
    const job = selectedJobId ? useJobStore.getState().jobs.get(selectedJobId) : undefined;
    return job && job.projectId === selectedProjectId ? `JOBVIEW:${selectedJobId}` : 'SELECT-A-JOB';
  }
  if (activeTab === 'todo') return `TODOVIEW:${todoParam ?? ''}`;
  return `TAB:${activeTab}`;
}

function Harness({ urlSyncRef }: { urlSyncRef: { current: boolean } }) {
  useServerTabRouting({ serverId: SERVER, ready: true, urlSyncRef });
  const navigate = useNavigate();
  const [params] = useSearchParams();
  navigateFn = (to, opts) => navigate(to, opts);
  const selectedProjectId = useProjectStore((s) => s.selectedProjectId);
  const selectedJobId = useJobStore((s) => s.selectedJobId);
  const activeTab = useTabStore((s) => {
    const selection = selectedProjectId ? s.layouts[selectedProjectId]?.selection : undefined;
    return selection?.kind === 'tab' ? selection.tab : DEFAULT_TOOL;
  });
  screen = gate(selectedProjectId, activeTab, selectedJobId, params.get('todo'));
  return null;
}

function wrapper({ children }: { children: ReactNode }) {
  return <BrowserRouter>{children}</BrowserRouter>;
}

function renderShell(initialPath: string) {
  window.history.replaceState({}, '', initialPath);
  const urlSyncRef = { current: false };
  render(<Harness urlSyncRef={urlSyncRef} />, { wrapper });
  return urlSyncRef;
}

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });

beforeEach(() => {
  resetJobsViewMemory();
  useConnectionStore.setState({ serverId: SERVER } as any);
  useProjectStore.setState({
    projects: new Map([['p_a', { id: 'p_a', name: 'Alpha', sortOrder: 0 } as any]]),
    selectedProjectId: 'p_a',
  } as any);
  useTabStore.setState({ layouts: { p_a: { selection: { kind: 'tab', tab: 'jobs' } } } } as any);
  useChannelStore.setState({
    channels: new Map([
      ['chan_todo', { id: 'chan_todo', projectId: 'p_a', type: 'todo', name: 'todo', enabledFeatures: [] } as any],
      ['chan_job', { id: 'chan_job', projectId: 'p_a', type: 'agent', name: 'A job', enabledFeatures: ['agent'] } as any],
    ]),
    selectedChannelId: null,
  } as any);
  useJobStore.setState({
    jobs: new Map([
      ['job_a', { id: 'job_a', projectId: 'p_a', name: 'A job', channelId: 'chan_job', todoId: 'task_1' } as any],
    ]),
    selectedJobId: 'job_a',
  } as any);
  useAgentEntityStore.setState({ selectedAgentEntityId: null } as any);
});

afterEach(() => {
  cleanup();
  navigateFn = undefined;
  window.history.replaceState({}, '', '/');
});

describe('REPRO — closing a task modal opened from the job page returns to the job page', () => {
  it('round-trips job → task modal → close → job', async () => {
    const urlSyncRef = renderShell(`/server/${SERVER}/project/p_a/jobs/job_a`);
    await settle();
    expect(screen).toBe('JOBVIEW:job_a');
    // Settled means the cold load's layout read is done too: until it is, the
    // routing hook holds its URL-sync guard, and a navigation committed under
    // the guard is not bridged (a known gap, independent of this flow).
    await waitFor(() => expect(urlSyncRef.current).toBe(false));

    // 1) Click "View Task" (JobView): selectJob(null) + selectChannel + navigate
    //    to the legacy /channel/:cid?todo= URL, now tagged with fromJob.
    await act(async () => {
      useJobStore.getState().selectJob(null);
      useChannelStore.getState().selectChannel('chan_todo');
      navigateFn!(`/server/${SERVER}/channel/chan_todo?todo=task_1&fromJob=job_a`);
    });
    // The bridge lands on the Tickets tool, carrying todo + fromJob. React
    // Router renders a navigation as a transition, so the bridge's redirect
    // commits when that render does: wait for it rather than a fixed delay.
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_a/tickets`);
      expect(screen).toBe('TODOVIEW:task_1');
    });
    expect(new URLSearchParams(window.location.search).get('todo')).toBe('task_1');
    expect(new URLSearchParams(window.location.search).get('fromJob')).toBe('job_a');

    // 2) Close the modal — TodoView's setSelectedTodoId(null) runs exactly this:
    //    when fromJob resolves to a job, return to that job page.
    await act(async () => {
      const target = taskModalCloseTarget(
        window.location.search,
        useConnectionStore.getState().serverId,
        (jobId) => useJobStore.getState().jobs.get(jobId)?.projectId,
      );
      expect(target).not.toBeNull();
      useJobStore.getState().selectJob(target!.jobId);
      useTabStore.getState().selectTab(target!.projectId, 'jobs');
      navigateFn!(target!.path, { replace: true });
    });
    // FIXED: back on the job page in its previous state, no loading/empty surface.
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_a/jobs/job_a`);
      expect(screen).toBe('JOBVIEW:job_a');
    });
  });
});
