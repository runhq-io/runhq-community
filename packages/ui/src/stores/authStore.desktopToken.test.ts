/**
 * RunHQ desktop holds the member's current access token for RunHQ Browser's "is this click important?" check:
 * every token the store takes (sign-in, refresh, adoption) is handed to the desktop,
 * and null once signed out.
 *
 * The desktop runs one copy of this UI per recently visited server (apps/desktop/src/main/serverViews.ts), all
 * signed in to the same session, and holds ONE token for all of them. So a copy booting says what it found only once
 * it has looked: a signed-in copy never tells null on its way to its token (the desktop would take that for a sign-out
 * and a sign-in), and a copy that finds
 * nothing tells null, so a reload signed out never leaves the previous session's token there.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const { stored } = vi.hoisted(() => ({ stored: new Map<string, string>() }));

vi.mock('../platform', () => ({
  platform: () => ({
    secureStorage: {
      get: async (k: string) => stored.get(k) ?? null,
      set: async (k: string, v: string) => { stored.set(k, v); },
      remove: async (k: string) => { stored.delete(k); },
    },
    env: { consoleUrl: 'https://console.example.test', oauthClientId: 'runhq-web' },
  }),
}));

const setAccessToken = vi.fn(async (_token: string | null) => {});
let store: typeof import('./authStore');

beforeAll(async () => {
  // The desktop bridge is there before the store loads, as in RunHQ desktop.
  (globalThis as { window?: unknown }).window = { runhqDesktop: { kind: 'electron', browser: { setAccessToken } } };
  store = await import('./authStore');
}, 60_000);

afterEach(() => {
  setAccessToken.mockClear();
  stored.clear();
  vi.unstubAllGlobals();
});

describe('the desktop is told the access token', () => {
  it('nothing at load; a boot with no session tells null', async () => {
    const { bootstrapAuth } = store;
    expect(setAccessToken.mock.calls).toEqual([]);
    await bootstrapAuth();
    expect(setAccessToken.mock.calls).toEqual([[null]]);
  });

  it('a copy booting signed in tells its token, never null first', async () => {
    const { AUTH_SECURE_STORAGE_KEYS: K, bootstrapAuth, useAuthStore } = store;
    useAuthStore.setState({ token: null, refreshToken: null });
    setAccessToken.mockClear();
    stored.set(K.access, 'access-stored');
    stored.set(K.refresh, 'refresh-stored');
    stored.set(K.expiresAt, String(Date.now() + 3_600_000));
    stored.set(K.sessionId, 'session-1');
    // RunHQ unreachable: the session is kept (checkAuth's network-error path), as on any boot offline.
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await bootstrapAuth();
    expect(setAccessToken.mock.calls).toEqual([['access-stored']]);
  });

  it('on every new token, and null on sign-out', async () => {
    const { useAuthStore } = store;
    useAuthStore.setState({ token: 'access-1' });
    useAuthStore.setState({ token: 'access-2' }); // a refresh
    useAuthStore.setState({ isLoading: false }); // anything else: not told again
    useAuthStore.setState({ token: null }); // signed out
    expect(setAccessToken.mock.calls).toEqual([['access-1'], ['access-2'], [null]]);
  });

  it('a desktop that refuses the token does not break the store', async () => {
    const { useAuthStore } = store;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    setAccessToken.mockRejectedValueOnce(new Error('not ready'));
    useAuthStore.setState({ token: 'access-3' });
    await Promise.resolve();
    await Promise.resolve();
    expect(useAuthStore.getState().token).toBe('access-3');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
