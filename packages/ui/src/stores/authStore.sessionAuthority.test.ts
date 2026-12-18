/**
 * A session authority owns the session (the RunHQ app around the embedded web
 * client): the store asks it for fresh access
 * tokens, tells it about sign-out, and never refreshes or revokes itself.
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

vi.mock('../lib/oauthPkce', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/oauthPkce')>()),
  refreshTokens: vi.fn(),
}));

import {
  applySessionAuthorityTokens,
  bootstrapAuth,
  canRenewSession,
  configureSessionAuthority,
  registerLogoutTask,
  useAuthStore,
  type SessionAuthorityRefreshResult,
} from './authStore';
import * as oauthPkce from '../lib/oauthPkce';
import { authedFetch } from '../lib/authedFetch';

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const authority = {
  refresh: vi.fn<() => Promise<SessionAuthorityRefreshResult>>(),
  signOut: vi.fn<() => void>(),
};

const fetchMock = vi.fn<typeof fetch>();

function signedIn(token = 'access-1', expiresAt = Date.now() + 10 * 60_000) {
  store.set('oauth_access_token', token);
  store.set('oauth_access_expires_at', String(expiresAt));
  useAuthStore.setState({
    user: { id: 'u1', email: 'a@b.c', name: 'A' } as never, token, refreshToken: null,
    accessTokenExpiresAt: expiresAt, isAuthenticated: true, isLoading: false,
    connectionError: false, _refreshInFlight: null, sessionId: null, sessionSuperseded: false,
  });
}

beforeEach(() => {
  store.clear();
  vi.clearAllMocks();
  authority.refresh.mockReset();
  authority.signOut.mockReset();
  fetchMock.mockReset();
  global.fetch = fetchMock as never;
  useAuthStore.setState({
    user: null, token: null, refreshToken: null, accessTokenExpiresAt: null,
    isAuthenticated: false, isLoading: true, connectionError: false,
    mfaEnforcement: { status: 'ok' }, signupInviteRequired: false,
    _refreshInFlight: null, sessionId: null, sessionSuperseded: false,
  });
  configureSessionAuthority(authority);
});

afterEach(() => {
  configureSessionAuthority(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('refresh() with a session authority', () => {
  it('asks the authority — never /oauth/token — and stores the answer', async () => {
    signedIn();
    const expiresAt = Date.now() + 15 * 60_000;
    authority.refresh.mockResolvedValue({ accessToken: 'access-2', expiresAt });

    expect(await useAuthStore.getState().refresh()).toBe('ok');

    expect(authority.refresh).toHaveBeenCalledTimes(1);
    expect(oauthPkce.refreshTokens).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(useAuthStore.getState()).toMatchObject({ token: 'access-2', accessTokenExpiresAt: expiresAt, refreshToken: null });
    expect(store.get('oauth_access_token')).toBe('access-2');
    expect(store.get('oauth_access_expires_at')).toBe(String(expiresAt));
    expect(useAuthStore.getState()._refreshInFlight).toBeNull();
  });

  it('coalesces concurrent calls into ONE question to the authority', async () => {
    signedIn();
    const answer = deferred<SessionAuthorityRefreshResult>();
    authority.refresh.mockReturnValue(answer.promise);

    const calls = [useAuthStore.getState().refresh(), useAuthStore.getState().refresh(), useAuthStore.getState().refresh()];
    answer.resolve({ accessToken: 'access-2', expiresAt: Date.now() + 900_000 });

    expect(await Promise.all(calls)).toEqual(['ok', 'ok', 'ok']);
    expect(authority.refresh).toHaveBeenCalledTimes(1);
  });

  it("maps 'signed_out' to 'invalid'", async () => {
    signedIn();
    authority.refresh.mockResolvedValue('signed_out');
    expect(await useAuthStore.getState().refresh()).toBe('invalid');
  });

  it("'transient' keeps the session it has", async () => {
    signedIn('access-1');
    authority.refresh.mockResolvedValue('transient');
    expect(await useAuthStore.getState().refresh()).toBe('transient');
    expect(useAuthStore.getState().token).toBe('access-1');
    expect(store.get('oauth_access_token')).toBe('access-1');
  });

  it('an authority that throws (even synchronously) is transient, and the in-flight slot is released', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    signedIn();
    authority.refresh.mockImplementation(() => { throw new Error('bridge gone'); });
    expect(await useAuthStore.getState().refresh()).toBe('transient');
    expect(useAuthStore.getState()._refreshInFlight).toBeNull();
    expect(useAuthStore.getState().token).toBe('access-1');
  });

  it('an answer with no usable token is transient', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    signedIn();
    authority.refresh.mockResolvedValue({ accessToken: '', expiresAt: Number.NaN });
    expect(await useAuthStore.getState().refresh()).toBe('transient');
    expect(useAuthStore.getState().token).toBe('access-1');
  });

  it("returns 'none' with no session to renew", async () => {
    expect(await useAuthStore.getState().refresh()).toBe('none');
    expect(authority.refresh).not.toHaveBeenCalled();
  });

  it('discards the answer when a logout landed while asking (no session resurrection)', async () => {
    signedIn();
    const answer = deferred<SessionAuthorityRefreshResult>();
    authority.refresh.mockReturnValue(answer.promise);

    const pending = useAuthStore.getState().refresh();
    await useAuthStore.getState().logout();
    answer.resolve({ accessToken: 'late', expiresAt: Date.now() + 900_000 });

    expect(await pending).toBe('none');
    expect(useAuthStore.getState().token).toBeNull();
    expect(store.has('oauth_access_token')).toBe(false);
  });

  it('a refresh started after a logout is not cleared by the earlier one finishing', async () => {
    signedIn();
    const first = deferred<SessionAuthorityRefreshResult>();
    authority.refresh.mockReturnValueOnce(first.promise);
    const stale = useAuthStore.getState().refresh();
    await useAuthStore.getState().logout();

    // A new session (e.g. a fresh boot of this page's store) refreshes again.
    signedIn('access-9');
    const second = deferred<SessionAuthorityRefreshResult>();
    authority.refresh.mockReturnValueOnce(second.promise);
    const current = useAuthStore.getState().refresh();

    first.resolve('transient');
    await stale;
    // The newer refresh still holds the slot: another caller coalesces onto it.
    expect(useAuthStore.getState()._refreshInFlight).not.toBeNull();
    const joined = useAuthStore.getState().refresh();
    expect(authority.refresh).toHaveBeenCalledTimes(2);
    second.resolve({ accessToken: 'access-10', expiresAt: Date.now() + 900_000 });
    expect(await current).toBe('ok');
    expect(await joined).toBe('ok');
  });

  it('the proactive timer renews through the authority', async () => {
    vi.useFakeTimers();
    authority.refresh.mockResolvedValue({ accessToken: 'access-2', expiresAt: Date.now() + 15 * 60_000 });
    store.set('oauth_access_token', 'access-1');
    store.set('oauth_access_expires_at', String(Date.now() + 2 * 60_000));
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ user: { id: 'u1' } }), { status: 200 }));

    await bootstrapAuth();
    expect(authority.refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(authority.refresh).toHaveBeenCalledTimes(1);
    expect(useAuthStore.getState().token).toBe('access-2');
  });
});

describe('logout() with a session authority', () => {
  it('tells the authority and clears local state — and revokes nothing itself', async () => {
    signedIn();
    store.set('oauth_session_id', 'stale');
    await useAuthStore.getState().logout();

    expect(authority.signOut).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(useAuthStore.getState()).toMatchObject({ token: null, user: null, isAuthenticated: false });
    expect([...store.keys()]).toEqual([]);
  });

  it('still runs logout tasks first, while the session works', async () => {
    signedIn();
    const seen: Array<{ token: string | null; signedOut: boolean }> = [];
    const unregister = registerLogoutTask(async () => {
      seen.push({ token: useAuthStore.getState().token, signedOut: authority.signOut.mock.calls.length > 0 });
    });
    try {
      await useAuthStore.getState().logout();
    } finally {
      unregister();
    }
    expect(seen).toEqual([{ token: 'access-1', signedOut: false }]);
  });

  it('an authority whose signOut throws does not stop the local clear', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    signedIn();
    authority.signOut.mockImplementation(() => { throw new Error('bridge gone'); });
    await useAuthStore.getState().logout();
    expect(useAuthStore.getState().token).toBeNull();
  });
});

describe('applySessionAuthorityTokens (a rotation the authority made on its own)', () => {
  it('stores it and carries on', async () => {
    signedIn();
    const expiresAt = Date.now() + 900_000;
    await applySessionAuthorityTokens({ accessToken: 'pushed', expiresAt });
    expect(useAuthStore.getState()).toMatchObject({ token: 'pushed', accessTokenExpiresAt: expiresAt, isAuthenticated: true });
    expect(store.get('oauth_access_token')).toBe('pushed');
  });

  it('is ignored once signed out — a late token never signs the page back in', async () => {
    signedIn();
    await useAuthStore.getState().logout();
    await applySessionAuthorityTokens({ accessToken: 'late', expiresAt: Date.now() + 900_000 });
    expect(useAuthStore.getState().token).toBeNull();
    expect(store.has('oauth_access_token')).toBe(false);
  });

  it('is ignored without an authority configured', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    configureSessionAuthority(null);
    signedIn();
    await applySessionAuthorityTokens({ accessToken: 'pushed', expiresAt: Date.now() + 900_000 });
    expect(useAuthStore.getState().token).toBe('access-1');
  });
});

describe('bootstrapAuth with a session authority', () => {
  it('boots on the injected access token alone (no refresh token) and validates it', async () => {
    store.set('oauth_access_token', 'access-1');
    store.set('oauth_access_expires_at', String(Date.now() + 10 * 60_000));
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ user: { id: 'u1', email: 'a@b.c', name: 'A' } }), { status: 200 }));

    await bootstrapAuth();

    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, isLoading: false, token: 'access-1', refreshToken: null });
    expect(canRenewSession()).toBe(true);
    expect(authority.refresh).not.toHaveBeenCalled();
  });

  it('asks the authority first when the injected token has expired', async () => {
    store.set('oauth_access_token', 'old');
    store.set('oauth_access_expires_at', String(Date.now() - 1000));
    authority.refresh.mockResolvedValue({ accessToken: 'fresh', expiresAt: Date.now() + 900_000 });
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ user: { id: 'u1' } }), { status: 200 }));

    await bootstrapAuth();

    expect(authority.refresh).toHaveBeenCalledTimes(1);
    const auth = (fetchMock.mock.calls[0][1]?.headers as Headers).get('Authorization');
    expect(auth).toBe('Bearer fresh');
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
  });

  it('an expired token the authority will not renew ends unauthenticated, without revoking', async () => {
    store.set('oauth_access_token', 'old');
    store.set('oauth_access_expires_at', String(Date.now() - 1000));
    authority.refresh.mockResolvedValue('signed_out');

    await bootstrapAuth();

    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: false, isLoading: false, token: null });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a transient answer keeps the token and shows a connection error', async () => {
    store.set('oauth_access_token', 'old');
    store.set('oauth_access_expires_at', String(Date.now() - 1000));
    authority.refresh.mockResolvedValue('transient');

    await bootstrapAuth();

    expect(useAuthStore.getState()).toMatchObject({ isLoading: false, connectionError: true, token: 'old' });
  });

  it('never boots on a leftover refresh token or legacy JWT', async () => {
    store.set('oauth_refresh_token', 'leftover');
    store.set('auth_token', 'legacy');

    await bootstrapAuth();

    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: false, isLoading: false, token: null });
    expect(oauthPkce.refreshTokens).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('authedFetch with a session authority', () => {
  it('on a 401 renews through the authority and retries once', async () => {
    signedIn();
    authority.refresh.mockResolvedValue({ accessToken: 'access-2', expiresAt: Date.now() + 900_000 });
    fetchMock
      .mockResolvedValueOnce(new Response('', { status: 401 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));

    const res = await authedFetch('https://api.example.test/x', { noRedirectOn401: true });

    expect(res.status).toBe(200);
    expect((fetchMock.mock.calls[1][1]?.headers as Headers).get('Authorization')).toBe('Bearer access-2');
  });

  it("a 'signed_out' answer ends the session locally and tells the authority", async () => {
    signedIn();
    authority.refresh.mockResolvedValue('signed_out');
    fetchMock.mockResolvedValue(new Response('', { status: 401 }));

    const res = await authedFetch('https://api.example.test/x', { noRedirectOn401: true });

    expect(res.status).toBe(401);
    expect(useAuthStore.getState().token).toBeNull();
    expect(authority.signOut).toHaveBeenCalledTimes(1);
    // Only the original request — no /oauth/revoke.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
