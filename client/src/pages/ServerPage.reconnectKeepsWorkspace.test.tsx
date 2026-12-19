// @vitest-environment jsdom
/**
 * The reported bug, end to end, through the REAL ServerPage.
 *
 * "I don't understand why sometimes workspace reconnect (maybe due to internet
 * fluctuation or something else) reloads the page, due to that, my job or new
 * todo text draft in progress is lost" — and, asked in the same breath:
 * "sometimes it actually reconnects without reload, maybe there's some
 * inconsistency?"
 *
 * Nothing calls location.reload(). What the user sees is the hydrate effect
 * treating a RECONNECT to the same workspace as a brand-new connection: it
 * clears every server-scoped store (which nulls `selectedProjectId`) and flips
 * `dataHydrated` back to false, so the whole workspace tree unmounts to a
 * spinner and is rebuilt — indistinguishable from a reload, and fatal to any
 * draft living in component state.
 *
 * The inconsistency is real too, and these tests pin both halves of it. The
 * skip-the-clear flag was scoped to how the MOUNT began — re-attaching to a
 * socket that was already live (returning from /settings) skipped the clear
 * for the rest of that mount's life, while an ordinary cold load never did.
 * So the same dropped packet was seamless or destructive depending on where
 * the user had navigated earlier in the session.
 *
 * Both scenarios below drive the real component with only the network surface
 * stubbed, and both must end the same way: the workspace survives.
 */
import React from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router';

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

