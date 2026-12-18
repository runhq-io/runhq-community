// @vitest-environment jsdom
//
// A chat room is a DOCK destination, not a page.
//
// Chat rooms were pane selections for a while (`/project/:pid/chat/:cid`
// replaced the workspace with the room). Now a room opens in the chat dock
// beside the project's tool, so the routing contract is:
//
//   - `/project/:pid/chat/:cid` opens the dock on the room, settles the
//     project on its remembered tool, and rewrites the URL to that tool's
//     canonical path (the deep link is not canonical);
//   - a tool selection still releases a lingering channel-layer selection —
//     the wedge that motivated the original unconditional clear;
//   - legacy `/channel/:cid` opens the dock on the room, except for `?todo=`,
//     which must keep behaving exactly as it always has.
import { describe, it, expect, beforeEach, afterEach, beforeAll } from 'vitest';
import { renderHook, waitFor, cleanup, act } from '@testing-library/react';
import type { ReactNode } from 'react';
import { BrowserRouter } from 'react-router-dom';
import {
  useProjectStore,
  useChannelStore,
  useChatDockStore,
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

function renderAt(initialPath: string) {
  window.history.replaceState({}, '', initialPath);
  const urlSyncRef = { current: false };
  return renderHook(
    () => useServerTabRouting({ serverId: SERVER, ready: true, urlSyncRef }),
    { wrapper },
  );
}

function seedChannel(channel: { id: string; projectId: string; type: string; name: string }) {
  useChannelStore.setState({
    channels: new Map([[channel.id, { enabledFeatures: [], ...channel } as any]]),
    selectedChannelId: null,
  } as any);
}

/** Let the effects' `setTimeout(0)` urlSyncRef releases and re-runs drain. */
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

beforeEach(() => {
  useConnectionStore.setState({ serverId: SERVER } as any);
  useProjectStore.setState({
    projects: new Map([['p1', { id: 'p1', name: 'Proj', sortOrder: 0 } as any]]),
    selectedProjectId: null,
  } as any);
  useTabStore.setState({ layouts: {} } as any);
  useJobStore.setState({ jobs: new Map(), selectedJobId: null } as any);
  useChannelStore.setState({ channels: new Map(), selectedChannelId: null } as any);
  useChatDockStore.getState().clearAll();
});

afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', '/');
});

describe('useServerTabRouting — a chat room opens in the dock', () => {
  it('deep-links /project/:pid/chat/:cid to the dock and settles on the remembered tool', async () => {
    seedChannel({ id: 'c1', projectId: 'p1', type: 'chat', name: 'general' });
    useTabStore.getState().hydrate('p1', { selection: { kind: 'tab', tab: 'deploy' } });

    renderAt(`/server/${SERVER}/project/p1/chat/c1`);

    await waitFor(() => {
      expect(useChatDockStore.getState()).toMatchObject({ open: true, view: { kind: 'channel', channelId: 'c1' } });
    });
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p1/deploy`);
    });
    await settle();
    // The room is the dock's, never the channel layer's: nothing may pin
    // itself over the tool underneath.
    expect(useTabStore.getState().getLayout('p1').selection).toEqual({ kind: 'tab', tab: 'deploy' });
    expect(useChannelStore.getState().selectedChannelId).toBeNull();
  });

  it('opens the dock on a chat deep link even when the project is already settled', async () => {
    seedChannel({ id: 'c1', projectId: 'p1', type: 'chat', name: 'general' });

    const { unmount } = renderAt(`/server/${SERVER}/project/p1/jobs`);
    await waitFor(() => {
      expect(useProjectStore.getState().selectedProjectId).toBe('p1');
    });
    await settle();
    expect(useChatDockStore.getState().open).toBe(false);
    unmount();

    renderAt(`/server/${SERVER}/project/p1/chat/c1`);
    await waitFor(() => {
      expect(useChatDockStore.getState()).toMatchObject({ open: true, view: { kind: 'channel', channelId: 'c1' } });
    });
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p1/jobs`);
    });
  });

  it('still clears a lingering channel-layer selection when a TAB is selected', async () => {
    seedChannel({ id: 'c1', projectId: 'p1', type: 'chat', name: 'general' });

    renderAt(`/server/${SERVER}/project/p1/jobs`);
    await waitFor(() => {
      expect(useProjectStore.getState().selectedProjectId).toBe('p1');
    });
    await settle();
    act(() => { useChannelStore.getState().selectChannel('c1'); });

    act(() => { useTabStore.getState().selectTab('p1', 'deploy'); });

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p1/deploy`);
    });
    await settle();
    expect(useChannelStore.getState().selectedChannelId).toBeNull();
  });

  it('opens the legacy /channel/:cid in the dock over the remembered tool instead of dumping it on Jobs', async () => {
    seedChannel({ id: 'c1', projectId: 'p1', type: 'chat', name: 'general' });
    useTabStore.getState().hydrate('p1', { selection: { kind: 'tab', tab: 'commits' } });

    renderAt(`/server/${SERVER}/channel/c1`);

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p1/commits`);
    });
    await settle();
    expect(useChatDockStore.getState()).toMatchObject({ open: true, view: { kind: 'channel', channelId: 'c1' } });
    expect(useChannelStore.getState().selectedChannelId).toBeNull();
  });

  // A bare `/chat` URL (from when Chat was briefly a tab) names nothing:
  // the project settles on its tool, the sidebar is left alone.
  it('settles a bare /chat URL on the project\'s tool without touching the sidebar', async () => {
    renderAt(`/server/${SERVER}/project/p1/chat`);
    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p1/overview`);
    });
    expect(useChatDockStore.getState().open).toBe(false);
  });

  it('keeps sending a legacy /channel/:cid?todo=X to the Tickets tool, dock untouched', async () => {
    seedChannel({ id: 'c1', projectId: 'p1', type: 'todo', name: 'Todo' });

    renderAt(`/server/${SERVER}/channel/c1?todo=t1`);

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p1/tickets`);
    });
    expect(window.location.search).toBe('?todo=t1');
    await settle();
    // The Todo tab owns the content, so the channel selection is released as
    // it always was — this arm is deliberately unchanged.
    expect(useChannelStore.getState().selectedChannelId).toBeNull();
    expect(useChatDockStore.getState().open).toBe(false);
  });
});
