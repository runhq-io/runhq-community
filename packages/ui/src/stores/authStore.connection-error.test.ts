/**
 * BUG REPRODUCTION TEST: Shaky connection logs the user out.
 *
 * Reported behavior (native desktop app):
 *   "I keep getting logged out whenever the internet connection is shaky.
 *    Why not just say it can't connect instead? Showing a login page that
 *    doesn't work is misleading and confusing."
 *
 * Root cause:
 *   checkAuth() has three real outcomes but the store only modelled two
 *   booleans (isAuthenticated / isLoading):
 *     - 401/403          -> real logout, token cleared
 *     - network / 5xx    -> token KEPT but isAuthenticated stayed false
 *     - success          -> authenticated
 *   ProtectedRoute treats !isAuthenticated identically to "logged out" and
 *   redirects to /login. So a transient network failure at boot/relaunch
 *   (bootstrapAuth -> checkAuth) strands a perfectly-valid session on a login
 *   page that can't work because the network is down.
 *
 * Fix: model the missing state. checkAuth distinguishes "couldn't verify
 * because the server was unreachable" (connectionError=true, token kept) from
 * "verified you have no session" (token cleared). The UI shows a "Can't
 * connect" screen for the former instead of the login page.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const secureStore = new Map<string, string>();

vi.mock('../platform', () => ({
  platform: () => ({
    secureStorage: {
      get: async (k: string) => secureStore.get(k) ?? null,
      set: async (k: string, v: string) => void secureStore.set(k, v),
      remove: async (k: string) => void secureStore.delete(k),
    },
    env: { consoleUrl: 'https://console.example.test', apiUrl: 'https://console.example.test', isDev: false },
  }),
}));

import { useAuthStore } from './authStore';

const VALID_TOKEN = 'valid-token-abc';

describe('Bug: shaky connection should NOT look like a logout', () => {
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    secureStore.clear();
    secureStore.set('auth_token', VALID_TOKEN);
    useAuthStore.setState({
      user: null,
      token: VALID_TOKEN,
      isAuthenticated: false,
      isLoading: true,
      connectionError: false,
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('keeps the token and flags connectionError (NOT logged out) on a network failure', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));

    await useAuthStore.getState().checkAuth();

    const s = useAuthStore.getState();
    // The session is preserved — the token is still in storage and in the store.
    expect(secureStore.get('auth_token')).toBe(VALID_TOKEN);
    expect(s.token).toBe(VALID_TOKEN);
    // We are NOT authenticated yet, but this is a connection problem, not a logout.
    expect(s.isAuthenticated).toBe(false);
    expect(s.isLoading).toBe(false);
    expect(s.connectionError).toBe(true);
  });

  it('flags connectionError on a 5xx server error (token kept)', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      text: async () => 'Service Unavailable',
    });

    await useAuthStore.getState().checkAuth();

    const s = useAuthStore.getState();
    expect(secureStore.get('auth_token')).toBe(VALID_TOKEN);
    expect(s.connectionError).toBe(true);
    expect(s.isAuthenticated).toBe(false);
  });

  it('clears the token on a real 401 (genuine logout, NOT a connection error)', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => 'Unauthorized',
    });

    await useAuthStore.getState().checkAuth();

    const s = useAuthStore.getState();
    expect(secureStore.get('auth_token')).toBeUndefined();
    expect(s.token).toBeNull();
    expect(s.isAuthenticated).toBe(false);
    expect(s.connectionError).toBe(false);
  });

  it('clears connectionError and authenticates once the connection recovers', async () => {
    // First call: network is down.
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
    await useAuthStore.getState().checkAuth();
    expect(useAuthStore.getState().connectionError).toBe(true);

    // Retry after connectivity returns.
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ user: { id: 'u1', email: 'a@b.c', name: 'A' } }),
    });
    await useAuthStore.getState().checkAuth();

    const s = useAuthStore.getState();
    expect(s.isAuthenticated).toBe(true);
    expect(s.connectionError).toBe(false);
    expect(s.user?.email).toBe('a@b.c');
  });
});
