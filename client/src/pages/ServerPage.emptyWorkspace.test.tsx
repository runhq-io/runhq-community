// @vitest-environment jsdom
/**
 * A new workspace — no projects yet — opened at its bare address
 * (`/server/<id>`), through the REAL ServerPage.
 *
 * Every server is seeded with built-in agents (Claude Coder, Support), so a
 * workspace with no projects is never "completely empty". The landing view
 * showed "Getting started" only when there were neither projects NOR agents,
 * and otherwise waited for the entry seed to select a project — which, with
 * no projects, it never does: a bare spinner, forever (found driving the
 * RunHQ Community build right after the owner's first sign-in).
 */
import React from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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

beforeAll(async () => {
  // The entry seed reads the remembered project through the platform storage adapter.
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
  useSingleServerStore.setState({ server: { id: SERVER_ID, name: 'Workspace', url: 'http://127.0.0.1:3001' }, error: null } as never);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as { server?: unknown }).server;
});


function builtInAgent(id: string, name: string) {
  return { id, serverId: SERVER_ID, name, enabledTools: [], runtime: 'claude-code', createdAt: 0, updatedAt: 0 };
}

function newWorkspace(agentEntities: unknown[]) {
  (window as unknown as { server: unknown }).server = deepServerStub({
    init: async () => ({ agents: [], tanks: [], roles: { roles: [], userRoles: [] }, agentEntities }),
  });
}

describe('ServerPage — a workspace with no projects yet', () => {
  it('offers getting started even though the built-in agents exist', async () => {
    newWorkspace([builtInAgent('ae_coder', 'Claude Coder'), builtInAgent('ae_support', 'Support')]);

    renderPage();

    await waitFor(() => expect(screen.getByText('buildInviteInstead')).toBeTruthy(), { timeout: 5000 });
  });

  it('offers getting started on a workspace with no agents either', async () => {
    newWorkspace([]);

    renderPage();

    await waitFor(() => expect(screen.getByText('buildInviteInstead')).toBeTruthy(), { timeout: 5000 });
  });
});
