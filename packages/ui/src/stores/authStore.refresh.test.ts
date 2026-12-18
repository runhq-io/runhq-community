import { beforeEach, describe, expect, it, vi } from 'vitest';

// Configure a fake platform before importing the store.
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

// Spy on oauthPkce.refreshTokens.
vi.mock('../lib/oauthPkce', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/oauthPkce')>()),
  refreshTokens: vi.fn(),
}));

import { useAuthStore } from './authStore';
import * as oauthPkce from '../lib/oauthPkce';
import { OAuthRefreshError } from '../lib/oauthPkce';

beforeEach(() => {
  store.clear();
  vi.resetAllMocks();
  useAuthStore.setState({
    user: null, token: null, refreshToken: null, accessTokenExpiresAt: null,
    isAuthenticated: false, isLoading: false, connectionError: false,
    mfaEnforcement: { status: 'ok' }, signupInviteRequired: false,
    // Reset the coalescing promise alongside the store — it now lives in state
    // (not a module variable) so a leaked in-flight refresh can't bleed into the
    // next test / HMR generation.
    _refreshInFlight: null,
    sessionId: null,
    sessionSuperseded: false,
  });
});

describe('useAuthStore.refresh', () => {
  it("returns 'none' when there is no refresh token", async () => {
    const ok = await useAuthStore.getState().refresh();
    expect(ok).toBe('none');
  });

  it('rotates tokens and updates store + storage', async () => {
    store.set('oauth_refresh_token', 'old-r'); // storage is the source of truth
    useAuthStore.setState({ refreshToken: 'old-r' });
    (oauthPkce.refreshTokens as any).mockResolvedValue({
      accessToken: 'new-a', refreshToken: 'new-r', expiresIn: 900, scope: 'profile',
    });
    const ok = await useAuthStore.getState().refresh();
    expect(ok).toBe('ok');
    expect(useAuthStore.getState().token).toBe('new-a');
    expect(useAuthStore.getState().refreshToken).toBe('new-r');
    expect(store.get('oauth_access_token')).toBe('new-a');
    expect(store.get('oauth_refresh_token')).toBe('new-r');
  });

  it('an unclassified refresh failure is TRANSIENT (credentials kept — validity unknown)', async () => {
    store.set('oauth_refresh_token', 'old-r');
    useAuthStore.setState({ refreshToken: 'old-r' });
    (oauthPkce.refreshTokens as any).mockRejectedValue(new Error('boom'));
    const ok = await useAuthStore.getState().refresh();
    expect(ok).toBe('transient');
  });

  it("'invalid': the server ruled the grant dead → credentials may be cleared by the caller", async () => {
    store.set('oauth_refresh_token', 'old-r');
    useAuthStore.setState({ refreshToken: 'old-r' });
    (oauthPkce.refreshTokens as any).mockRejectedValue(
      new OAuthRefreshError('400 invalid_grant', 'invalid', 400, 'invalid_grant'),
    );
    expect(await useAuthStore.getState().refresh()).toBe('invalid');
  });

  it("'transient': the server was unreachable (network / 429 / 5xx) → the refresh token is KEPT", async () => {
    store.set('oauth_refresh_token', 'old-r');
    useAuthStore.setState({ refreshToken: 'old-r', token: 'stale-a' });
    (oauthPkce.refreshTokens as any).mockRejectedValue(new OAuthRefreshError('503', 'transient', 503));
    expect(await useAuthStore.getState().refresh()).toBe('transient');
    // Nothing was cleared: the token is presumed valid until the server says otherwise.
    expect(useAuthStore.getState().refreshToken).toBe('old-r');
    expect(store.get('oauth_refresh_token')).toBe('old-r');
  });

  it('proactively schedules a refresh shortly before the access token expires', async () => {
    vi.useFakeTimers();
    try {
      store.set('oauth_refresh_token', 'r1');
      useAuthStore.setState({ refreshToken: 'r1' });
      (oauthPkce.refreshTokens as any).mockResolvedValue({
        accessToken: 'a2', refreshToken: 'r2', expiresIn: 900, scope: 'profile',
      });
      // First refresh sets accessTokenExpiresAt (now + 900s) and arms the
      // pre-expiry timer (fires ~60s before expiry, i.e. at ~840s).
      await useAuthStore.getState().refresh();
      (oauthPkce.refreshTokens as any).mockClear();

      // Nothing yet well before the lead window...
      await vi.advanceTimersByTimeAsync(800 * 1000);
      expect(oauthPkce.refreshTokens).not.toHaveBeenCalled();
      // ...but it fires once we cross into the last ~60s.
      await vi.advanceTimersByTimeAsync(45 * 1000);
      expect(oauthPkce.refreshTokens).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('coalesces concurrent calls into one /oauth/token request', async () => {
    store.set('oauth_refresh_token', 'old-r');
    useAuthStore.setState({ refreshToken: 'old-r' });
    (oauthPkce.refreshTokens as any).mockResolvedValue({
      accessToken: 'new-a', refreshToken: 'new-r', expiresIn: 900, scope: 'profile',
    });

    // Two concurrent callers — both should share the same in-flight promise.
    const p1 = useAuthStore.getState().refresh();
    const p2 = useAuthStore.getState().refresh();
    const [ok1, ok2] = await Promise.all([p1, p2]);
    expect(ok1).toBe('ok');
    expect(ok2).toBe('ok');
    // The whole point: only ONE network call despite two refresh() invocations.
    expect(oauthPkce.refreshTokens).toHaveBeenCalledTimes(1);

    // A NEW call after the in-flight one resolves ADOPTS the freshly-stored
    // token (it isn't near expiry yet) rather than rotating a second time.
    await useAuthStore.getState().refresh();
    expect(oauthPkce.refreshTokens).toHaveBeenCalledTimes(1);
  });

  it('adopts a sibling tab\'s rotated tokens from storage instead of replaying a stale one', async () => {
    // Same session (matching session id): another tab already refreshed and wrote
    // fresh tokens to shared storage. This tab still holds the OLD refresh token
    // in memory. It must NOT present the stale token (the server would treat it
    // as reuse and revoke the whole family) — it should pick up the sibling's.
    const freshExpiry = Date.now() + 900_000;
    store.set('oauth_access_token', 'sibling-access');
    store.set('oauth_refresh_token', 'sibling-refresh');
    store.set('oauth_access_expires_at', String(freshExpiry));
    store.set('oauth_session_id', 'sess-alice');
    useAuthStore.setState({ refreshToken: 'stale-in-memory-r', token: 'stale-a', sessionId: 'sess-alice' });

    const ok = await useAuthStore.getState().refresh();

    expect(ok).toBe('ok');
    expect(oauthPkce.refreshTokens).not.toHaveBeenCalled(); // no network, no stale replay
    expect(useAuthStore.getState().token).toBe('sibling-access');
    expect(useAuthStore.getState().refreshToken).toBe('sibling-refresh');
  });

  it('REFUSES to adopt tokens belonging to a different session (no identity switch)', async () => {
    // Tab A is Alice with an expired access token. Tab B logged out and logged in
    // as Bob, writing Bob's tokens + a NEW session id. Tab A must not adopt Bob's
    // bearer (authedFetch would replay Alice's request as Bob), and must not
    // clear Bob's storage.
    store.set('oauth_access_token', 'bob-access');
    store.set('oauth_refresh_token', 'bob-refresh');
    store.set('oauth_access_expires_at', String(Date.now() + 900_000));
    store.set('oauth_session_id', 'sess-bob');
    useAuthStore.setState({ refreshToken: 'alice-r', token: 'alice-a', sessionId: 'sess-alice' });

    const ok = await useAuthStore.getState().refresh();

    expect(ok).toBe('superseded');                                   // no retry with Bob's token
    expect(oauthPkce.refreshTokens).not.toHaveBeenCalled();
    expect(useAuthStore.getState().token).not.toBe('bob-access');
    expect(useAuthStore.getState().sessionSuperseded).toBe(true);
    // Bob's credentials must survive untouched.
    expect(store.get('oauth_access_token')).toBe('bob-access');
    expect(store.get('oauth_session_id')).toBe('sess-bob');
  });

  it('a tab with NO session id refuses to adopt a keyed session (pre-upgrade tokens)', async () => {
    // Codex gap: gating only on `mySessionId &&` let an upgraded tab carrying
    // pre-session-id tokens adopt Bob's freshly-written credentials.
    store.set('oauth_access_token', 'bob-access');
    store.set('oauth_refresh_token', 'bob-refresh');
    store.set('oauth_access_expires_at', String(Date.now() + 900_000));
    store.set('oauth_session_id', 'sess-bob');
    useAuthStore.setState({ refreshToken: 'legacy-r', token: 'legacy-a', sessionId: null });

    const ok = await useAuthStore.getState().refresh();

    expect(ok).toBe('superseded');
    expect(useAuthStore.getState().token).not.toBe('bob-access');
    expect(useAuthStore.getState().sessionSuperseded).toBe(true);
    expect(store.get('oauth_access_token')).toBe('bob-access'); // untouched
  });

  it('backfills a session id on refresh for an unkeyed (pre-upgrade) session', async () => {
    store.set('oauth_refresh_token', 'storage-r');
    store.set('oauth_access_expires_at', String(Date.now() + 1000)); // due for refresh
    useAuthStore.setState({ refreshToken: 'storage-r', sessionId: null });
    (oauthPkce.refreshTokens as any).mockResolvedValue({
      accessToken: 'a', refreshToken: 'r2', expiresIn: 900, scope: 'profile',
    });

    expect(await useAuthStore.getState().refresh()).toBe('ok');

    const backfilled = store.get('oauth_session_id');
    expect(backfilled).toBeTruthy();
    expect(useAuthStore.getState().sessionId).toBe(backfilled);
  });

  it('treats a session cleared by another tab as superseded (does not replay a revoked token)', async () => {
    // Tab B logged out: storage (incl. session id) is gone. Tab A must not fall
    // back to its in-memory refresh token — presenting an already-revoked token
    // would trip server-side reuse detection and nuke the user's other sessions.
    useAuthStore.setState({ refreshToken: 'alice-r', token: 'alice-a', sessionId: 'sess-alice' });

    const ok = await useAuthStore.getState().refresh();

    expect(ok).toBe('superseded');
    expect(oauthPkce.refreshTokens).not.toHaveBeenCalled();
    expect(useAuthStore.getState().sessionSuperseded).toBe(true);
  });

  it('abandonSupersededSession clears in-memory state but leaves shared storage alone', async () => {
    store.set('oauth_access_token', 'bob-access');
    store.set('oauth_session_id', 'sess-bob');
    useAuthStore.setState({ token: 'alice-a', isAuthenticated: true, sessionSuperseded: true });

    useAuthStore.getState().abandonSupersededSession();

    expect(useAuthStore.getState().token).toBeNull();
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(store.get('oauth_access_token')).toBe('bob-access'); // untouched
    expect(store.get('oauth_session_id')).toBe('sess-bob');
  });

  it('refreshes with the token from STORAGE (not stale memory) when a rotation is actually due', async () => {
    // Storage holds the latest refresh token; the in-memory one is stale.
    store.set('oauth_refresh_token', 'storage-r');
    store.set('oauth_access_expires_at', String(Date.now() + 1000)); // due for refresh
    useAuthStore.setState({ refreshToken: 'stale-in-memory-r' });
    (oauthPkce.refreshTokens as any).mockResolvedValue({
      accessToken: 'a', refreshToken: 'r2', expiresIn: 900, scope: 'profile',
    });

    await useAuthStore.getState().refresh();

    expect(oauthPkce.refreshTokens).toHaveBeenCalledWith('storage-r');
  });

  it('discards an in-flight refresh if logout lands first (no session resurrection)', async () => {
    store.set('oauth_refresh_token', 'old-r');
    useAuthStore.setState({ refreshToken: 'old-r', token: 'old-a' });
    let releaseRefresh: (v: any) => void = () => {};
    (oauthPkce.refreshTokens as any).mockReturnValue(
      new Promise((resolve) => { releaseRefresh = resolve; }),
    );
    global.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({}) })) as any;

    const refreshing = useAuthStore.getState().refresh();
    await useAuthStore.getState().logout();          // logout while refresh is in flight
    releaseRefresh({ accessToken: 'resurrected-a', refreshToken: 'resurrected-r', expiresIn: 900 });

    expect(await refreshing).toBe('none');             // result discarded
    // Storage must NOT have been repopulated by the late refresh.
    expect(store.get('oauth_access_token')).toBeUndefined();
    expect(store.get('oauth_refresh_token')).toBeUndefined();
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });

  it('undoes its own storage writes if logout raced past the pre-write epoch check', async () => {
    // skipRevoke logout clears storage with no network hop, so it can land
    // between the refresh's epoch check and its writes. The post-write re-check
    // must remove the resurrected keys.
    store.set('oauth_refresh_token', 'old-r');
    useAuthStore.setState({ refreshToken: 'old-r', token: 'old-a' });
    let releaseRefresh: (v: any) => void = () => {};
    (oauthPkce.refreshTokens as any).mockReturnValue(
      new Promise((resolve) => { releaseRefresh = resolve; }),
    );

    const refreshing = useAuthStore.getState().refresh();
    await useAuthStore.getState().logout({ skipRevoke: true });
    releaseRefresh({ accessToken: 'a', refreshToken: 'r', expiresIn: 900 });

    expect(await refreshing).toBe('none');
    expect(store.get('oauth_access_token')).toBeUndefined();
    expect(store.get('oauth_refresh_token')).toBeUndefined();
  });
});

