import { beforeEach, describe, expect, it, vi } from 'vitest';

// Cold-start restore. On mobile this is the ONLY way a session survives a
// process restart (the access token is never held anywhere but here + the
// keychain), so the contract is pinned end to end: what is read from
// secureStorage, when a boot-time refresh happens, and what a failed one does.
const store = new Map<string, string>();
vi.mock('../platform', () => ({
  platform: () => ({
    secureStorage: {
      get: async (k: string) => store.get(k) ?? null,
      set: async (k: string, v: string) => { store.set(k, v); },
      remove: async (k: string) => { store.delete(k); },
    },
    env: { consoleUrl: 'https://console.example.test' },
  }),
}));
vi.mock('../lib/oauthPkce', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/oauthPkce')>()),
  refreshTokens: vi.fn(),
}));

import { AUTH_SECURE_STORAGE_KEYS, bootstrapAuth, useAuthStore } from './authStore';
import * as oauthPkce from '../lib/oauthPkce';
import { OAuthRefreshError } from '../lib/oauthPkce';

const ME = { id: 'u1', username: 'ada', email: 'ada@example.test' };

/** A /api/auth/web-me that accepts exactly one bearer; records what it saw. */
function meEndpoint(acceptBearer: string) {
  const seen: string[] = [];
  global.fetch = vi.fn(async (_url: any, init?: any) => {
    const auth = new Headers(init?.headers).get('Authorization') ?? '';
    seen.push(auth);
    if (auth === `Bearer ${acceptBearer}`) {
      return { ok: true, status: 200, json: async () => ({ success: true, data: ME, user: ME }), text: async () => '' };
    }
    return { ok: false, status: 401, json: async () => ({}), text: async () => 'unauthorized' };
  }) as any;
  return seen;
}

beforeEach(() => {
  store.clear();
  vi.resetAllMocks();
  useAuthStore.setState({
    user: null, token: null, refreshToken: null, accessTokenExpiresAt: null,
    isAuthenticated: false, isLoading: true, connectionError: false,
    mfaEnforcement: { status: 'ok' }, signupInviteRequired: false,
    _refreshInFlight: null, sessionId: null, sessionSuperseded: false,
  });
});

