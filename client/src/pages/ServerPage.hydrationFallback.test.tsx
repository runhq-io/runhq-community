// @vitest-environment jsdom
/**
 * The reported bug, end to end, through the REAL ServerPage.
 *
 * A project stayed on its loading screen, and restarting the machine did not
 * help.
 *
 * The workspace was online and serving the whole time — the hang was in the
 * client, which is exactly why restarting the machine changed nothing. Its
 * batch `/api/init` is a ~9.6MB payload; while the machine was cycling that
 * fetch failed, and ServerPage's fallback took over. The fallback re-fetched
 * every entity and flipped `dataHydrated`, but never seeded an entry project.
 * renderContent shows a project when one is selected and a getting-started
 * panel when the workspace is provably empty; with projects loaded and none
 * selected it fell through to a bare, textless, unbounded spinner that nothing
 * re-runs.
 *
 * These drive the real component with only the network surface stubbed.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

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
// TabContent is the proof a project was selected; its real tree is irrelevant here.
vi.mock('@/components/navbar/TabContent', () => ({
  TabContent: ({ projectId }: { projectId: string }) => <div>tab-content:{projectId}</div>,
}));

import {
  useAuthStore,
  useConnectionStore,
  useProjectStore,
  useAgentEntityStore,
  useAgentStore,
} from '@runhq/ui';
import { useSingleServerStore } from '@runhq/ui/edition/singleServer';
import { ServerPage } from './ServerPage';

const SERVER_ID = 'srv1';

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

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[`/server/${SERVER_ID}`]}>
      <Routes>
        <Route path="/server/:serverId/*" element={<ServerPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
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
  // Mount onto an already-live connection so the hydrate effect runs straight
  // away — this test is about hydration, not the session handshake.
  useConnectionStore.setState({ connected: true, serverId: SERVER_ID } as never);
  useProjectStore.setState({ projects: new Map(), selectedProjectId: null, projectVisits: {} } as never);
  useAgentEntityStore.setState({ entities: new Map() } as never);
  useAgentStore.setState({ agents: new Map() } as never);
  // Community's one server (edition/singleServer): the same workspace, at this page's origin.
  useSingleServerStore.setState({ server: { id: SERVER_ID, name: 'Initech', url: 'http://127.0.0.1:3001' }, error: null } as never);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as { server?: unknown }).server;
});

describe('ServerPage hydration fallback', () => {
  it('opens a project when the batch init fails but the workspace is reachable', async () => {
    // The exact reported state: init fails, the individual fetches succeed.
    (window as unknown as { server: unknown }).server = deepServerStub({
      init: () => Promise.reject(new Error('Failed to fetch init: 502')),
      'projects.list': async () => [PROJECT],
    });

    renderPage();

    // Before the fix this never arrived — the shell sat on a bare spinner
    // forever with the project loaded but unselected.
    await waitFor(
      () => expect(screen.getByText(`tab-content:${PROJECT.id}`)).toBeTruthy(),
      { timeout: 5000 },
    );
  });

  it('offers a retry instead of a silent spinner when nothing can be recovered', async () => {
    // A total outage. Note every fetch* still RESOLVES — the stores swallow
    // their own errors — so only the empty stores reveal the failure.
    (window as unknown as { server: unknown }).server = deepServerStub({
      init: () => Promise.reject(new Error('Failed to fetch init: 502')),
      'projects.list': async () => [],
    });

    renderPage();

    await waitFor(
      () => expect(screen.getByText('workspaceDataLoadFailed')).toBeTruthy(),
      { timeout: 5000 },
    );
    // And a way out, which the old terminal spinner never offered.
    expect(screen.getByText('workspaceDataLoadRetry')).toBeTruthy();
  });
});
