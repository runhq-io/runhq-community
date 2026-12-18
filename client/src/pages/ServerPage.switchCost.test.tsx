// @vitest-environment jsdom
/**
 * What opening a workspace costs, and what the page must not repeat.
 *
 * Live events: ServerPage draws the whole workspace, so whatever re-renders it
 * re-renders everything on screen. It read about a dozen stores whole — `useJobStore()`
 * for its actions — and zustand re-renders a whole-store reader on EVERY
 * write: each streamed agent event, presence ping and job update re-drew the
 * entire app while the person was clicking or typing. The page reads its
 * actions without subscribing and subscribes to the state it shows, so a write
 * it does not show leaves it alone.
 *
 * (A later visit's session reuse: ServerPage.switchCost.cloud.test.tsx.)
 */
import React from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => {} },
  Trans: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/lib/env', async (importOriginal) => ({ ...(await importOriginal<object>()), API_URL: 'http://api.test' }));
vi.mock('@/components/Layout', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('@/lib/serverApi', () => ({ serverApi: {}, connectToServer: vi.fn() }));

// The workspace tree, standing in for everything ServerPage draws: `renders`
// counts how often the page handed it a new render.
const renders = { count: 0 };
vi.mock('@/components/navbar/TabContent', () => ({
  TabContent: ({ projectId }: { projectId: string }) => {
    renders.count += 1;
    return <span>tab-content:{projectId}</span>;
  },
}));

import {
  useAppStore,
  useAuthStore,
  useChannelStore,
  useConnectionStore,
  useProjectStore,
  useAgentEntityStore,
  useAgentStore,
  useTodoStore,
  useJobStore,
  usePresenceStore,
} from '@runhq/ui';
import { useSingleServerStore } from '@runhq/ui/edition/singleServer';
import { ServerPage } from './ServerPage';

const SERVER_ID = 'srv1';
const SERVER_URL = 'https://ws.test';

const PROJECT = {
  id: 'p_initech',
  serverId: SERVER_ID,
  name: 'Initech Main',
  icon: null,
  color: null,
  startingFolder: '/app/data/home',
  tabs: [],
  sortOrder: 0,
  createdAt: 0,
  updatedAt: 0,
};

const noop = () => {};


/** What `window.server.init()` answers; reassigned per test to degrade a refresh. */
let initImpl: () => Promise<unknown> = async () => ({});

beforeAll(async () => {
  // The stores read remembered selections through the platform storage adapter.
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
    } as never);
  } catch {
    // Already configured by an earlier import in this module graph.
  }
});

/**
 * A `window.server` whose every path resolves to something harmless, with
 * specific paths overridden. Subscription helpers (`onFoo`) must return an
 * unsubscribe function; everything else resolves to an empty list.
 */
function deepServerStub(overrides: Record<string, unknown>, path = ''): any {
  return new Proxy(function () {} as unknown as object, {
    get(_t, prop: string | symbol) {
      if (typeof prop !== 'string') return undefined;
      const next = path ? `${path}.${prop}` : prop;
      if (next in overrides) return overrides[next];
      return deepServerStub(overrides, next);
    },
    apply() {
      const leaf = path.split('.').pop() ?? '';
      if (/^(on|subscribe)[A-Z]/.test(leaf)) return noop;
      return Promise.resolve([]);
    },
  });
}