describe('useAuthStore.logout', () => {
  it('revokes BOTH the refresh token and the access JWT', async () => {
    useAuthStore.setState({ refreshToken: 'r1', token: 'a1' });
    const revoked: string[] = [];
    global.fetch = vi.fn(async (_url: any, init: any) => {
      revoked.push(new URLSearchParams(init.body).get('token') as string);
      return { ok: true, status: 200, json: async () => ({}) };
    }) as any;

    await useAuthStore.getState().logout();

    expect(revoked.sort()).toEqual(['a1', 'r1']);
  });

  it('revokes the refresh token storage holds NOW — a sibling tab\'s successor — not only this tab\'s copy', async () => {
    // Tab A rotated the shared refresh token (storage: successor-r) while tab B
    // still remembers the parent (old-r). B logs out. Revoking only old-r
    // would end nothing: the server already rotated it away, and the successor
    // A wrote back keeps A signed in. B must revoke what storage holds now.
    store.set('oauth_refresh_token', 'successor-r');
    store.set('oauth_access_token', 'successor-a');
    useAuthStore.setState({ refreshToken: 'old-r', token: 'old-a' });
    const revoked: string[] = [];
    global.fetch = vi.fn(async (_url: any, init: any) => {
      revoked.push(new URLSearchParams(init.body).get('token') as string);
      return { ok: true, status: 200, json: async () => ({}) };
    }) as any;

    await useAuthStore.getState().logout();

    expect(revoked.sort()).toEqual(['old-a', 'old-r', 'successor-r']);
    expect(store.get('oauth_refresh_token')).toBeUndefined();
    expect(store.get('oauth_access_token')).toBeUndefined();
  });

  it('serializes with a cross-tab refresh on the Web Lock (revokes the successor once the rotation lands)', async () => {
    // A minimal Web Locks fake: one named lock, FIFO. The "sibling tab" holds it
    // mid-rotation; logout must queue behind it, then revoke what the sibling
    // wrote to storage before releasing.
    let chain: Promise<unknown> = Promise.resolve();
    const request = (_name: string, cb: () => Promise<unknown>) => {
      const run = chain.then(cb);
      chain = run.catch(() => undefined);
      return run;
    };
    Object.defineProperty(globalThis.navigator, 'locks', { value: { request }, configurable: true });
    try {
      let releaseSibling!: () => void;
      const siblingHolding = request('runhq-auth-refresh', () => new Promise<void>((r) => { releaseSibling = r; }));

      store.set('oauth_refresh_token', 'old-r');
      useAuthStore.setState({ refreshToken: 'old-r', token: 'old-a' });
      const revoked: string[] = [];
      global.fetch = vi.fn(async (_url: any, init: any) => {
        revoked.push(new URLSearchParams(init.body).get('token') as string);
        return { ok: true, status: 200, json: async () => ({}) };
      }) as any;

      const loggingOut = useAuthStore.getState().logout();
      await new Promise((r) => setTimeout(r, 0));
      expect(revoked).toEqual([]); // queued behind the sibling's lock — nothing revoked yet

      // The sibling finishes its rotation: writes the successor, releases the lock.
      store.set('oauth_refresh_token', 'successor-r');
      releaseSibling();
      await siblingHolding;
      await loggingOut;

      expect(revoked).toContain('successor-r');
      expect(store.get('oauth_refresh_token')).toBeUndefined();
    } finally {
      delete (globalThis.navigator as any).locks;
    }
  });

  it('on a superseded tab, logout revokes OUR tokens but never deletes the new session\'s storage', async () => {
    store.set('oauth_access_token', 'bob-access');
    store.set('oauth_refresh_token', 'bob-refresh');
    store.set('oauth_session_id', 'sess-bob');
    useAuthStore.setState({
      token: 'alice-a', refreshToken: 'alice-r', sessionId: 'sess-alice', sessionSuperseded: true,
    });
    const revoked: string[] = [];
    global.fetch = vi.fn(async (_u: any, init: any) => {
      revoked.push(new URLSearchParams(init.body).get('token') as string);
      return { ok: true, status: 200, json: async () => ({}) };
    }) as any;

    await useAuthStore.getState().logout();

    expect(revoked.sort()).toEqual(['alice-a', 'alice-r']); // only our own credentials
    expect(useAuthStore.getState().token).toBeNull();
    // Bob's session survives.
    expect(store.get('oauth_access_token')).toBe('bob-access');
    expect(store.get('oauth_refresh_token')).toBe('bob-refresh');
    expect(store.get('oauth_session_id')).toBe('sess-bob');
  });

  it('skipRevoke performs a purely local clear (no revoke calls)', async () => {
    useAuthStore.setState({ refreshToken: 'r1', token: 'a1' });
    const calls: string[] = [];
    global.fetch = vi.fn(async (url: any) => {
      calls.push(String(url));
      return { ok: true, status: 200, json: async () => ({}) };
    }) as any;

    await useAuthStore.getState().logout({ skipRevoke: true });

    expect(calls.some((u) => u.includes('/oauth/revoke'))).toBe(false);
    expect(useAuthStore.getState().token).toBeNull();
  });
});

