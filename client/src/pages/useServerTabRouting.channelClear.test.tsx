// @vitest-environment jsdom
//
// Regression coverage for the "pinned channel layer" wedge on the desktop tab
// shell. ServerPage renders the legacy persistent-channel layer (TodoView /
// agent chat / files) INSTEAD of TabContent whenever `selectedChannelId` is
// set, while the tab strip reads `useTabStore` — so a channel selection that
// lingers after the URL has settled on a canonical project-tab path shadows
// the tab content and freezes it (clicking tabs only writes the tab store).
//
// Repro that motivated this: switching to the SAME server via /home/servers —
// during the reconnect window the legacy auto-select restored a stale todo
// channel, the project got re-seeded afterwards, and the one-way mutual
// exclusion (channel→clears project, never the reverse) left BOTH selected:
// Jobs tab active in the strip, empty TodoView pinned below, tab clicks dead.
//
// The bridge (effect #3) is the desktop shell's URL→store authority, so it
// must treat a lingering channel selection on a canonical project-tab path as
// drift and release it — and the legacy /channel,/todo,/session,/agent
// branches must release it when they drive selections into the tab world.
import { describe, it, expect, beforeEach, afterEach, beforeAll } from 'vitest';
import { renderHook, waitFor, cleanup } from '@testing-library/react';
import type { ReactNode } from 'react';
import { BrowserRouter } from 'react-router-dom';
import {
  useProjectStore,
  useChannelStore,
  useJobStore,
  useTabStore,
  useConnectionStore,
} from '@runhq/ui';
import { useServerTabRouting } from './useServerTabRouting';

const SERVER = 'ws_a';

beforeAll(async () => {
  // @ts-ignore
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  // Store selection writes last-view through the platform storage adapter.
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

function wrapper({ children }: { children: ReactNode }) {
  return <BrowserRouter>{children}</BrowserRouter>;
}

function renderRouting(initialPath: string) {
  window.history.replaceState({}, '', initialPath);
  const urlSyncRef = { current: false };
  return renderHook(
    () => useServerTabRouting({ serverId: SERVER, ready: true, urlSyncRef }),
    { wrapper },
  );
}

beforeEach(() => {
  useConnectionStore.setState({ serverId: SERVER } as any);
  useProjectStore.setState({
    projects: new Map([['p1', { id: 'p1', name: 'Proj', sortOrder: 0 } as any]]),
    selectedProjectId: null,
  } as any);
  useTabStore.setState({ layouts: {} } as any);
  useJobStore.setState({ jobs: new Map(), selectedJobId: null } as any);
  useChannelStore.setState({
    channels: new Map([
      ['chan_todo', { id: 'chan_todo', projectId: 'p1', type: 'todo', name: 'todo' } as any],
    ]),
    selectedChannelId: null,
  } as any);
});

afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', '/');
});

describe('useServerTabRouting — lingering channel selection is released', () => {
  it('clears a stale channel selection on a canonical path even when project/tab/job already match', async () => {
    // The wedge state: project + tab already reconciled (so the old code hit
    // the no-change early return), but a stale channel selection pins the
    // persistent layer over the tab content.
    useProjectStore.setState({ selectedProjectId: 'p1' } as any);
    useTabStore.setState({ layouts: { p1: { selection: { kind: 'tab', tab: 'jobs' } } } } as any);
    useChannelStore.setState({ selectedChannelId: 'chan_todo' } as any);

    renderRouting(`/server/${SERVER}/project/p1/jobs`);

    await waitFor(() => {
      expect(useChannelStore.getState().selectedChannelId).toBeNull();
    });
    // The reconciliation must not disturb the matching selections.
    expect(useProjectStore.getState().selectedProjectId).toBe('p1');
    expect(useTabStore.getState().layouts['p1']?.selection).toEqual({ kind: 'tab', tab: 'jobs' });
  });

  it('clears the channel selection when a canonical deep-link drives selections', async () => {
    useChannelStore.setState({ selectedChannelId: 'chan_todo' } as any);

    renderRouting(`/server/${SERVER}/project/p1/todo`);

    await waitFor(() => {
      expect(useProjectStore.getState().selectedProjectId).toBe('p1');
      expect(useChannelStore.getState().selectedChannelId).toBeNull();
    });
  });

  it('releases the channel after bridging legacy /channel/:cid?todo= (View Task flow)', async () => {
    // JobView's "View Task" selects the channel THEN navigates to the legacy
    // URL; the bridge rewrites to the canonical Todo tab (carrying ?todo=) and
    // the tab now owns the content — the channel selection must not linger.
    useChannelStore.setState({ selectedChannelId: 'chan_todo' } as any);

    renderRouting(`/server/${SERVER}/channel/chan_todo?todo=task_1`);

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p1/tickets`);
      expect(window.location.search).toBe('?todo=task_1');
      expect(useChannelStore.getState().selectedChannelId).toBeNull();
    });
    expect(useProjectStore.getState().selectedProjectId).toBe('p1');
    expect(useTabStore.getState().layouts['p1']?.selection).toEqual({ kind: 'tab', tab: 'todo' });
  });

  it('releases the channel after bridging legacy /session/:jobId', async () => {
    useJobStore.setState({
      jobs: new Map([['job_1', { id: 'job_1', projectId: 'p1' } as any]]),
      selectedJobId: null,
    } as any);
    useChannelStore.setState({ selectedChannelId: 'chan_todo' } as any);

    renderRouting(`/server/${SERVER}/session/job_1`);

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p1/jobs/job_1`);
      expect(useChannelStore.getState().selectedChannelId).toBeNull();
    });
  });
});