// A stand-in for the workspace tree that holds a draft the way the real
// composers do: in component state. `mounts` counts how many times that tree
// was built — a rebuild is exactly what loses the draft.
const mounts = { count: 0 };
vi.mock('@/components/navbar/TabContent', () => ({
  TabContent: ({ projectId }: { projectId: string }) => {
    const [draft, setDraft] = React.useState('');
    // Counted in a lazy state initializer, not an effect: it runs exactly once
    // per mount and SYNCHRONOUSLY with the render, so the assertion can never
    // race a passive-effect flush that hasn't been drained yet.
    React.useState(() => { mounts.count += 1; return null; });
    return (
      <div>
        <span>tab-content:{projectId}</span>
        <input aria-label="draft" value={draft} onChange={(e) => setDraft(e.target.value)} />
      </div>
    );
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

/** The router's pathname, as committed (a transition can render one it never commits). */
let currentPath = '';
function LocationProbe() {
  const { pathname } = useLocation();
  React.useEffect(() => { currentPath = pathname; }, [pathname]);
  return null;
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[`/server/${SERVER_ID}`]}>
      <Navigator />
      <LocationProbe />
      <Routes>
        <Route path="/server/:serverId/*" element={<ServerPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

/** The socket drops and comes back, exactly as connectionStore reports it. */
async function dropAndRestoreSocket() {
  await act(async () => {
    useConnectionStore.setState({ connected: false, authenticated: false } as never);
  });
  await act(async () => {
    useConnectionStore.setState({ connected: true, authenticated: true, serverId: SERVER_ID } as never);
  });
}

async function typeDraft(text: string) {
  const input = screen.getByLabelText('draft') as HTMLInputElement;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const draftValue = () => (screen.getByLabelText('draft') as HTMLInputElement).value;

beforeEach(() => {
  mounts.count = 0;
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
  vi.useRealTimers();
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as { server?: unknown }).server;
});

describe('ServerPage — a reconnect to the same workspace', () => {
  describe('after an ordinary cold load', () => {
    it('keeps the workspace mounted, so an in-progress draft survives', async () => {
      renderPage();
      await waitFor(() => expect(screen.getByText(`tab-content:${PROJECT.id}`)).toBeTruthy());
      expect(mounts.count).toBe(1);

      await typeDraft('half-written task');
      expect(draftValue()).toBe('half-written task');

      await dropAndRestoreSocket();

      await waitFor(() => expect(screen.getByText(`tab-content:${PROJECT.id}`)).toBeTruthy());
      expect(draftValue()).toBe('half-written task');
      expect(mounts.count).toBe(1);
    });

    it('never blanks the selected project while re-hydrating', async () => {
      renderPage();
      await waitFor(() => expect(screen.getByText(`tab-content:${PROJECT.id}`)).toBeTruthy());

      // Watch the selection across the whole reconnect: a single null frame is
      // a visible unmount of everything the user had open.
      const seen: Array<string | null> = [];
      const unsub = useProjectStore.subscribe((s) => { seen.push(s.selectedProjectId); });
      await dropAndRestoreSocket();
      unsub();

      expect(seen.length).toBeGreaterThan(0); // the refresh really did write
      expect(seen.every((id) => id === PROJECT.id)).toBe(true);
    });
  });

  describe('after re-attaching to an already-live socket', () => {
    // The other half of the inconsistency: same drop, same workspace, a mount
    // that began differently. It must behave identically.
    beforeEach(() => {
      useConnectionStore.setState({ connected: true, serverId: SERVER_ID } as never);
    });

    it('keeps the workspace mounted, so an in-progress draft survives', async () => {
      renderPage();
      await waitFor(() => expect(screen.getByText(`tab-content:${PROJECT.id}`)).toBeTruthy());

      await typeDraft('half-written task');
      await dropAndRestoreSocket();

      await waitFor(() => expect(screen.getByText(`tab-content:${PROJECT.id}`)).toBeTruthy());
      expect(draftValue()).toBe('half-written task');
      expect(mounts.count).toBe(1);
    });
  });

  describe('with a chat channel open', () => {
    // The other way a blip used to take the workspace down: while the socket is
    // down the shell raises a disconnected/reconnecting panel, and it used to
    // render INSTEAD of the workspace — so the tree (and every draft in it)
    // was destroyed on the way down rather than on the way back up.
    it('covers the workspace rather than replacing it', async () => {
      renderPage();
      await waitFor(() => expect(screen.getByText(`tab-content:${PROJECT.id}`)).toBeTruthy());
      // The bare server URL settles on the project's URL, and entering a project
      // URL releases the channel layer. React Router commits that navigation as
      // a transition, which can land after the workspace is already on screen:
      // open the channel only once the address has settled.
      await waitFor(() => expect(currentPath.startsWith(`/server/${SERVER_ID}/project/${PROJECT.id}/`)).toBe(true));
      await act(async () => {
        useChannelStore.setState({
          selectedChannelId: 'ch1',
          channels: new Map([['ch1', { id: 'ch1', serverId: SERVER_ID, name: 'general', projectId: PROJECT.id }]]),
        } as never);
      });

      await typeDraft('half-written message');

      await act(async () => {
        useConnectionStore.setState({ connected: false, authenticated: false } as never);
      });

      // The panel is up — the workspace behind it is stale while the socket is
      // down, and saying so is the point.
      expect(screen.getByText('disconnected')).toBeTruthy();
      // …and it is still THERE, holding the draft, for when the socket returns.
      expect(draftValue()).toBe('half-written message');

      await act(async () => {
        useConnectionStore.setState({ connected: true, authenticated: true, serverId: SERVER_ID } as never);
      });

      expect(screen.queryByText('disconnected')).toBeNull();
      expect(draftValue()).toBe('half-written message');
      expect(mounts.count).toBe(1);
    });
  });

  describe('when the reconnect\'s refresh comes back degraded', () => {
    // The machine is frequently still coming back when the socket does, so the
    // FIRST refresh after a blip is the one most likely to fail or answer with
    // a body that isn't an init payload. Neither may cost the user their
    // workspace: the stores still hold it, and it is still true.

    it('keeps the workspace when the refresh fails outright', async () => {
      renderPage();
      await waitFor(() => expect(screen.getByText(`tab-content:${PROJECT.id}`)).toBeTruthy());
      await typeDraft('half-written task');

      initImpl = async () => { throw new Error('Failed to fetch init: 502'); };
      await dropAndRestoreSocket();

      expect(draftValue()).toBe('half-written task');
      expect(useProjectStore.getState().selectedProjectId).toBe(PROJECT.id);
      expect(mounts.count).toBe(1);
    });

    it('keeps the workspace when the refresh answers with a payload that carries no lists', async () => {
      renderPage();
      await waitFor(() => expect(screen.getByText(`tab-content:${PROJECT.id}`)).toBeTruthy());
      await typeDraft('half-written task');

      // Valid in every other respect — only the project list is missing, so
      // nothing else throws on the way past it. An absent list is not an empty
      // workspace.
      initImpl = async () => ({ agents: [], categories: [], roles: { roles: [], userRoles: [] } });
      await dropAndRestoreSocket();

      expect(draftValue()).toBe('half-written task');
      expect(useProjectStore.getState().selectedProjectId).toBe(PROJECT.id);
      expect(useProjectStore.getState().projects.size).toBe(1);
      expect(mounts.count).toBe(1);
    });

    it('asks again, and takes the refresh that finally lands', async () => {
      // The retry is on a 2s timer. `shouldAdvanceTime` keeps the clock moving
      // on its own so waitFor and the render loop still make progress.
      vi.useFakeTimers({ shouldAdvanceTime: true });
      renderPage();
      await waitFor(() => expect(screen.getByText(`tab-content:${PROJECT.id}`)).toBeTruthy());
      await typeDraft('half-written task');

      const SECOND = { ...PROJECT, id: 'p_second', name: 'Added while offline', sortOrder: 1 };
      let calls = 0;
      initImpl = async () => {
        calls += 1;
        if (calls === 1) throw new Error('Failed to fetch init: 502');
        return { agents: [], categories: [], roles: { roles: [], userRoles: [] }, tanks: [PROJECT, SECOND] };
      };

      await dropAndRestoreSocket();
      // The first refresh failed and nothing was torn down for it.
      expect(draftValue()).toBe('half-written task');
      expect(useProjectStore.getState().projects.size).toBe(1);

      // 2s later it asks again — and this time the workspace really does refresh,
      // picking up what changed while the socket was down.
      await act(async () => { await vi.advanceTimersByTimeAsync(2500); });
      await waitFor(() => expect(useProjectStore.getState().projects.has(SECOND.id)).toBe(true));
      expect(draftValue()).toBe('half-written task');
      expect(mounts.count).toBe(1);
      vi.useRealTimers();
    });

    it('keeps a project created while the refresh was in flight', async () => {
      renderPage();
      await waitFor(() => expect(screen.getByText(`tab-content:${PROJECT.id}`)).toBeTruthy());

      const LATE = { ...PROJECT, id: 'p_late', name: 'Made mid-refresh', sortOrder: 1 };
      // init() resolves only after the user has created a project — so its
      // snapshot, assembled earlier, cannot contain it.
      initImpl = async () => {
        useProjectStore.setState((st: never) => {
          const projects = new Map((st as { projects: Map<string, unknown> }).projects);
          projects.set(LATE.id, LATE);
          return { projects } as never;
        });
        return { agents: [], categories: [], roles: { roles: [], userRoles: [] }, tanks: [PROJECT] };
      };
      await dropAndRestoreSocket();

      expect(useProjectStore.getState().projects.has(LATE.id)).toBe(true);
      expect(useProjectStore.getState().projects.has(PROJECT.id)).toBe(true);
    });

    it('still drops a project deleted while the socket was down', async () => {
      renderPage();
      await waitFor(() => expect(screen.getByText(`tab-content:${PROJECT.id}`)).toBeTruthy());
      const OTHER = { ...PROJECT, id: 'p_other', name: 'Second', sortOrder: 1 };
      await act(async () => {
        useProjectStore.getState().hydrateProjects([PROJECT, OTHER] as never);
      });
      expect(useProjectStore.getState().projects.size).toBe(2);

      // The authoritative snapshot no longer carries p_other.
      initImpl = async () => ({ agents: [], categories: [], roles: { roles: [], userRoles: [] }, tanks: [PROJECT] });
      await dropAndRestoreSocket();

      expect(useProjectStore.getState().projects.has(OTHER.id)).toBe(false);
      expect(useProjectStore.getState().selectedProjectId).toBe(PROJECT.id);
    });
  });
});
