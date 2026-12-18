// @vitest-environment jsdom
//
// Regression coverage for task-deep-link / notification routing through the
// navbar-shell legacy bridge. A task share-link resolves to the OLD-style
// `/server/:id/channel/:cid?todo=:taskId` URL; the bridge must rewrite it to the
// canonical Todo-tab path WHILE CARRYING THE `?todo=` query through, because
// TodoView derives the open task solely from that query param. Dropping it (the
// bug after the navbar redesign) lands the user on the tab with no task open.
import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from 'vitest';
import { renderHook, waitFor, cleanup, act } from '@testing-library/react';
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
import { useJobReplyStore } from '@runhq/ui';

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
});

afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', '/');
});

describe('useServerTabRouting — task deep-link bridge', () => {
  it('opens Tickets at /tickets for a saved /todo address, keeping the ticket it named', async () => {
    useChannelStore.setState({
      channels: new Map([['chan_x', { id: 'chan_x', projectId: 'p1', type: 'todo', name: 'todo' } as any]]),
    });
    renderRouting(`/server/${SERVER}/project/p1/todo?todo=task-9`);
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p1/tickets`);
    });
    expect(new URLSearchParams(window.location.search).get('todo')).toBe('task-9');
    expect(useTabStore.getState().layouts['p1']?.selection).toEqual({ kind: 'tab', tab: 'todo' });
  });

  it('rewrites /channel/:cid?todo= to the Tickets tool AND keeps ?todo=', async () => {
    useChannelStore.setState({
      channels: new Map([['chan_x', { id: 'chan_x', projectId: 'p1', type: 'todo', name: 'todo' } as any]]),
      selectedChannelId: null,
    } as any);

    renderRouting(`/server/${SERVER}/channel/chan_x?todo=task-123`);

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p1/tickets`);
    });
    // The crux: the task id survives the canonical rewrite.
    expect(window.location.search).toBe('?todo=task-123');
  });

  it('forces the Tickets tool for a ?todo= link even when the channel is a chat channel', async () => {
    useChannelStore.setState({
      channels: new Map([['chan_chat', { id: 'chan_chat', projectId: 'p1', type: 'chat', name: 'general' } as any]]),
      selectedChannelId: null,
    } as any);

    renderRouting(`/server/${SERVER}/channel/chan_chat?todo=task-9`);

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p1/tickets`);
    });
    expect(window.location.search).toBe('?todo=task-9');
  });

  it('rewrites a /todo/:taskId deep-link to the Tickets tool with ?todo=', async () => {
    useChannelStore.setState({
      channels: new Map([['chan_x', { id: 'chan_x', projectId: 'p1', type: 'todo', name: 'todo' } as any]]),
      selectedChannelId: null,
    } as any);
    // The /todo/:id legacy path resolves the project via the todo's channel.
    const { useTodoStore } = await import('@/stores/todoStore');
    useTodoStore.setState({
      todos: new Map([['task-7', { id: 'task-7', channelId: 'chan_x' } as any]]),
    } as any);

    renderRouting(`/server/${SERVER}/todo/task-7`);

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p1/tickets`);
    });
    expect(window.location.search).toBe('?todo=task-7');
  });
});

