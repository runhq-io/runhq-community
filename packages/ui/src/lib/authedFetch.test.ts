import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../platform', () => ({
  platform: () => ({
    secureStorage: { get: async () => null, set: async () => undefined, remove: async () => undefined },
    env: { consoleUrl: 'https://console.example.test' },
  }),
}));

import { useAuthStore } from '../stores/authStore';
import { authedFetch, AuthRefreshUnavailableError } from './authedFetch';

// The store as created, with its real actions. Each test spies on the CURRENT
// state object's actions, and any setState after that copies the spy into the
// next state object, out of reach of vi.restoreAllMocks(). Replacing the whole
// state from this snapshot gives every test the real actions again.
const pristine = useAuthStore.getState();

beforeEach(() => {
  useAuthStore.setState({
    ...pristine,
    user: null, token: 'access-1', refreshToken: 'refresh-1', accessTokenExpiresAt: Date.now() + 60000,
    isAuthenticated: true, isLoading: false, connectionError: false,
    mfaEnforcement: { status: 'ok' }, signupInviteRequired: false,
  }, true);
});

afterEach(() => vi.restoreAllMocks());

describe('authedFetch', () => {
  it('passes through a 200 unchanged', async () => {
    global.fetch = vi.fn(async () => new Response('ok', { status: 200 })) as any;
    const res = await authedFetch('https://example.test/x');
    expect(res.status).toBe(200);
    expect((global.fetch as any).mock.calls[0][1].headers.get('Authorization')).toBe('Bearer access-1');
  });

  it('refreshes once on 401 then retries with the new token', async () => {
    let callCount = 0;
    global.fetch = vi.fn(async () => {
      callCount++;
      return new Response('', { status: callCount === 1 ? 401 : 200 });
    }) as any;
    vi.spyOn(useAuthStore.getState(), 'refresh').mockImplementation(async () => {
      useAuthStore.setState({ token: 'access-2' });
      return 'ok' as const;
    });
    const res = await authedFetch('https://example.test/x');
    expect(res.status).toBe(200);
    expect(callCount).toBe(2);
    expect((global.fetch as any).mock.calls[1][1].headers.get('Authorization')).toBe('Bearer access-2');
  });

  it('does not retry when the refresh token is INVALID — clears the session', async () => {
    let callCount = 0;
    global.fetch = vi.fn(async () => {
      callCount++;
      return new Response('', { status: 401 });
    }) as any;
    vi.spyOn(useAuthStore.getState(), 'refresh').mockResolvedValue('invalid');
    vi.spyOn(useAuthStore.getState(), 'logout').mockResolvedValue(undefined);
    delete (global as any).window;
    const res = await authedFetch('https://example.test/x', { noRedirectOn401: true });
    expect(res.status).toBe(401);
    expect(callCount).toBe(1);
    expect(useAuthStore.getState().logout).toHaveBeenCalled();
  });

  it('a TRANSIENT refresh failure keeps the credentials and rejects like a network error', async () => {
    // The server was unreachable (network / 429 / 5xx): that is not a verdict
    // on the session. Nothing may be cleared, nothing may redirect; the caller
    // sees the same failure class as fetch itself throwing offline, which
    // checkAuth turns into `connectionError` (retried until it recovers).
    global.fetch = vi.fn(async () => new Response('', { status: 401 })) as any;
    vi.spyOn(useAuthStore.getState(), 'refresh').mockResolvedValue('transient');
    const logoutSpy = vi.spyOn(useAuthStore.getState(), 'logout').mockResolvedValue(undefined);
    const assign = vi.fn();
    (global as any).window = { location: { assign } };

    await expect(authedFetch('https://example.test/x')).rejects.toBeInstanceOf(AuthRefreshUnavailableError);

    expect(logoutSpy).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    expect(useAuthStore.getState().refreshToken).toBe('refresh-1');
    expect(useAuthStore.getState().token).toBe('access-1');
  });

  it('skips refresh attempt for legacy users (no refresh token)', async () => {
    useAuthStore.setState({ refreshToken: null });
    global.fetch = vi.fn(async () => new Response('', { status: 401 })) as any;
    const refreshSpy = vi.spyOn(useAuthStore.getState(), 'refresh').mockResolvedValue('none');
    vi.spyOn(useAuthStore.getState(), 'logout').mockResolvedValue(undefined);
    delete (global as any).window;
    await authedFetch('https://example.test/x', { noRedirectOn401: true });
    expect(refreshSpy).not.toHaveBeenCalled();
  });
});
