/**
 * REGRESSION GUARD: auth must validate tokens against the service that ISSUED
 * them (the console), not a separate API service.
 *
 * Original bug (local dev): authStore built the `/api/auth/web-me` URL from
 * API_URL (e.g. localhost:8080), but tokens are issued by the console
 * (e.g. localhost:9000), which also hosts `/api/auth/web-me`. In local dev the
 * standalone API server often isn't running, so token validation hit
 * ERR_CONNECTION_REFUSED and stranded the user on a login page that couldn't
 * work.
 *
 * Fix: `authStore.checkAuth()` builds web-me from `platform().env.consoleUrl`.
 * This test pins DISTINCT console vs api origins and asserts checkAuth calls
 * the console origin — a behavioral guard, not source-string matching.
 *
 * (Replaces an earlier "bug reproduction" version of this file that asserted
 * the *old buggy* behavior, compared two hardcoded literals, and read the
 * source from a hardcoded absolute path — it could never pass once the bug was
 * fixed and the store moved into @runhq/ui.)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const CONSOLE_URL = 'http://localhost:9000'; // issues + validates tokens
const API_URL = 'http://localhost:8080'; // separate API service (often down in dev)
const secureStore = new Map<string, string>();

vi.mock('../platform', () => ({
  platform: () => ({
    secureStorage: {
      get: async (k: string) => secureStore.get(k) ?? null,
      set: async (k: string, v: string) => void secureStore.set(k, v),
      remove: async (k: string) => void secureStore.delete(k),
    },
    env: { consoleUrl: CONSOLE_URL, apiUrl: API_URL, isDev: false },
  }),
}));

import { useAuthStore } from './authStore';

const VALID_TOKEN = 'console-issued-token';

describe('authStore validates tokens against the console (issuer), not a separate API', () => {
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

  it('calls /api/auth/web-me on the CONSOLE origin, not the API origin', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ user: { id: 'u1', email: 'a@example.com', name: 'A' } }),
    });
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    await useAuthStore.getState().checkAuth();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const calledUrl = fetchMock.mock.calls[0][0] as string;
    expect(calledUrl).toBe(`${CONSOLE_URL}/api/auth/web-me`);
    expect(calledUrl.startsWith(API_URL)).toBe(false);
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
  });
});