describe('useServerTabRouting — deep-link vs seeded last-viewed project (the race)', () => {
  it('honours a /channel/:cid?todo= deep-link even when a DIFFERENT project is already seeded on jobs', async () => {
    // ServerPage seeds selectedProjectId from localStorage last-view on a cold
    // load of a legacy deep-link URL. The "on project selected" effect must NOT
    // canonicalise that seeded project (and clobber the deep-link) before the
    // legacy bridge resolves the channel to its real project + Todo tab.
    useProjectStore.setState({
      projects: new Map([
        ['p1', { id: 'p1', name: 'Real', sortOrder: 0 } as any],
        ['p_seed', { id: 'p_seed', name: 'LastViewed', sortOrder: 1 } as any],
      ]),
      selectedProjectId: 'p_seed', // seeded before the bridge runs
    } as any);
    useTabStore.setState({ layouts: { p_seed: { selection: { kind: 'tab', tab: 'jobs' } } } } as any);
    useChannelStore.setState({
      channels: new Map([['chan_x', { id: 'chan_x', projectId: 'p1', type: 'todo', name: 'todo' } as any]]),
      selectedChannelId: null,
    } as any);

    renderRouting(`/server/${SERVER}/channel/chan_x?todo=task-123`);

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p1/tickets`);
    });
    expect(window.location.search).toBe('?todo=task-123');
  });
});

describe('useServerTabRouting — deep-link vs the COLD-OPEN seed flush (store→URL clobber)', () => {
  it('does not let the store→URL sync canonicalise away a legacy deep-link seeded before ready', async () => {
    // The real cold-open sequence differs from the test above in one crucial
    // way: the hook mounts with ready=false (WS still connecting), THEN
    // ServerPage's connect handler seeds selectedProjectId (a zustand update —
    // its own render flush), and only in a LATER flush does ready become true.
    // The store→URL effect is NOT gated on ready, so on the seed flush it gets
    // a clean shot at replacing the legacy `/channel/:cid?todo=` URL with the
    // seeded project's jobs tab — destroying the deep-link before the bridge
    // (which IS gated on ready) ever runs.
    useProjectStore.setState({
      projects: new Map([
        ['p1', { id: 'p1', name: 'Real', sortOrder: 0 } as any],
        ['p_seed', { id: 'p_seed', name: 'LastViewed', sortOrder: 1 } as any],
      ]),
      selectedProjectId: null,
    } as any);
    useTabStore.setState({ layouts: { p_seed: { selection: { kind: 'tab', tab: 'jobs' } } } } as any);
    useChannelStore.setState({
      channels: new Map([['chan_x', { id: 'chan_x', projectId: 'p1', type: 'todo', name: 'todo' } as any]]),
      selectedChannelId: null,
    } as any);

    window.history.replaceState({}, '', `/server/${SERVER}/channel/chan_x?todo=task-123`);
    const urlSyncRef = { current: false };
    const { rerender } = renderHook(
      ({ ready }: { ready: boolean }) => useServerTabRouting({ serverId: SERVER, ready, urlSyncRef }),
      { wrapper, initialProps: { ready: false } },
    );

    // Connect handler seeds the last-viewed project while the URL is still the
    // legacy deep-link and ready is still false.
    act(() => {
      useProjectStore.getState().selectProject('p_seed');
    });
    // The seed flush must NOT have replaced the deep-link URL.
    expect(window.location.pathname).toBe(`/server/${SERVER}/channel/chan_x`);
    expect(window.location.search).toBe('?todo=task-123');

    // Hydration completes → the bridge resolves the deep-link to its real
    // project's Todo tab, query intact.
    rerender({ ready: true });
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p1/tickets`);
    });
    expect(window.location.search).toBe('?todo=task-123');
  });
});

describe('useServerTabRouting — job notification bridge', () => {
  it('rewrites a legacy /session/:jobId notification target to the canonical jobs path', async () => {
    useJobStore.setState({
      jobs: new Map([['job1', { id: 'job1', projectId: 'p1' } as any]]),
      selectedJobId: null,
    } as any);

    renderRouting(`/server/${SERVER}/session/job1`);

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p1/jobs/job1`);
    });
  });

  it('opens /session/:jobId for a job the list never held (archived) — fetched by id, then canonical', async () => {
    // List hydration excludes archived jobs, so a projectless link to one (the
    // RunHQ app opening a job it only knows by id) finds nothing in the store.
    const get = vi.fn(async (id: string) => (id === 'job_arch' ? { id, projectId: 'p1', updatedAt: 1 } : null));
    (window as any).server = { jobs: { get } };
    try {
      renderRouting(`/server/${SERVER}/session/job_arch`);

      await waitFor(() => {
        expect(window.location.pathname).toBe(`/server/${SERVER}/project/p1/jobs/job_arch`);
      });
      expect(get).toHaveBeenCalledWith('job_arch');
      expect(useJobStore.getState().selectedJobId).toBe('job_arch');
      expect(useProjectStore.getState().selectedProjectId).toBe('p1');
    } finally {
      delete (window as any).server;
    }
  });
});

describe('useServerTabRouting — a job link carrying ?reply= (the app\'s notification "Answer")', () => {
  beforeEach(() => useJobReplyStore.setState({ replies: {} }));

  it('hands the text to the job and removes it from the URL without a history entry', async () => {
    useJobStore.setState({ jobs: new Map([['job1', { id: 'job1', projectId: 'p1' } as any]]), selectedJobId: null } as any);
    const before = window.history.length;
    renderRouting(`/server/${SERVER}/project/p1/jobs/job1?reply=${encodeURIComponent('Yes, go ahead')}&keep=1`);

    await waitFor(() => expect(window.location.search).toBe('?keep=1'));
    expect(window.location.pathname).toBe(`/server/${SERVER}/project/p1/jobs/job1`);
    expect(useJobReplyStore.getState().replies).toEqual({ job1: 'Yes, go ahead' });
    expect(window.history.length).toBe(before);
  });

  it('keeps ?reply= through the project-less /session/:jobId redirect', async () => {
    useJobStore.setState({ jobs: new Map([['job1', { id: 'job1', projectId: 'p1' } as any]]), selectedJobId: null } as any);
    renderRouting(`/server/${SERVER}/session/job1?reply=on%20my%20way`);

    await waitFor(() => expect(window.location.pathname).toBe(`/server/${SERVER}/project/p1/jobs/job1`));
    await waitFor(() => expect(window.location.search).toBe(''));
    expect(useJobReplyStore.getState().replies).toEqual({ job1: 'on my way' });
  });

  it('ignores ?reply= on a path that names no job', async () => {
    renderRouting(`/server/${SERVER}/project/p1/todo?reply=nope`);
    await new Promise((r) => setTimeout(r, 20));
    expect(useJobReplyStore.getState().replies).toEqual({});
  });
});