describe('bootstrapAuth (cold start)', () => {
  it('restores a stored OAuth session from secureStorage and validates it as-is while the access token is live', async () => {
    store.set(AUTH_SECURE_STORAGE_KEYS.access, 'stored-a');
    store.set(AUTH_SECURE_STORAGE_KEYS.refresh, 'stored-r');
    store.set(AUTH_SECURE_STORAGE_KEYS.expiresAt, String(Date.now() + 10 * 60_000));
    store.set(AUTH_SECURE_STORAGE_KEYS.sessionId, 'sess-1');
    const seen = meEndpoint('stored-a');

    await bootstrapAuth();

    const st = useAuthStore.getState();
    expect(st.isAuthenticated).toBe(true);
    expect(st.token).toBe('stored-a');
    expect(st.refreshToken).toBe('stored-r');
    expect(st.sessionId).toBe('sess-1');
    expect(st.isLoading).toBe(false);
    expect(seen).toEqual(['Bearer stored-a']);
    expect(oauthPkce.refreshTokens).not.toHaveBeenCalled();
  });

  it('rotates FIRST when the stored access token is already expired, then validates with the new one', async () => {
    store.set(AUTH_SECURE_STORAGE_KEYS.access, 'expired-a');
    store.set(AUTH_SECURE_STORAGE_KEYS.refresh, 'stored-r');
    store.set(AUTH_SECURE_STORAGE_KEYS.expiresAt, String(Date.now() - 1000));
    (oauthPkce.refreshTokens as any).mockResolvedValue({
      accessToken: 'fresh-a', refreshToken: 'fresh-r', expiresIn: 900, scope: 'profile',
    });
    const seen = meEndpoint('fresh-a');

    await bootstrapAuth();

    const st = useAuthStore.getState();
    expect(oauthPkce.refreshTokens).toHaveBeenCalledTimes(1);
    expect((oauthPkce.refreshTokens as any).mock.calls[0][0]).toBe('stored-r');
    expect(st.isAuthenticated).toBe(true);
    expect(st.token).toBe('fresh-a');
    expect(st.refreshToken).toBe('fresh-r');
    // The expired token was never presented — no wasted 401 round trip.
    expect(seen).toEqual(['Bearer fresh-a']);
    // The rotated pair is what the NEXT cold start will read.
    expect(store.get(AUTH_SECURE_STORAGE_KEYS.access)).toBe('fresh-a');
    expect(store.get(AUTH_SECURE_STORAGE_KEYS.refresh)).toBe('fresh-r');
  });

  it('when the boot-time refresh is refused as INVALID, clears local state WITHOUT a server-side revoke', async () => {
    store.set(AUTH_SECURE_STORAGE_KEYS.access, 'expired-a');
    store.set(AUTH_SECURE_STORAGE_KEYS.refresh, 'stored-r');
    store.set(AUTH_SECURE_STORAGE_KEYS.expiresAt, String(Date.now() - 1000));
    (oauthPkce.refreshTokens as any).mockRejectedValue(
      new OAuthRefreshError('400 invalid_grant', 'invalid', 400, 'invalid_grant'),
    );
    const calls: string[] = [];
    global.fetch = vi.fn(async (url: any) => { calls.push(String(url)); return { ok: false, status: 500, json: async () => ({}), text: async () => '' }; }) as any;

    await bootstrapAuth();

    const st = useAuthStore.getState();
    expect(st.isAuthenticated).toBe(false);
    expect(st.isLoading).toBe(false);
    expect(st.token).toBeNull();
    expect(st.refreshToken).toBeNull();
    expect(store.get(AUTH_SECURE_STORAGE_KEYS.refresh)).toBeUndefined();
    // The grant is already dead server-side; never a second revoke round trip.
    expect(calls.some((u) => u.includes('/oauth/revoke'))).toBe(false);
  });

  it('when the boot-time refresh cannot REACH the server, keeps the credentials and reports a connection error', async () => {
    // Cold start on flaky Wi-Fi with an expired access token: the only copy of
    // a valid refresh token is in storage. Deleting it here would force a
    // re-login with no way to recover once connectivity returns. Instead the
    // session stays, ProtectedRoute shows "Can't connect" (token present), and
    // its retry loop (checkAuth → authedFetch → refresh) recovers it.
    store.set(AUTH_SECURE_STORAGE_KEYS.access, 'expired-a');
    store.set(AUTH_SECURE_STORAGE_KEYS.refresh, 'stored-r');
    store.set(AUTH_SECURE_STORAGE_KEYS.expiresAt, String(Date.now() - 1000));
    (oauthPkce.refreshTokens as any).mockRejectedValue(new OAuthRefreshError('offline', 'transient'));
    global.fetch = vi.fn() as any;

    await bootstrapAuth();

    const st = useAuthStore.getState();
    expect(st.isAuthenticated).toBe(false);
    expect(st.isLoading).toBe(false);
    expect(st.connectionError).toBe(true);
    expect(st.token).toBe('expired-a');
    expect(st.refreshToken).toBe('stored-r');
    expect(store.get(AUTH_SECURE_STORAGE_KEYS.refresh)).toBe('stored-r');
    expect(global.fetch).not.toHaveBeenCalled();

    // Connectivity returns: the retry path rotates and the session is back.
    (oauthPkce.refreshTokens as any).mockResolvedValue({
      accessToken: 'fresh-a', refreshToken: 'fresh-r', expiresIn: 900, scope: 'profile',
    });
    meEndpoint('fresh-a');
    await useAuthStore.getState().checkAuth();
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(useAuthStore.getState().connectionError).toBe(false);
    expect(useAuthStore.getState().refreshToken).toBe('fresh-r');
  });

  it('a refresh token with NO stored access token is a complete session: rotates first, then validates', async () => {
    // e.g. a migrated pre-unification mobile install whose access token was
    // never persisted — the refresh token alone must restore the session.
    store.set(AUTH_SECURE_STORAGE_KEYS.refresh, 'stored-r');
    (oauthPkce.refreshTokens as any).mockResolvedValue({
      accessToken: 'fresh-a', refreshToken: 'fresh-r', expiresIn: 900, scope: 'profile',
    });
    const seen = meEndpoint('fresh-a');

    await bootstrapAuth();

    expect(oauthPkce.refreshTokens).toHaveBeenCalledWith('stored-r');
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(seen).toEqual(['Bearer fresh-a']);
  });

  it('keeps a pre-migration 30-day session JWT working until it expires naturally', async () => {
    store.set(AUTH_SECURE_STORAGE_KEYS.legacy, 'legacy-jwt');
    const seen = meEndpoint('legacy-jwt');

    await bootstrapAuth();

    const st = useAuthStore.getState();
    expect(st.isAuthenticated).toBe(true);
    expect(st.token).toBe('legacy-jwt');
    expect(st.refreshToken).toBeNull();
    expect(seen).toEqual(['Bearer legacy-jwt']);
    expect(oauthPkce.refreshTokens).not.toHaveBeenCalled();
  });

  it('UPGRADES a pre-migration session JWT to a refresh-token session, so it never hits the 30-day cliff', async () => {
    // Regression: a session minted before the OAuth migration was carried
    // as-is, renewed by nothing, and signed the admin out mid-work exactly 30
    // days after their last password login.
    store.set(AUTH_SECURE_STORAGE_KEYS.legacy, 'legacy-jwt');
    const upgradeLegacySession = vi.fn(async () => ({
      accessToken: 'oauth-a', refreshToken: 'oauth-r', expiresIn: 900, scope: 'profile',
    }));
    const seen = meEndpoint('oauth-a');

    await bootstrapAuth({ upgradeLegacySession });

    expect(upgradeLegacySession).toHaveBeenCalledWith('legacy-jwt');
    const st = useAuthStore.getState();
    expect(st.isAuthenticated).toBe(true);
    expect(st.token).toBe('oauth-a');
    expect(st.refreshToken).toBe('oauth-r');
    expect(st.isLoading).toBe(false);
    expect(seen).toEqual(['Bearer oauth-a']);
    expect(store.get(AUTH_SECURE_STORAGE_KEYS.refresh)).toBe('oauth-r');
    expect(store.get(AUTH_SECURE_STORAGE_KEYS.access)).toBe('oauth-a');
    expect(store.has(AUTH_SECURE_STORAGE_KEYS.legacy)).toBe(false);
  });

  it('when the upgrade fails, keeps the legacy session exactly as before (retried next boot)', async () => {
    store.set(AUTH_SECURE_STORAGE_KEYS.legacy, 'legacy-jwt');
    const upgradeLegacySession = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    const seen = meEndpoint('legacy-jwt');

    await bootstrapAuth({ upgradeLegacySession });

    const st = useAuthStore.getState();
    expect(st.isAuthenticated).toBe(true);
    expect(st.token).toBe('legacy-jwt');
    expect(st.refreshToken).toBeNull();
    expect(seen).toEqual(['Bearer legacy-jwt']);
    expect(store.get(AUTH_SECURE_STORAGE_KEYS.legacy)).toBe('legacy-jwt');
  });

  it('adopts the session a sibling tab already upgraded to instead of minting a second, competing one', async () => {
    // Two tabs boot on the same legacy token. The second must not upgrade it
    // again: its pair would overwrite the first tab's in shared storage, and the
    // first tab would read as superseded at its next refresh.
    store.set(AUTH_SECURE_STORAGE_KEYS.legacy, 'legacy-jwt');
    const upgradeLegacySession = vi.fn(async () => {
      // The sibling wins the race between our storage read and the lock.
      store.set(AUTH_SECURE_STORAGE_KEYS.sessionId, 'sibling-sess');
      store.set(AUTH_SECURE_STORAGE_KEYS.access, 'sibling-a');
      store.set(AUTH_SECURE_STORAGE_KEYS.refresh, 'sibling-r');
      store.set(AUTH_SECURE_STORAGE_KEYS.expiresAt, String(Date.now() + 10 * 60_000));
      store.delete(AUTH_SECURE_STORAGE_KEYS.legacy);
      return { accessToken: 'mine-a', refreshToken: 'mine-r', expiresIn: 900, scope: 'profile' };
    });
    const seen = meEndpoint('sibling-a');

    // First boot: the "sibling" upgrade lands mid-flight, so this tab's own
    // pair is discarded and it adopts what storage now holds.
    await bootstrapAuth({ upgradeLegacySession });

    const st = useAuthStore.getState();
    expect(st.token).toBe('sibling-a');
    expect(st.refreshToken).toBe('sibling-r');
    expect(st.sessionId).toBe('sibling-sess');
    expect(st.isAuthenticated).toBe(true);
    expect(seen).toEqual(['Bearer sibling-a']);
    expect(store.get(AUTH_SECURE_STORAGE_KEYS.refresh)).toBe('sibling-r');
  });

  it('adopting re-boots ONCE and never re-attempts the upgrade, even if storage now holds another legacy token', async () => {
    // Pathological storage: a sibling swapped in a DIFFERENT legacy token rather
    // than an OAuth session. Re-running the upgrade could loop; instead this tab
    // boots once more on whatever storage holds and stops.
    store.set(AUTH_SECURE_STORAGE_KEYS.legacy, 'legacy-jwt');
    const upgradeLegacySession = vi.fn(async () => {
      store.set(AUTH_SECURE_STORAGE_KEYS.legacy, 'other-legacy-jwt');
      return { accessToken: 'mine-a', refreshToken: 'mine-r', expiresIn: 900, scope: 'profile' };
    });
    const seen = meEndpoint('other-legacy-jwt');

    await bootstrapAuth({ upgradeLegacySession });

    expect(upgradeLegacySession).toHaveBeenCalledTimes(1);
    const st = useAuthStore.getState();
    expect(st.token).toBe('other-legacy-jwt');
    expect(st.refreshToken).toBeNull();
    expect(st.isAuthenticated).toBe(true);
    expect(seen).toEqual(['Bearer other-legacy-jwt']);
    expect(store.has(AUTH_SECURE_STORAGE_KEYS.refresh)).toBe(false);
  });

  it('with nothing stored resolves to a signed-out, finished-loading state without touching the network', async () => {
    global.fetch = vi.fn() as any;

    await bootstrapAuth();

    const st = useAuthStore.getState();
    expect(st.isAuthenticated).toBe(false);
    expect(st.isLoading).toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
