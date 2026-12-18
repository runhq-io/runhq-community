/**
 * The preview cookie must (a) hold a preview-scoped token rather than the
 * workspace session JWT, and (b) be named for the Fly app, so that its scope
 * and its delivery target are the same parsed URL segment.
 */
import { describe, it, expect, vi, afterEach, beforeAll, afterAll } from 'vitest';
import * as http from 'http';
import type { AddressInfo } from 'net';
import {
  buildPreviewTokenSetCookie,
  getPreviewTokenCookie,
  handlePreviewRequest,
  authenticateRequest,
  type PreviewProxyDeps,
} from './preview-proxy.js';
import { getPreviewCookieScope } from './preview-host.js';
import type { AuthService, AuthResult } from '../auth/index.js';
import {
  signPreviewSessionToken,
  verifyPreviewSessionToken,
} from '../services/preview/previewSessionToken.js';

afterEach(() => { delete process.env.FLY_APP_NAME; });

describe('cookie scope', () => {
  it('uses the Fly app name when running per-tenant on Fly', () => {
    process.env.FLY_APP_NAME = 'ws-ws-victim-abc123';
    expect(getPreviewCookieScope('0e000000000005')).toBe('ws-ws-victim-abc123');
  });

  it('falls back to the machineId off Fly', () => {
    expect(getPreviewCookieScope('0e000000000005')).toBe('0e000000000005');
  });

  it('builds a cookie named for the scope', () => {
    const session = ['rhqpv1', 'body', 'sig'].join('.');
    const c = buildPreviewTokenSetCookie({
      token: session, maxAgeSeconds: 600, insecure: false,
      cookieDomain: 'example.net', scope: 'ws-ws-victim-abc123',
    });
    expect(c.startsWith(`preview_token-ws-ws-victim-abc123=${session};`)).toBe(true);
    expect(c).toContain('Domain=.example.net');
    expect(c).toContain('HttpOnly');
  });

  it('reads either the app-scoped or the legacy machineId cookie', () => {
    const jar = { 'preview_token-ws-app': 'new', 'preview_token-mid': 'old' };
    expect(getPreviewTokenCookie(jar, 'mid', 'ws-app')).toBe('new');
    expect(getPreviewTokenCookie({ 'preview_token-mid': 'old' }, 'mid', 'ws-app')).toBe('old');
  });
});

const SESSION = 'session.jwt.value';
const WS_SECRET = 'ws-secret';

function previewDeps(): PreviewProxyDeps {
  const ok = { success: true, userId: 'u1', userName: 'Ada', isOwner: true } as AuthResult;
  const bad = { success: false, error: 'no' } as AuthResult;
  return {
    auth: {
      mode: 'token',
      networkRefusal: () => null,
      authenticate: vi.fn(async (t?: string) => (t === SESSION ? ok : bad)),
    } as unknown as AuthService,
    previewDomain: 'preview.example.com',
    isPortPublic: vi.fn().mockResolvedValue(false),
    verifyPreviewSessionToken: (t: string) => verifyPreviewSessionToken(WS_SECRET, t, Date.now()),
    mintPreviewSessionToken: (c) => signPreviewSessionToken(WS_SECRET, c),
  };
}

/** Every Set-Cookie value on the response, regardless of whether Node
 *  delivered one string or an array (it always uses an array for this
 *  header, but be defensive). */