/** Drives a real route change, the way the sidebar's server switcher does. */
let goToServer: ((id: string) => void) | null = null;
function Navigator() {
  const navigate = useNavigate();
  goToServer = (id: string) => navigate(`/server/${id}`);
  return null;
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[`/server/${SERVER_ID}`]}>
      <Navigator />
      <Routes>
        <Route path="/server/:serverId/*" element={<ServerPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  renders.count = 0;
  // jsdom has no matchMedia; useIsMobile calls it on mount. Desktop viewport.
  vi.stubGlobal(
    'matchMedia',
    (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: noop,
      removeEventListener: noop,
      addListener: noop,
      removeListener: noop,
      dispatchEvent: () => false,
    }),
  );
  useAuthStore.setState({ token: 'tok', user: { id: 'u1', email: 'a@b.c', name: 'A' } } as never);
  // Nothing connected yet: the default is a cold load, which is what a user
  // opening the app gets. The re-attach suite below overrides this.
  useConnectionStore.setState({
    connected: false, authenticated: false, connecting: false, serverId: null, serverUrl: null,
  } as never);
  useProjectStore.setState({ projects: new Map(), selectedProjectId: null, projectVisits: {} } as never);
  useAgentEntityStore.setState({ entities: new Map() } as never);
  useAgentStore.setState({ agents: new Map() } as never);
  // Community's one server (edition/singleServer): the same workspace, at this page's origin.
  useSingleServerStore.setState({ server: { id: SERVER_ID, name: 'Initech', url: SERVER_URL }, error: null } as never);
  useTodoStore.setState({ todos: new Map(), todoIndex: null } as never);
  useJobStore.setState({ jobs: new Map() } as never);
  useChannelStore.setState({ channels: new Map(), selectedChannelId: null } as never);
  // Load-bearing for the chat-channel suite: the disconnected panel is gated on
  // the home base layer. Stated rather than inherited, so a suite that leaves
  // `currentPage` elsewhere cannot silently disarm that test.
  useAppStore.setState({ currentPage: 'home' } as never);

  // The cloud API: a workspace that is online with a session to hand out.
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/session')) {
      return new Response(JSON.stringify({
        serverSessionToken: 'sess',
        serverUrl: SERVER_URL,
        machineId: 'm1',
        serverName: 'Initech',
        serverStatus: 'online',
      }), { status: 200 });
    }
    if (init?.method === undefined && url.includes(`/api/servers/${SERVER_ID}`)) {
      return new Response(JSON.stringify({
        server: { id: SERVER_ID, name: 'Initech', status: 'online', serverUrl: SERVER_URL, machineId: 'm1' },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  }));

  initImpl = async () => ({ agents: [], categories: [], roles: { roles: [], userRoles: [] }, tanks: [PROJECT] });
  (window as unknown as { server: unknown }).server = deepServerStub({
    init: () => initImpl(),
    // A successful handshake, reported the way the real socket reports one:
    // `connected` only becomes true once auth has succeeded.
    'connection.connect': async () => {
      useConnectionStore.setState({ connected: true, authenticated: true, serverId: SERVER_ID } as never);
      return { success: true };
    },
    'connection.getStatus': async () => ({
      connected: true, authenticated: true, serverId: SERVER_ID, serverUrl: SERVER_URL, userId: 'u1',
    }),
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as { server?: unknown }).server;
});

describe('ServerPage — live events it does not show', () => {
  it('do not re-render the workspace', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByText(`tab-content:${PROJECT.id}`)).toBeTruthy());
    // Let the hydrate pass finish its own writes.
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });

    // An agent streams, someone comes online, a job in another project
    // moves, a ticket and a channel change elsewhere, the socket measures.
    const writes: Array<[string, () => void]> = [
      ['agent stream', () => useAgentStore.setState({ thinkingContent: new Map([['a1', 'thinking…']]) } as never)],
      ['presence', () => usePresenceStore.setState({ users: [{ userId: 'u2' }] } as never)],
      ['job elsewhere', () => useJobStore.setState({ jobs: new Map([['j_other', { id: 'j_other', projectId: 'p_other', status: 'running' }]]) } as never)],
      ['ticket elsewhere', () => useTodoStore.setState({ todos: new Map([['t_other', { id: 't_other', projectId: 'p_other' }]]) } as never)],
      ['channel elsewhere', () => useChannelStore.setState({ channels: new Map([['c_other', { id: 'c_other', projectId: 'p_other' }]]) } as never)],
      ['connection detail', () => useConnectionStore.setState({ latencyMs: 42 } as never)],
    ];
    const redrawnBy: string[] = [];
    for (const [name, write] of writes) {
      const before = renders.count;
      await act(async () => { write(); });
      if (renders.count !== before) redrawnBy.push(name);
    }

    expect(redrawnBy).toEqual([]);
  });
});
