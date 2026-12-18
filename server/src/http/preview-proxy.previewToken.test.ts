/**
 * The preview cookie holds a preview-scoped token, not the workspace session
 * JWT. It must authenticate on its own, carry enough identity for member-only
 * features, and never be forwarded to the previewed app.
 */
import { describe, it, expect, vi } from 'vitest';
import * as http from 'http';
import { EventEmitter } from 'events';
import { authenticateRequest, stripAuthParams } from './preview-proxy.js';
import type { AuthService, AuthResult } from '../auth/index.js';
import { ClientIpResolver, type AuthNetworkContext } from '../auth/clientIp.js';
import { credentialNetworkRefusal, type NetworkCredential } from '../auth/accessPolicy.js';
import {
  signPreviewSessionToken,
  verifyPreviewSessionToken,
} from '../services/preview/previewSessionToken.js';

const SECRET = 'ws-secret';
const NOW = Date.now();
const claims = { userId: 'u7', userName: 'Ada', isOwner: true, expMs: NOW + 600_000 };

function req(cookie: string): http.IncomingMessage {
  const r = new EventEmitter() as http.IncomingMessage;
  r.headers = { host: '3000-mid.preview.example.com', cookie };
  r.url = '/';
  r.method = 'GET';
  return r;
}

const failingAuth: AuthService = {
  mode: 'token',
  networkRefusal: () => null,
  authenticate: vi.fn(async () => ({ success: false, error: 'no' }) as AuthResult),
} as unknown as AuthService;

describe('preview session token authentication', () => {
  it('authenticates from the cookie and carries identity', async () => {
    const token = signPreviewSessionToken(SECRET, claims);
    const res = await authenticateRequest(
      req(`preview_token-mid=${token}`), { 'preview_token-mid': token },
      failingAuth, true, 'preview.example.com', 'mid',
      { verifyPreviewToken: (t) => verifyPreviewSessionToken(SECRET, t, Date.now()) },
    );
    expect(res.authenticated).toBe(true);
    expect(res.authenticatedVia).toBe('preview-token');
    expect(res.user).toEqual({ userId: 'u7', userName: 'Ada', isOwner: true });
  });

  it('rejects a token signed by another workspace', async () => {
    const token = signPreviewSessionToken('other-ws-secret', claims);
    const res = await authenticateRequest(
      req(`preview_token-mid=${token}`), { 'preview_token-mid': token },
      failingAuth, true, 'preview.example.com', 'mid',
      { verifyPreviewToken: (t) => verifyPreviewSessionToken(SECRET, t, Date.now()) },
    );
    expect(res.authenticated).toBe(false);
  });

  it('bounds verification work, and fails CLOSED on the values it could not try', async () => {
    // Repeated `?token=` is ordinary (toProxyUrl appends after the app's own),
    // so every value must get a chance — but a URL stuffed with hundreds of
    // them must not turn one request into hundreds of signature verifications.
    const authSpy = vi.fn(async (t?: string) =>
      (t === 'the-real-one' ? { success: true, userId: 'u1' } : { success: false, error: 'no' }) as AuthResult,
    );
    const auth = { mode: 'token', networkRefusal: () => null, authenticate: authSpy } as unknown as AuthService;

    const many = Array.from({ length: 12 }, (_, i) => `token=v${i}`).join('&');
    const r = new EventEmitter() as http.IncomingMessage;
    r.headers = { host: '3000-mid.preview.example.com' };
    r.url = `/?${many}`;
    r.method = 'GET';

    const res = await authenticateRequest(r, {}, auth, true, 'preview.example.com', 'mid');

    expect(res.authenticated).toBe(false);
    // Capped — NOT 12 verifications for one request.
    expect(authSpy.mock.calls.length).toBeLessThanOrEqual(8);

    // …and because we could not try them all, NONE of them may be forwarded:
    // a cap that fell through would let padding smuggle a credential past the
    // authentication window and straight into tenant code.
    expect(stripAuthParams(r.url)).toBe('/');
  });

  it('does not strip a padded name that still fits inside the cap', async () => {
    const eight = Array.from({ length: 8 }, (_, i) => `token=v${i}`).join('&');
    expect(stripAuthParams(`/?${eight}`)).toBe(`/?${eight}`);
  });

  it('records the value that actually authenticated, not the first candidate', async () => {
    const auth = {
      mode: 'token',
      networkRefusal: () => null,
      authenticate: vi.fn(async (t?: string) =>
        (t === 'the-real-one' ? { success: true, userId: 'u1' } : { success: false, error: 'no' }) as AuthResult,
      ),
    } as unknown as AuthService;

    const r = new EventEmitter() as http.IncomingMessage;
    r.headers = { host: '3000-mid.preview.example.com' };
    r.url = '/?token=app-opaque&token=the-real-one';
    r.method = 'GET';

    const res = await authenticateRequest(r, {}, auth, true, 'preview.example.com', 'mid');

    expect(res.authenticated).toBe(true);
    expect(res.authenticatedVia).toBe('query');
    expect(res.queryTokenParam).toBe('token');
    // The strip matches on VALUE, so this must be the one that authenticated.
    expect(res.presentedToken).toBe('the-real-one');
  });

  it('keeps __preview_token ahead of token in precedence', async () => {
    const auth = {
      mode: 'token',
      networkRefusal: () => null,
      authenticate: vi.fn(async () => ({ success: true, userId: 'u1' }) as AuthResult),
    } as unknown as AuthService;

    const r = new EventEmitter() as http.IncomingMessage;
    r.headers = { host: '3000-mid.preview.example.com' };
    r.url = '/?token=app-opaque&__preview_token=runhq-owned';
    r.method = 'GET';

    const res = await authenticateRequest(r, {}, auth, true, 'preview.example.com', 'mid');

    expect(res.queryTokenParam).toBe('__preview_token');
    expect(res.presentedToken).toBe('runhq-owned');
  });

  it('is treated as a RunHQ credential and never forwarded upstream', () => {
    const token = signPreviewSessionToken(SECRET, claims);
    expect(stripAuthParams(`/p?token=${token}&a=1`)).toBe('/p?a=1');
  });
});

