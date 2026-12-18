// @vitest-environment jsdom
/**
 * Community's ServerPage connects to its one server (edition/singleServer). The
 * server-switch teardown disconnects whatever is in flight, so when the page's
 * effects run again (React StrictMode, a re-mount that keeps the instance), the
 * first attempt ends "Disconnected" while the second one connects. The page
 * must show the workspace the second attempt opened, not the first one's end.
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
vi.mock('@runhq/ui/edition/edition', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@runhq/ui/edition/edition')>()),
  IS_COMMUNITY: true,
  EDITION: 'community',
}));
vi.mock('@/components/Layout', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('@/lib/serverApi', () => ({ serverApi: {}, connectToServer: vi.fn() }));
vi.mock('@/components/navbar/TabContent', () => ({
  TabContent: ({ projectId }: { projectId: string }) => <span>tab-content:{projectId}</span>,
}));

import { useAuthStore, useConnectionStore, useProjectStore } from '@runhq/ui';
import { useSingleServerStore } from '@runhq/ui/edition/singleServer';
import { ServerPage } from './ServerPage';

const SERVER_ID = 'ws_local';
const SERVER_URL = 'http://127.0.0.1:3001';
const PROJECT = {
  id: 'p1', serverId: SERVER_ID, name: 'Hello', icon: null, color: null, startingFolder: '/data/projects/hello',
  tabs: [], sortOrder: 0, createdAt: 0, updatedAt: 0,
};
const noop = () => {};

beforeAll(async () => {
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

/** A `window.server` whose every path resolves to something harmless, with some paths overridden. */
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

beforeEach(() => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: noop, removeEventListener: noop, addListener: noop, removeListener: noop, dispatchEvent: () => false,
  }));
  useAuthStore.setState({ token: 'cookie-session', user: { id: 'u1', email: 'a@b.c', name: 'A' } } as never);
  useConnectionStore.setState({ connected: false, authenticated: false, connecting: false, serverId: null, serverUrl: null } as never);
  useProjectStore.setState({ projects: new Map(), selectedProjectId: null, projectVisits: {} } as never);
  useSingleServerStore.setState({ server: { id: SERVER_ID, name: 'This computer', url: SERVER_URL }, error: null } as never);

  // The socket the way serverApi behaves: disconnect() ends the attempt in flight with "Disconnected".
  let settleInFlight: ((r: { success: boolean; error?: string }) => void) | null = null;
  (window as unknown as { server: unknown }).server = deepServerStub({
    init: async () => ({ agents: [], categories: [], roles: { roles: [], userRoles: [] }, tanks: [PROJECT] }),
    'connection.connect': () => new Promise((resolve) => {
      settleInFlight = resolve;
      setTimeout(() => {
        if (settleInFlight !== resolve) return;
        settleInFlight = null;
        useConnectionStore.setState({ connected: true, authenticated: true, serverId: SERVER_ID } as never);
        resolve({ success: true });
      }, 20);
    }),
    'connection.disconnect': async () => {
      const settle = settleInFlight;
      settleInFlight = null;
      settle?.({ success: false, error: 'Disconnected' });
      useConnectionStore.setState({ connected: false, authenticated: false } as never);
      return { success: true };
    },
    'connection.getStatus': async () => ({
      connected: true, authenticated: true, serverId: SERVER_ID, serverUrl: SERVER_URL, userId: 'u1',
    }),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as { server?: unknown }).server;
});

describe('ServerPage (Community) — connecting to its one server', () => {
  it('shows the workspace when its effects run twice, not the first attempt’s "Disconnected"', async () => {
    render(
      <React.StrictMode>
        <MemoryRouter initialEntries={[`/server/${SERVER_ID}`]}>
          <Routes>
            <Route path="/server/:serverId/*" element={<ServerPage />} />
          </Routes>
        </MemoryRouter>
      </React.StrictMode>,
    );
    await waitFor(() => expect(useConnectionStore.getState().connected).toBe(true));
    await new Promise((r) => setTimeout(r, 100));
    expect(screen.queryByText('Disconnected')).toBeNull();
  });
});
