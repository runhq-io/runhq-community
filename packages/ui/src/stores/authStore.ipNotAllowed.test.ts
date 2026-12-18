/**
 * An IP-allowlist refusal must never cost the user their session: the same
 * tokens work again from an allowed network. Covers refresh, checkAuth,
 * bootstrap, logout and the blocked screen's "Try again".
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

import { bootstrapAuth, useAuthStore } from './authStore';
import { useNetworkBlockStore } from './networkBlockStore';
import { retryNetworkAccess } from '../lib/networkAccess';
import { refreshTokens } from '../lib/oauthPkce';

const refusal = { error: 'IP_NOT_ALLOWED', ip: '203.0.113.7', workspaces: [{ id: 'ws_1', name: 'Acme HQ' }] };
const refused = () => new Response(JSON.stringify(refusal), { status: 403, headers: { 'Content-Type': 'application/json' } });
const me = () => new Response(JSON.stringify({ user: { id: 'u1', email: 'a@b.c', name: 'A' } }), { status: 200 });

function seedSession(opts: { expired?: boolean } = {}) {
  const expiresAt = opts.expired ? Date.now() - 1000 : Date.now() + 10 * 60_000;
  store.set('oauth_access_token', 'access-1');
  store.set('oauth_refresh_token', 'refresh-1');
  store.set('oauth_access_expires_at', String(expiresAt));
  store.set('oauth_session_id', 'sess-1');
}

beforeEach(() => {
  store.clear();
  useNetworkBlockStore.setState({ block: null, reports: 0 });
  useAuthStore.setState({
    user: null, token: null, refreshToken: null, accessTokenExpiresAt: null,
    isAuthenticated: false, isLoading: true, connectionError: false,
    mfaEnforcement: { status: 'ok' }, signupInviteRequired: false,
    _refreshInFlight: null, sessionId: null, sessionSuperseded: false,
  });
});

afterEach(() => vi.restoreAllMocks());

describe('refreshTokens', () => {
  it('a 403 IP_NOT_ALLOWED from /oauth/token is network_blocked, carrying the refusal', async () => {
    global.fetch = vi.fn(async () => refused()) as any;
    await expect(refreshTokens('refresh-1')).rejects.toMatchObject({ kind: 'network_blocked', network: refusal });
  });
});

describe('IP_NOT_ALLOWED keeps the session', () => {
  it('refresh() → blocked: tokens stay in storage and state, refusal is reported', async () => {
    seedSession();
    useAuthStore.setState({ token: 'access-1', refreshToken: 'refresh-1', sessionId: 'sess-1', accessTokenExpiresAt: Date.now() - 1 });
    store.set('oauth_access_expires_at', String(Date.now() - 1)); // due: a real rotation is attempted
    global.fetch = vi.fn(async () => refused()) as any;

    expect(await useAuthStore.getState().refresh()).toBe('blocked');
    expect(useNetworkBlockStore.getState().block).toEqual(refusal);
    expect(useAuthStore.getState().refreshToken).toBe('refresh-1');
    expect(store.get('oauth_refresh_token')).toBe('refresh-1');
  });

  it('checkAuth: a 403 IP_NOT_ALLOWED from web-me is NOT a logout', async () => {
    seedSession();
    useAuthStore.setState({ token: 'access-1', refreshToken: 'refresh-1', sessionId: 'sess-1' });
    global.fetch = vi.fn(async () => refused()) as any;
    const logout = vi.spyOn(useAuthStore.getState(), 'logout');

    await useAuthStore.getState().checkAuth();

    expect(logout).not.toHaveBeenCalled();
    expect(useAuthStore.getState()).toMatchObject({ token: 'access-1', refreshToken: 'refresh-1', isLoading: false, connectionError: false });
    expect(store.get('oauth_refresh_token')).toBe('refresh-1');
    expect(useNetworkBlockStore.getState().block).toEqual(refusal);
  });

  it('checkAuth: an ordinary 403 still signs out (unchanged)', async () => {
    seedSession();
    useAuthStore.setState({ token: 'access-1', refreshToken: 'refresh-1', sessionId: 'sess-1' });
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 })) as any;
    await useAuthStore.getState().checkAuth();
    expect(useAuthStore.getState().token).toBeNull();
    expect(useNetworkBlockStore.getState().block).toBeNull();
  });

  it('bootstrap with an expired access token and a blocked refresh keeps every credential', async () => {
    seedSession({ expired: true });
    global.fetch = vi.fn(async () => refused()) as any;

    await bootstrapAuth();

    expect(useAuthStore.getState()).toMatchObject({ token: 'access-1', refreshToken: 'refresh-1', isLoading: false, isAuthenticated: false });
    expect(store.get('oauth_refresh_token')).toBe('refresh-1');
    expect(store.get('oauth_access_token')).toBe('access-1');
    expect(useNetworkBlockStore.getState().block).toEqual(refusal);
  });

  it('logout clears the block (it belonged to the session that ended)', async () => {
    useNetworkBlockStore.getState().report(refusal as any);
    global.fetch = vi.fn(async () => new Response('{}', { status: 200 })) as any;
    await useAuthStore.getState().logout({ skipRevoke: true });
    expect(useNetworkBlockStore.getState().block).toBeNull();
  });
});

describe('retryNetworkAccess', () => {
  beforeEach(() => {
    seedSession();
    useAuthStore.setState({ token: 'access-1', refreshToken: 'refresh-1', sessionId: 'sess-1' });
    useNetworkBlockStore.getState().report(refusal as any);
  });

  it('refused again → stays blocked, still signed in', async () => {
    global.fetch = vi.fn(async () => refused()) as any;
    expect(await retryNetworkAccess()).toBe(false);
    expect(useNetworkBlockStore.getState().block).toEqual(refusal);
    expect(useAuthStore.getState().token).toBe('access-1');
  });

  it('let through → clears the block and the session is live', async () => {
    global.fetch = vi.fn(async () => me()) as any;
    expect(await retryNetworkAccess()).toBe(true);
    expect(useNetworkBlockStore.getState().block).toBeNull();
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
  });
});

describe('logout ends the refusal with the session', () => {
  it('clears the block BEFORE anything that can hang or throw (a stuck /oauth/revoke)', async () => {
    seedSession();
    useAuthStore.setState({ token: 'access-1', refreshToken: 'refresh-1', sessionId: 'sess-1', isAuthenticated: true });
    useNetworkBlockStore.getState().report(refusal as any);
    global.fetch = vi.fn(() => new Promise<Response>(() => {})) as any; // revoke never answers
    void useAuthStore.getState().logout();
    await Promise.resolve();
    expect(useNetworkBlockStore.getState().block).toBeNull();
  });

  it('clears the block even when storage fails mid-logout', async () => {
    seedSession();
    useAuthStore.setState({ token: 'access-1', refreshToken: 'refresh-1', sessionId: 'sess-1', isAuthenticated: true });
    useNetworkBlockStore.getState().report(refusal as any);
    global.fetch = vi.fn(async () => new Response(null, { status: 200 })) as any;
    const { platform } = await import('../platform');
    vi.spyOn(platform().secureStorage, 'remove').mockRejectedValueOnce(new Error('keychain locked'));
    await useAuthStore.getState().logout().catch(() => {});
    expect(useNetworkBlockStore.getState().block).toBeNull();
  });
});