describe('preview session tokens under the network policy', () => {
  const OFFICE = '198.51.100.7';
  const CAFE = '203.0.113.9';
  const NET = { v: 1 as const, allow: ['198.51.100.0/24'] };
  const resolver = new ClientIpResolver({ onFly: true, edgePublicKey: () => null });
  // The real rule (net clause; no live policy here).
  const judgingAuth = (result: AuthResult = { success: false, error: 'no' }) => ({
    mode: 'token',
    networkRefusal: (credential: NetworkCredential, network: AuthNetworkContext) =>
      credentialNetworkRefusal(null, credential, network, Date.now()),
    authenticate: vi.fn(async () => result),
  }) as unknown as AuthService;

  /** A request the ingress resolved: a client behind the Fly proxy at `ip`. */
  function reqFrom(ip: string, opts: { cookie?: string; url?: string } = {}): http.IncomingMessage {
    const r = new EventEmitter() as http.IncomingMessage;
    r.headers = { host: '3000-mid.preview.example.com', ...(opts.cookie ? { cookie: opts.cookie } : {}), 'fly-client-ip': ip };
    r.rawHeaders = ['Host', '3000-mid.preview.example.com', 'Fly-Client-IP', ip];
    (r as unknown as { socket: { remoteAddress: string } }).socket = { remoteAddress: '172.16.0.9' };
    r.url = opts.url ?? '/';
    r.method = 'GET';
    resolver.resolve(r);
    return r;
  }

  const verify = (t: string) => verifyPreviewSessionToken(SECRET, t, Date.now());

  it('a preview token is held to the network clause it inherited', async () => {
    const token = signPreviewSessionToken(SECRET, { ...claims, net: NET });
    const fromOffice = await authenticateRequest(
      reqFrom(OFFICE, { cookie: `preview_token-mid=${token}` }), { 'preview_token-mid': token },
      judgingAuth(), true, 'preview.example.com', 'mid', { verifyPreviewToken: verify },
    );
    expect(fromOffice.authenticated).toBe(true);
    expect(fromOffice.credential).toEqual({ userId: 'u7', net: NET });

    const fromCafe = await authenticateRequest(
      reqFrom(CAFE, { cookie: `preview_token-mid=${token}` }), { 'preview_token-mid': token },
      judgingAuth(), true, 'preview.example.com', 'mid', { verifyPreviewToken: verify },
    );
    expect(fromCafe.authenticated).toBe(false);
    expect(fromCafe.networkRefusal).toMatchObject({ error: 'IP_NOT_ALLOWED', ip: CAFE });
  });

  it('a preview token minted from a session inherits that session\'s network clause', async () => {
    const session = 'session-jwt-value';
    const auth = judgingAuth({ success: true, userId: 'u7', userName: 'Ada', isOwner: true, credential: { userId: 'u7', net: NET } });
    const mint = vi.fn((c: Parameters<typeof signPreviewSessionToken>[1]) => signPreviewSessionToken(SECRET, c));
    const res = await authenticateRequest(
      reqFrom(OFFICE, { url: `/?__preview_token=${session}` }), {},
      auth, true, 'preview.example.com', 'mid', { verifyPreviewToken: verify, mintPreviewToken: mint },
    );
    expect(res.authenticated).toBe(true);
    expect(mint).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u7', net: NET }));
  });

  it('a session the policy refuses yields the refusal, not a plain failure', async () => {
    const refusal = { error: 'IP_NOT_ALLOWED' as const, ip: CAFE, workspaces: [] };
    const auth = judgingAuth({ success: false, error: 'IP_NOT_ALLOWED', reason: 'network', network: refusal });
    const res = await authenticateRequest(
      reqFrom(CAFE, { cookie: 'preview_token-mid=session-jwt' }), { 'preview_token-mid': 'session-jwt' },
      auth, true, 'preview.example.com', 'mid', { verifyPreviewToken: verify },
    );
    expect(res.authenticated).toBe(false);
    expect(res.networkRefusal).toEqual(refusal);
  });
});

