// @vitest-environment jsdom
/**
 * REPRO + fix for "clicking my server's square while Home is selected does
 * nothing".
 *
 * Driven end to end through the REAL pieces: the ServerRail square, the rail
 * click hook, `useServerHomeNav` and `useServerTabRouting` — starting on the
 * Home hub URL, exactly where the user was. The only thing stubbed is the tab
 * layout API (no server in a unit test).
 */
import { describe, it, expect, beforeEach, afterEach, beforeAll, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import { BrowserRouter } from 'react-router-dom';
import { useProjectStore, useJobStore, useTabStore, useAgentEntityStore, useConnectionStore } from '@runhq/ui';
import { useServerTabRouting } from '@/pages/useServerTabRouting';
import { useServerHomeNav } from '@/pages/useServerHomeNav';
import { resetJobsViewMemory } from '@/stores/jobsTabMemory';
import { ServerRail } from './ServerRail';
import { useRailServerSelect } from './useRailServerSelect';

const SERVER = 'ws_a';
const HOME = `/server/${SERVER}/home`;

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

const SERVERS = [
  { id: SERVER, name: 'Alpha', status: 'running', memberCount: 1, iconUrl: null, role: 'owner' },
  { id: 'ws_b', name: 'Beta', status: 'running', memberCount: 1, iconUrl: null, role: 'owner' },
];
const noop = () => {};

/** The shell, reduced to the rail and the hooks Layout wires it to. */
function Shell({ isHomeActive }: { isHomeActive: boolean }) {
  useServerTabRouting({ serverId: SERVER, ready: true, urlSyncRef: { current: false } });
  const homeNav = useServerHomeNav(SERVER);
  const onSelectServer = useRailServerSelect({ connectedServerId: SERVER, homeNav });
  return (
    <ServerRail
      servers={SERVERS}
      activeServerId={SERVER}
      unseenCounts={new Map()}
      activity={new Map()}
      isAdmin
      isOwner
      restartingServerId={null}
      homeHref={HOME}
      isHomeActive={isHomeActive}
      onGoHome={noop}
      onSelectServer={onSelectServer}
      onCreateServer={noop}
      onInvite={noop}
      onRestart={noop}
      onLeave={noop}
      onReorder={noop}
    />
  );
}

function renderAt(path: string, isHomeActive: boolean) {
  window.history.replaceState({}, '', path);
  return render(<BrowserRouter><Shell isHomeActive={isHomeActive} /></BrowserRouter>);
}

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });

beforeEach(() => {
  resetJobsViewMemory();
  localStorage.clear();
  useConnectionStore.setState({ serverId: SERVER } as any);
  useProjectStore.setState({
    projects: new Map([['p_a', { id: 'p_a', name: 'Alpha project', sortOrder: 0 } as any]]),
    selectedProjectId: 'p_a',
  } as any);
  // The project's remembered tab is Deploy — that is where "back to my
  // workspace" must land, not on a default.
  useTabStore.setState({ layouts: { p_a: { selection: { kind: 'tab', tab: 'deploy' } } } } as any);
  useJobStore.setState({ jobs: new Map(), selectedJobId: null } as any);
  useAgentEntityStore.setState({ selectedAgentEntityId: null } as any);
});

afterEach(() => {
  cleanup();
  window.history.replaceState({}, '', '/');
});

describe('clicking the connected server on the rail', () => {
  it('REPRO: from Home, returns to that server’s workspace — the project’s remembered tab', async () => {
    renderAt(HOME, true);
    await settle();
    expect(window.location.pathname).toBe(HOME);

    fireEvent.click(screen.getByRole('link', { name: /Alpha/ }));

    await waitFor(() => {
      expect(window.location.pathname).toBe(`/server/${SERVER}/project/p_a/deploy`);
    });
    expect(useProjectStore.getState().selectedProjectId).toBe('p_a');
  });

  it('while its workspace is already on screen, does nothing', async () => {
    const at = `/server/${SERVER}/project/p_a/deploy`;
    renderAt(at, false);
    await settle();
    fireEvent.click(screen.getByRole('link', { name: /Alpha/ }));
    await settle();
    expect(window.location.pathname).toBe(at);
  });

  it('on ANOTHER server still switches to it', async () => {
    renderAt(HOME, true);
    await settle();
    fireEvent.click(screen.getByRole('link', { name: /Beta/ }));
    await waitFor(() => expect(window.location.pathname).toBe('/server/ws_b'));
    expect(localStorage.getItem('last_server_id')).toBe('ws_b');
  });
});
