import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureAuthBackend, useAuthStore } from '../stores/authStore';
import {
  changeLocalPassword,
  exchangeOwnerToken,
  inviteLocalAccount,
  localAuthBackend,
  localCsrfHeaders,
  localLogin,
  parseLocalAuthState,
  requestPreviewTicket,
  resetLocalAuthForTests,
  takeOwnerTokenFromUrl,
  useLocalAuthStore,
} from './localAuth';

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown; credentials?: RequestCredentials };

/** A local server: answers by `METHOD path`, records every request. */
function fakeServer(routes: Record<string, (body: unknown) => { status?: number; body: unknown }>) {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, headers: (init.headers ?? {}) as Record<string, string>, body, credentials: init.credentials });
    const route = routes[`${method} ${url}`];
    if (!route) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    const answer = route(body);
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

const SIGNED_OUT = { mode: 'local', setupRequired: false, user: null, csrfToken: 'csrf-1' };
const OWNER = { id: 'u1', email: 'o@example.com', name: 'Olive', role: 'owner' };

beforeEach(() => {
  resetLocalAuthForTests();
  useAuthStore.setState({ user: null, isAuthenticated: false, isLoading: true, token: null, connectionError: false });
});

afterEach(() => {
  configureAuthBackend(null);
  vi.unstubAllGlobals();
});

describe('takeOwnerTokenFromUrl', () => {
  it('takes the token off `/?token=` and rewrites the address without it', () => {
    const replaceState = vi.fn();
    const token = takeOwnerTokenFromUrl({ href: 'http://localhost:61987/?token=abc123&x=1#h' }, { replaceState, state: { k: 1 } });
    expect(token).toBe('abc123');
    expect(replaceState).toHaveBeenCalledWith({ k: 1 }, '', '/?x=1#h');
  });

  it('leaves an address with nothing else as the bare path', () => {
    const replaceState = vi.fn();
    takeOwnerTokenFromUrl({ href: 'http://localhost/?token=abc' }, { replaceState, state: null });
    expect(replaceState).toHaveBeenCalledWith(null, '', '/');
  });

  it('is null, and touches nothing, without a token or on another page (an invite link keeps its own)', () => {
    const replaceState = vi.fn();
    expect(takeOwnerTokenFromUrl({ href: 'http://localhost/server/s1' }, { replaceState, state: null })).toBeNull();
    expect(takeOwnerTokenFromUrl({ href: 'http://localhost/invite/accept?token=inv' }, { replaceState, state: null })).toBeNull();
    expect(replaceState).not.toHaveBeenCalled();
  });
});

describe('parseLocalAuthState', () => {
  it('reads the state and normalises a user without a known role to member', () => {
    expect(parseLocalAuthState({ setupRequired: true, user: null, csrfToken: 'c' })).toEqual({ mode: 'local', setupRequired: true, user: null, csrfToken: 'c' });
    expect(parseLocalAuthState({ user: { id: 'u', email: 'e@x', name: '', role: 'root' } }).user).toEqual({ id: 'u', email: 'e@x', name: 'e@x', role: 'member' });
  });
});

describe('the local auth backend', () => {
  it('publishes the session to the shared auth store: signed in, no bearer token', async () => {
    fakeServer({ 'GET /auth/state': () => ({ body: { ...SIGNED_OUT, user: OWNER } }) });
    await localAuthBackend.checkAuth();
    const s = useAuthStore.getState();
    expect(s.isAuthenticated).toBe(true);
    expect(s.isLoading).toBe(false);
    expect(s.token).toBeNull();
    expect(s.user).toMatchObject({ id: 'u1', email: 'o@example.com', name: 'Olive' });
    expect(s.user?.isAdmin).toBeUndefined();
    expect(useLocalAuthStore.getState().state?.user?.role).toBe('owner');
  });

  it('reports an unreachable server as a connection problem, not a sign-out', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    await localAuthBackend.checkAuth();
    expect(useAuthStore.getState()).toMatchObject({ isLoading: false, connectionError: true, isAuthenticated: false });
  });

  it('is what the auth store runs once configured: checkAuth, logout, and no refresh', async () => {
    const calls = fakeServer({
      'GET /auth/state': () => ({ body: SIGNED_OUT }),
      'POST /auth/logout': () => ({ body: { ok: true } }),
    });
    configureAuthBackend(localAuthBackend);
    await useAuthStore.getState().checkAuth();
    expect(await useAuthStore.getState().refresh()).toBe('none');
    await useAuthStore.getState().logout();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['GET /auth/state', 'POST /auth/logout', 'GET /auth/state']);
    // Never the cloud's OAuth endpoints.
    expect(calls.some((c) => c.url.includes('oauth'))).toBe(false);
  });
});

describe('requests', () => {
  it('send the session cookie, and the CSRF header on every write but none on reads', async () => {
    const calls = fakeServer({
      'GET /auth/state': () => ({ body: { ...SIGNED_OUT, user: OWNER } }),
      'POST /auth/password': () => ({ body: { ok: true } }),
    });
    await localAuthBackend.checkAuth();
    await changeLocalPassword({ currentPassword: 'a', newPassword: 'b' });
    const write = calls.find((c) => c.method === 'POST')!;
    expect(write.headers['X-RunHQ-CSRF']).toBe('csrf-1');
    expect(write.credentials).toBe('same-origin');
    expect(write.body).toEqual({ currentPassword: 'a', newPassword: 'b' });
    expect(calls.filter((c) => c.method === 'GET').every((c) => !('X-RunHQ-CSRF' in c.headers))).toBe(true);
    expect(localCsrfHeaders()).toEqual({ 'X-RunHQ-CSRF': 'csrf-1' });
  });
});

