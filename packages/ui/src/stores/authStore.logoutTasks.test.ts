/**
 * registerLogoutTask: work that needs the ending session (the mobile app
 * unregistering its push device) runs at the start of logout, while the
 * access token is still set and before anything is revoked — and a slow or
 * failing task never stops the sign-out.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<string, string>();
vi.mock('../platform', () => ({
  platform: () => ({
    secureStorage: {
      get: async (k: string) => store.get(k) ?? null,
      set: async (k: string, v: string) => { store.set(k, v); },
      remove: async (k: string) => { store.delete(k); },
    },
    env: { consoleUrl: 'https://console.example.test', oauthClientId: 'runhq-web' },
  }),
}));

import { registerLogoutTask, useAuthStore } from './authStore';

const unregister: Array<() => void> = [];

beforeEach(() => {
  store.clear();
  store.set('oauth_access_token', 'access-1');
  store.set('oauth_refresh_token', 'refresh-1');
  useAuthStore.setState({
    user: { id: 'u1', email: 'a@b.c', name: 'A' } as never, token: 'access-1', refreshToken: 'refresh-1',
    accessTokenExpiresAt: Date.now() + 60_000, isAuthenticated: true, isLoading: false,
    connectionError: false, _refreshInFlight: null, sessionId: 'sess-1', sessionSuperseded: false,
  });
  global.fetch = vi.fn(async () => new Response('{}', { status: 200 })) as never;
});

afterEach(() => {
  unregister.splice(0).forEach((u) => u());
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('registerLogoutTask', () => {
  it('runs before the revoke, with the session still signed in', async () => {
    const seen: Array<{ token: string | null; fetchCalls: number }> = [];
    unregister.push(registerLogoutTask(async () => {
      seen.push({ token: useAuthStore.getState().token, fetchCalls: (global.fetch as ReturnType<typeof vi.fn>).mock.calls.length });
    }));

    await useAuthStore.getState().logout();

    expect(seen).toEqual([{ token: 'access-1', fetchCalls: 0 }]);
    expect(useAuthStore.getState().token).toBeNull();
    expect(global.fetch).toHaveBeenCalledWith('https://console.example.test/oauth/revoke', expect.anything());
  });

  it('a failing task does not stop the sign-out', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    unregister.push(registerLogoutTask(async () => { throw new Error('offline'); }));
    await useAuthStore.getState().logout();
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });

  it('a task that never finishes is abandoned after the timeout', async () => {
    vi.useFakeTimers();
    unregister.push(registerLogoutTask(() => new Promise<void>(() => {})));
    const done = useAuthStore.getState().logout();
    await vi.advanceTimersByTimeAsync(3_000);
    await done;
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });

  it('unregistered tasks no longer run', async () => {
    const task = vi.fn(async () => {});
    registerLogoutTask(task)();
    await useAuthStore.getState().logout();
    expect(task).not.toHaveBeenCalled();
  });
});