describe('useAuthStore.checkAuth', () => {
  it('on a 401 clears local state WITHOUT server-side revoke (no double-logout)', async () => {
    // A refresh token is present; authedFetch will try to refresh on the 401 and
    // fail, then return the 401 to checkAuth. checkAuth must clear locally but
    // must NOT POST /oauth/revoke — revoking a possibly-still-valid refresh token
    // on a transient failure could permanently kill a good session.
    useAuthStore.setState({ token: 'stale-access', refreshToken: 'still-here', isAuthenticated: true });
    (oauthPkce.refreshTokens as any).mockRejectedValue(new Error('refresh failed'));

    const calls: string[] = [];
    global.fetch = vi.fn(async (url: any) => {
      calls.push(String(url));
      return { ok: false, status: 401, text: async () => 'unauthorized', json: async () => ({}) };
    }) as any;

    await useAuthStore.getState().checkAuth();

    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().token).toBeNull();
    expect(useAuthStore.getState().refreshToken).toBeNull();
    // The fix: no /oauth/revoke call despite holding a refresh token.
    expect(calls.some((u) => u.includes('/oauth/revoke'))).toBe(false);
  });

  it('on a superseded session must NOT delete the new session\'s storage', async () => {
    // Regression Codex caught: authedFetch.fail() correctly avoided logout(), but
    // checkAuth then ran its own logout({skipRevoke}) and wiped Bob's tokens.
    store.set('oauth_access_token', 'bob-access');
    store.set('oauth_refresh_token', 'bob-refresh');
    store.set('oauth_session_id', 'sess-bob');
    useAuthStore.setState({
      token: 'alice-a', refreshToken: 'alice-r', sessionId: 'sess-alice', isAuthenticated: true,
    });
    global.fetch = vi.fn(async () => ({
      ok: false, status: 401, text: async () => 'unauthorized', json: async () => ({}),
    })) as any;

    await useAuthStore.getState().checkAuth();

    expect(useAuthStore.getState().isAuthenticated).toBe(false); // this tab drops out
    // Bob's credentials survive.
    expect(store.get('oauth_access_token')).toBe('bob-access');
    expect(store.get('oauth_refresh_token')).toBe('bob-refresh');
    expect(store.get('oauth_session_id')).toBe('sess-bob');
  });
});