describe('preview sign-in tickets', () => {
  it('asks the server for one with the session’s CSRF token, for one port', async () => {
    const calls = fakeServer({
      'GET /auth/state': () => ({ body: { ...SIGNED_OUT, user: OWNER } }),
      'POST /auth/preview-ticket': () => ({ body: { ticket: 'tkt', expiresAt: '2026-12-17T00:01:00.000Z' } }),
    });
    expect(localAuthBackend.previewTicket).toBe(requestPreviewTicket);
    expect(await localAuthBackend.previewTicket!(5173)).toEqual({ ticket: 'tkt', expiresAt: '2026-12-17T00:01:00.000Z' });
    const write = calls.find((c) => c.method === 'POST')!;
    expect(write.url).toBe('/auth/preview-ticket');
    expect(write.headers['X-RunHQ-CSRF']).toBe('csrf-1');
    expect(write.credentials).toBe('same-origin');
    expect(write.body).toEqual({ port: 5173 });
  });

  it('fails when the server refuses one', async () => {
    fakeServer({
      'GET /auth/state': () => ({ body: { ...SIGNED_OUT, user: OWNER } }),
      'POST /auth/preview-ticket': () => ({ status: 401, body: { error: 'unauthorized', message: 'Sign in first.' } }),
    });
    await expect(requestPreviewTicket(5173)).rejects.toMatchObject({ status: 401, code: 'unauthorized' });
  });
});

describe('localLogin', () => {
  it('asks for the authenticator code when the server answers totp_required, then signs in with it', async () => {
    let signedIn = false;
    const calls = fakeServer({
      'GET /auth/state': () => ({ body: signedIn ? { ...SIGNED_OUT, user: OWNER, csrfToken: 'csrf-2' } : SIGNED_OUT }),
      'POST /auth/login': (body) => {
        if (!(body as { totp?: string }).totp) return { status: 401, body: { error: 'totp_required' } };
        signedIn = true;
        return { body: { ok: true } };
      },
    });
    expect(await localLogin({ email: 'o@example.com', password: 'pw' })).toEqual({ ok: false, totpRequired: true });
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(await localLogin({ email: 'o@example.com', password: 'pw', totp: '123456' })).toEqual({ ok: true });
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    // The session changed, and so did its CSRF token.
    expect(localCsrfHeaders()).toEqual({ 'X-RunHQ-CSRF': 'csrf-2' });
    expect(calls.filter((c) => c.url === '/auth/login').map((c) => c.body)).toEqual([
      { email: 'o@example.com', password: 'pw' },
      { email: 'o@example.com', password: 'pw', totp: '123456' },
    ]);
  });

  it('also reads totp_required from a 200 answer', async () => {
    fakeServer({
      'GET /auth/state': () => ({ body: SIGNED_OUT }),
      'POST /auth/login': () => ({ body: { error: 'totp_required' } }),
    });
    expect(await localLogin({ email: 'a@b', password: 'x' })).toEqual({ ok: false, totpRequired: true });
  });

  it('passes a wrong password through as the server worded it', async () => {
    fakeServer({
      'GET /auth/state': () => ({ body: SIGNED_OUT }),
      'POST /auth/login': () => ({ status: 401, body: { error: 'Wrong email or password' } }),
    });
    await expect(localLogin({ email: 'a@b', password: 'x' })).rejects.toThrow('Wrong email or password');
  });
});

describe('exchangeOwnerToken', () => {
  it('lets setup proceed once the server takes the token', async () => {
    const calls = fakeServer({
      'GET /auth/state': () => ({ body: { ...SIGNED_OUT, setupRequired: true } }),
      'POST /auth/token': () => ({ body: { ok: true } }),
    });
    await exchangeOwnerToken('tok');
    expect(useLocalAuthStore.getState()).toMatchObject({ ownerTokenAccepted: true, ownerTokenError: null });
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.body).toEqual({ token: 'tok' });
    expect(post.headers['X-RunHQ-CSRF']).toBe('csrf-1');
  });

  it('keeps the refusal for the setup page to say', async () => {
    fakeServer({
      'GET /auth/state': () => ({ body: { ...SIGNED_OUT, setupRequired: true } }),
      'POST /auth/token': () => ({ status: 403, body: { error: 'This token was already used' } }),
    });
    await expect(exchangeOwnerToken('old')).rejects.toThrow('This token was already used');
    expect(useLocalAuthStore.getState()).toMatchObject({ ownerTokenAccepted: false, ownerTokenError: 'This token was already used' });
  });
});

describe('inviteLocalAccount', () => {
  it('builds the link from the token the server returns', async () => {
    vi.stubGlobal('window', { location: { origin: 'http://hq.local:61987' } });
    fakeServer({ 'POST /auth/users': () => ({ body: { invite: { token: 'inv 1', expiresAt: '2026-12-31T00:00:00Z' } } }) });
    expect(await inviteLocalAccount({ email: 'm@x', role: 'member' })).toEqual({
      url: 'http://hq.local:61987/invite/accept?token=inv%201',
      expiresAt: '2026-12-31T00:00:00Z',
    });
  });

  it('uses the server’s own link when it gives one', async () => {
    fakeServer({ 'POST /auth/users': () => ({ body: { data: { url: 'https://hq.example/invite/accept?token=t' } } }) });
    expect((await inviteLocalAccount({ email: 'm@x', role: 'admin' })).url).toBe('https://hq.example/invite/accept?token=t');
  });
});