function setCookies(headers: http.IncomingHttpHeaders): string[] {
  const raw = headers['set-cookie'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

describe('what the browser is handed', () => {
  let origin: http.Server, originPort: number, proxy: http.Server, proxyPort: number;

  beforeAll(async () => {
    origin = http.createServer((_q, r) => { r.writeHead(200); r.end('ok'); });
    await new Promise<void>((r) => origin.listen(0, '127.0.0.1', r));
    originPort = (origin.address() as AddressInfo).port;
    proxy = http.createServer((q, r) => {
      void (async () => {
        if (await handlePreviewRequest(q, r, previewDeps())) return;
        r.writeHead(404); r.end();
      })();
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    proxyPort = (proxy.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => { proxy.close(() => r()); });
    await new Promise<void>((r) => { origin.close(() => r()); });
  });

  function req(
    path: string,
    opts: { cookie?: string; machineId?: string } = {},
  ): Promise<{ headers: http.IncomingHttpHeaders; statusCode: number | undefined }> {
    return new Promise((resolve, reject) => {
      const r = http.request({
        hostname: '127.0.0.1', port: proxyPort, path,
        headers: {
          host: `${originPort}-${opts.machineId ?? 'mid'}.preview.example.com`,
          ...(opts.cookie ? { cookie: opts.cookie } : {}),
        },
      }, (res) => { res.resume(); res.on('end', () => resolve({ headers: res.headers, statusCode: res.statusCode })); });
      r.on('error', reject); r.end();
    });
  }

  it('stores a preview token, never the session JWT', async () => {
    const { headers } = await req(`/?token=${SESSION}`);
    const setCookie = String(headers['set-cookie']);
    expect(setCookie).toContain('rhqpv1.');
    expect(setCookie).not.toContain(SESSION);
  });

  it('upgrades a legacy cookie still holding a session JWT, without a logout', async () => {
    const { headers, statusCode } = await req('/page', { cookie: `preview_token-mid=${SESSION}` });
    const setCookie = String(headers['set-cookie']);
    // Not redirected to a 401 auth-failed page — proxied straight through,
    // same as any other authenticated request.
    expect(statusCode).toBe(200);
    expect(setCookie).toContain('rhqpv1.');
    expect(setCookie).not.toContain(SESSION);
  });

  it('does not re-issue a cookie when one already holds a preview token', async () => {
    const tok = signPreviewSessionToken(WS_SECRET, {
      userId: 'u1', userName: 'Ada', isOwner: true, expMs: Date.now() + 600_000,
    });
    const { headers } = await req('/page', { cookie: `preview_token-mid=${tok}` });
    expect(headers['set-cookie']).toBeUndefined();
  });

  it('the minted cookie name comes from this machine\'s own FLY_APP_NAME, never the request Host', async () => {
    process.env.FLY_APP_NAME = 'ws-ws-victim-abc123';
    // Host carries an attacker-chosen machineId — it must have no bearing on
    // the cookie name minted for this machine.
    const { headers } = await req(`/?token=${SESSION}`, { machineId: 'attacker-chosen-machineid' });
    const cookies = setCookies(headers);
    expect(cookies.some((c) => c.startsWith('preview_token-ws-ws-victim-abc123='))).toBe(true);
  });

  it('expires the legacy machineId-named cookie once the scope diverges from it', async () => {
    process.env.FLY_APP_NAME = 'ws-ws-victim-abc123';
    const { headers } = await req(`/?token=${SESSION}`, { machineId: 'mid' });
    const cookies = setCookies(headers);
    expect(cookies).toHaveLength(3);
    const minted = cookies.find((c) => c.startsWith('preview_token-ws-ws-victim-abc123='));
    const expired = cookies.find((c) => c.startsWith('preview_token-mid='));
    expect(minted).toBeDefined();
    expect(expired).toBeDefined();
    expect(expired).toContain('Max-Age=0');
  });

  it('also expires the older fully-unsuffixed `preview_token` cookie once the scope diverges', async () => {
    process.env.FLY_APP_NAME = 'ws-ws-victim-abc123';
    const { headers } = await req(`/?token=${SESSION}`, { machineId: 'mid' });
    const cookies = setCookies(headers);
    // The unsuffixed expiry cookie is named exactly `preview_token=` — must
    // not be confused with any `preview_token-<scope>=` (suffixed) cookie.
    const expiredUnsuffixed = cookies.find((c) => c.startsWith('preview_token='));
    expect(expiredUnsuffixed).toBeDefined();
    expect(expiredUnsuffixed).toContain('Max-Age=0');
  });
});

/** Minimal unsigned JWT-shaped string — enough for `authenticateRequest`'s
 *  best-effort `exp` parsing, which only ever reads the middle segment. */
function fakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

describe('minted token expiry never outlives the session', () => {
  it('the cookie Max-Age floor does not leak into the minted expMs', async () => {
    // Expires in 10s — inside maxAgeFromToken's 60s floor, so the cookie's
    // Max-Age and the token's real expiry necessarily diverge.
    const nearExpirySec = Math.floor(Date.now() / 1000) + 10;
    const sessionJwt = fakeJwt({ exp: nearExpirySec });
    const auth = {
      mode: 'token',
      networkRefusal: () => null,
      authenticate: vi.fn(async () => ({ success: true, userId: 'u9', userName: 'Bo', isOwner: false }) as AuthResult),
    } as unknown as AuthService;
    const fakeReq = {
      headers: { host: '3000-mid.preview.example.com' },
      url: `/?token=${sessionJwt}`,
    } as unknown as http.IncomingMessage;

    const result = await authenticateRequest(
      fakeReq, {}, auth, true, 'preview.example.com', 'mid',
      { mintPreviewToken: (c) => signPreviewSessionToken(WS_SECRET, c) },
    );

    expect(result.setCookieHeader).not.toBeNull();
    const cookieStr = result.setCookieHeader![0];
    // Max-Age is floored to 60s even though the session expires in ~10s.
    expect(cookieStr).toContain('Max-Age=60');

    const match = cookieStr.match(/^preview_token-mid=([^;]+);/);
    expect(match).not.toBeNull();
    const minted = match![1];
    // Verified at 1s before the session's real expiry: succeeds only if the
    // minted token's expMs is pinned to the session's exp, not extended by
    // the 60s cookie floor.
    const claims = verifyPreviewSessionToken(WS_SECRET, minted, nearExpirySec * 1000 - 1000);
    expect(claims?.expMs).toBe(nearExpirySec * 1000);
  });
});