describe('useAuthStore.completeOAuthLogin', () => {
  it('publishes the session id BEFORE the tokens (no mixed-key window for siblings)', async () => {
    const writeOrder: string[] = [];
    const realSet = store.set.bind(store);
    // Record the order keys become visible in shared storage.
    (store as any).set = (k: string, v: string) => { writeOrder.push(k); return realSet(k, v); };
    global.fetch = vi.fn(async () => ({
      ok: true, status: 200, json: async () => ({ user: { id: 'u1', email: 'x@y.test', name: 'X' } }),
    })) as any;

    await useAuthStore.getState().completeOAuthLogin({ accessToken: 'a1', refreshToken: 'r1', expiresIn: 900 });

    (store as any).set = realSet;
    // A sibling must never see the new bearer under an old/absent session id.
    expect(writeOrder.indexOf('oauth_session_id')).toBeLessThan(writeOrder.indexOf('oauth_access_token'));
    expect(writeOrder.indexOf('oauth_session_id')).toBeLessThan(writeOrder.indexOf('oauth_refresh_token'));
  });

  it('persists tokens and clears the legacy auth_token entry', async () => {
    store.set('auth_token', 'legacy-leftover');
    // Stub fetch so checkAuth's network call succeeds with a user.
    global.fetch = vi.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({ user: { id: 'u1', email: 'x@y.test', name: 'X' } }),
    })) as any;
    await useAuthStore.getState().completeOAuthLogin({
      accessToken: 'a1', refreshToken: 'r1', expiresIn: 900,
    });
    expect(store.get('oauth_access_token')).toBe('a1');
    expect(store.get('oauth_refresh_token')).toBe('r1');
    expect(store.get('auth_token')).toBeUndefined();
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
  });
});
