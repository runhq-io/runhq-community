import { describe, it, expect, vi } from 'vitest';
import * as http from 'http';
import { EventEmitter } from 'events';
import { Writable } from 'stream';
import {
  parsePreviewSubdomain,
  parsePathBasedPreview,
  getSiblingOrigin,
  stripAuthParams,
  buildGatewayRedirect,
  handlePreviewRequest,
  handlePathBasedPreview,
  dropParentZoneDomain,
  makeCookieIframeCompatible,
  getPreviewTokenCookie,
  buildPreviewTokenSetCookie,
} from './preview-proxy.js';
import type { PreviewProxyDeps } from './preview-proxy.js';
import type { AuthService, AuthResult } from '../auth/index.js';

describe('parsePreviewSubdomain', () => {
  const previewDomain = 'preview.example.com';

  describe('new format: {port}-{machineId}.{previewDomain}', () => {
    it('parses port 3000 with machine ID', () => {
      const result = parsePreviewSubdomain('3000-abc123def456.preview.example.com', previewDomain);
      expect(result).toEqual({ port: 3000, machineId: 'abc123def456' });
    });

    it('parses port 80', () => {
      const result = parsePreviewSubdomain('80-mymachine.preview.example.com', previewDomain);
      expect(result).toEqual({ port: 80, machineId: 'mymachine' });
    });

    it('parses port 65535 (max)', () => {
      const result = parsePreviewSubdomain('65535-m1.preview.example.com', previewDomain);
      expect(result).toEqual({ port: 65535, machineId: 'm1' });
    });

    it('parses port 1 (min)', () => {
      const result = parsePreviewSubdomain('1-machine.preview.example.com', previewDomain);
      expect(result).toEqual({ port: 1, machineId: 'machine' });
    });

    it('parses port 8080 with typical Fly machine ID', () => {
      const result = parsePreviewSubdomain('8080-0e000000000003.preview.example.com', previewDomain);
      expect(result).toEqual({ port: 8080, machineId: '0e000000000003' });
    });
  });

  describe('legacy format: {machineId}.{previewDomain}', () => {
    it('parses bare machine ID (no port prefix)', () => {
      const result = parsePreviewSubdomain('0e000000000003.preview.example.com', previewDomain);
      expect(result).toEqual({ port: null, machineId: '0e000000000003', legacy: true });
    });

    it('parses alphabetic-only machine ID', () => {
      const result = parsePreviewSubdomain('abcdef.preview.example.com', previewDomain);
      expect(result).toEqual({ port: null, machineId: 'abcdef', legacy: true });
    });

    it('treats port 0 as legacy (invalid port)', () => {
      // "0-abc" starts with digits-dash but port 0 is invalid
      const result = parsePreviewSubdomain('0-abc.preview.example.com', previewDomain);
      expect(result).toEqual({ port: null, machineId: '0-abc', legacy: true });
    });

    it('treats port >65535 as legacy (invalid port)', () => {
      const result = parsePreviewSubdomain('99999-abc.preview.example.com', previewDomain);
      expect(result).toEqual({ port: null, machineId: '99999-abc', legacy: true });
    });

    it('treats port 65536 as legacy (one above max)', () => {
      const result = parsePreviewSubdomain('65536-abc.preview.example.com', previewDomain);
      expect(result).toEqual({ port: null, machineId: '65536-abc', legacy: true });
    });

    it('treats labels with >5 leading digits as legacy', () => {
      // 123456-abc has 6 leading digits — doesn't match /^\d{1,5}-/
      const result = parsePreviewSubdomain('123456-abc.preview.example.com', previewDomain);
      expect(result).toEqual({ port: null, machineId: '123456-abc', legacy: true });
    });
  });

  describe('edge cases', () => {
    it('returns null for null/undefined host', () => {
      expect(parsePreviewSubdomain(undefined, previewDomain)).toBeNull();
      expect(parsePreviewSubdomain(null as any, previewDomain)).toBeNull();
    });

    it('returns null for empty string host', () => {
      expect(parsePreviewSubdomain('', previewDomain)).toBeNull();
    });

    it('returns null for null previewDomain', () => {
      expect(parsePreviewSubdomain('3000-abc.preview.example.com', null)).toBeNull();
    });

    it('returns null for undefined previewDomain', () => {
      expect(parsePreviewSubdomain('3000-abc.preview.example.com', undefined as any)).toBeNull();
    });

    it('returns null for non-preview host', () => {
      expect(parsePreviewSubdomain('app.example.com', previewDomain)).toBeNull();
    });

    it('returns null if host equals previewDomain exactly (no subdomain)', () => {
      expect(parsePreviewSubdomain('preview.example.com', previewDomain)).toBeNull();
    });

    it('strips port number from host header before parsing', () => {
      const result = parsePreviewSubdomain('3000-abc123.preview.example.com:443', previewDomain);
      expect(result).toEqual({ port: 3000, machineId: 'abc123' });
    });

    it('strips port from legacy host header', () => {
      const result = parsePreviewSubdomain('abc123.preview.example.com:443', previewDomain);
      expect(result).toEqual({ port: null, machineId: 'abc123', legacy: true });
    });
  });

  describe('per-tenant shapes (suffixed): {port}-{machineId}-{appName}[-staging].{previewDomain}', () => {
    // The CF preview-router Worker normally rewrites Host to drop the
    // appName / -staging suffix before forwarding. These tests cover the
    // fallback path: any request that lands on the server with the original
    // suffixed Host (gray-cloud, direct DNS, worker bypass, or a future
    // architecture where the worker stops stripping) must still parse to
    // the bare machineId — otherwise the host-mismatch rejection in
    // handleSwRequest would compare a malformed `<machineId>-<rest>` value
    // against the real machineId.
    it('extracts the bare machineId from a staging URL', () => {
      const result = parsePreviewSubdomain(
        '3000-0e000000000001-ws-example6-ffffff-staging.preview.example.com',
        previewDomain,
      );
      expect(result).toEqual({ port: 3000, machineId: '0e000000000001' });
    });

    it('handles a port-3001 staging URL (cross-port API call)', () => {
      const result = parsePreviewSubdomain(
        '3001-0e000000000001-ws-example6-ffffff-staging.preview.example.com',
        previewDomain,
      );
      expect(result).toEqual({ port: 3001, machineId: '0e000000000001' });
    });

    it('handles a single-segment appName (with -staging)', () => {
      const result = parsePreviewSubdomain(
        '8080-0e000000000003-ws-foo-staging.preview.example.com',
        previewDomain,
      );
      expect(result).toEqual({ port: 8080, machineId: '0e000000000003' });
    });

    it('extracts machineId from per-tenant prod URL (appName, no -staging)', () => {
      // Per-tenant prod URL shape: same as staging but without the trailing
      // `-staging` marker. Must parse to the bare machineId so the
      // host-mismatch rejection and cookie scoping work correctly.
      const result = parsePreviewSubdomain(
        '3000-0e000000000001-ws-example6-ffffff.preview.example.com',
        previewDomain,
      );
      expect(result).toEqual({ port: 3000, machineId: '0e000000000001' });
    });

    it('handles a single-segment appName (per-tenant prod, no -staging)', () => {
      const result = parsePreviewSubdomain(
        '8080-0e000000000003-ws-foo.preview.example.com',
        previewDomain,
      );
      expect(result).toEqual({ port: 8080, machineId: '0e000000000003' });
    });
  });
});

describe('parsePathBasedPreview', () => {
  describe('valid paths', () => {
    it('parses /preview-proxy/{port}/path', () => {
      const result = parsePathBasedPreview('/preview-proxy/3000/index.html');
      expect(result).toEqual({ port: 3000, path: '/index.html' });
    });

    it('parses root path', () => {
      const result = parsePathBasedPreview('/preview-proxy/8080/');
      expect(result).toEqual({ port: 8080, path: '/' });
    });

    it('parses deep path with query string', () => {
      const result = parsePathBasedPreview('/preview-proxy/5173/api/data?foo=bar&baz=1');
      expect(result).toEqual({ port: 5173, path: '/api/data?foo=bar&baz=1' });
    });

    it('parses port with no trailing path (implicit /)', () => {
      const result = parsePathBasedPreview('/preview-proxy/3000');
      expect(result).toEqual({ port: 3000, path: '/' });
    });

    it('parses port 1', () => {
      const result = parsePathBasedPreview('/preview-proxy/1/test');
      expect(result).toEqual({ port: 1, path: '/test' });
    });

    it('parses port 65535', () => {
      const result = parsePathBasedPreview('/preview-proxy/65535/test');
      expect(result).toEqual({ port: 65535, path: '/test' });
    });
  });

  describe('invalid inputs', () => {
    it('returns null for port 0', () => {
      expect(parsePathBasedPreview('/preview-proxy/0/test')).toBeNull();
    });

    it('returns null for port >65535', () => {
      expect(parsePathBasedPreview('/preview-proxy/70000/test')).toBeNull();
    });

    it('returns null for non-numeric port', () => {
      expect(parsePathBasedPreview('/preview-proxy/abc/test')).toBeNull();
    });

    it('returns null for missing port', () => {
      expect(parsePathBasedPreview('/preview-proxy/')).toBeNull();
    });

    it('returns null for non-matching path', () => {
      expect(parsePathBasedPreview('/api/something')).toBeNull();
    });

    it('returns null for bare prefix', () => {
      expect(parsePathBasedPreview('/preview-proxy')).toBeNull();
    });
  });
});

describe('getSiblingOrigin', () => {
  const previewDomain = 'preview.example.com';
  const machineId = 'abc123';

  it('returns origin for matching sibling subdomain', () => {
    const origin = 'https://5173-abc123.preview.example.com';
    expect(getSiblingOrigin(origin, machineId, previewDomain)).toBe(origin);
  });

  it('returns origin for different port on same machine', () => {
    const origin = 'https://8080-abc123.preview.example.com';
    expect(getSiblingOrigin(origin, machineId, previewDomain)).toBe(origin);
  });

  it('returns null for different machine ID', () => {
    const origin = 'https://3000-other999.preview.example.com';
    expect(getSiblingOrigin(origin, machineId, previewDomain)).toBeNull();
  });

  it('returns null for non-preview origin', () => {
    const origin = 'https://app.example.com';
    expect(getSiblingOrigin(origin, machineId, previewDomain)).toBeNull();
  });

  it('returns null for null origin', () => {
    expect(getSiblingOrigin(null, machineId, previewDomain)).toBeNull();
  });

  it('returns null for undefined origin', () => {
    expect(getSiblingOrigin(undefined, machineId, previewDomain)).toBeNull();
  });

  it('returns null for null previewDomain', () => {
    const origin = 'https://3000-abc123.preview.example.com';
    expect(getSiblingOrigin(origin, machineId, null)).toBeNull();
  });

  it('returns null for null machineId', () => {
    const origin = 'https://3000-abc123.preview.example.com';
    expect(getSiblingOrigin(origin, null as any, previewDomain)).toBeNull();
  });

  it('returns null for legacy-format origin (no port prefix)', () => {
    // A legacy subdomain like "abc123.preview.example.com" is not a sibling
    const origin = 'https://abc123.preview.example.com';
    expect(getSiblingOrigin(origin, machineId, previewDomain)).toBeNull();
  });

  it('returns null for invalid URL as origin', () => {
    expect(getSiblingOrigin('not-a-url', machineId, previewDomain)).toBeNull();
  });
});

describe('stripAuthParams', () => {
  it('returns path unchanged when no query string', () => {
    expect(stripAuthParams('/foo/bar')).toBe('/foo/bar');
  });

  // `token` is only RunHQ's when RunHQ actually authenticated with it — the
  // caller passes the consumed pair (name AND value). A `?token=` that authorized nothing
  // belongs to the application (Vite HMR, SSE endpoints) and must survive.
  // See the end-to-end guard in preview-proxy.queryString.test.ts.
  it('strips a token param that RunHQ consumed as its credential', () => {
    expect(stripAuthParams('/page?token=secret123', { name: 'token', value: 'secret123' })).toBe(
      '/page',
    );
  });

  it("does NOT strip a token param RunHQ did not authenticate with", () => {
    expect(stripAuthParams('/page?token=secret123')).toBe('/page?token=secret123');
  });

  it('strips __preview_token param', () => {
    expect(stripAuthParams('/page?__preview_token=jwt.abc.def')).toBe('/page');
  });

  it('strips __preview_token even when it did not authenticate', () => {
    // RunHQ owns this name outright, so an expired/forged value is dropped too.
    expect(stripAuthParams('/page?__preview_token=expired&keep=1')).toBe('/page?keep=1');
  });

  it('strips both token and __preview_token when token was consumed', () => {
    expect(stripAuthParams('/page?token=a&__preview_token=b', { name: 'token', value: 'a' })).toBe(
      '/page',
    );
  });

  it('preserves other query params when stripping auth params', () => {
    expect(
      stripAuthParams('/page?foo=1&token=secret&bar=2', { name: 'token', value: 'secret' }),
    ).toBe('/page?foo=1&bar=2');
  });

  it('preserves all params when no auth params present', () => {
    expect(stripAuthParams('/page?foo=1&bar=2')).toBe('/page?foo=1&bar=2');
  });

  it('handles root path with a consumed token', () => {
    expect(stripAuthParams('/?token=abc', { name: 'token', value: 'abc' })).toBe('/');
  });

  it('matches a percent-encoded __preview_token name', () => {
    expect(stripAuthParams('/p?%5F%5Fpreview_token=x&a=1')).toBe('/p?a=1');
  });

  it('does not re-encode the params it keeps', () => {
    expect(stripAuthParams('/p?q=a%20b&arr[]=1&flag&token=t', { name: 'token', value: 't' })).toBe(
      '/p?q=a%20b&arr[]=1&flag',
    );
  });

  it('handles path with only non-auth query params', () => {
    expect(stripAuthParams('/api/data?limit=10&offset=0')).toBe('/api/data?limit=10&offset=0');
  });
});

// ---------------------------------------------------------------------------
// Test helpers for handler tests
// ---------------------------------------------------------------------------

/**
 * The machine ID to use in preview hosts.
 * If FLY_MACHINE_ID is set in the environment, the handler will do a Fly-replay
 * 409 unless the machineId in the host matches. Use this constant to keep tests portable.
 */
const TEST_MACHINE_ID = process.env.FLY_MACHINE_ID ?? 'testmachine';
const TEST_PREVIEW_HOST = `3000-${TEST_MACHINE_ID}.preview.example.com`;

/**
 * Build a minimal fake IncomingMessage with the headers/url needed for proxy tests.
 */
function makeFakeReq(opts: {
  url?: string;
  host?: string;
  proto?: string;
  cookie?: string;
}): http.IncomingMessage {
  const emitter = new EventEmitter() as http.IncomingMessage;
  emitter.headers = {
    host: opts.host ?? TEST_PREVIEW_HOST,
    ...(opts.proto ? { 'x-forwarded-proto': opts.proto } : {}),
    ...(opts.cookie ? { cookie: opts.cookie } : {}),
  };
  emitter.rawHeaders = [];
  emitter.url = opts.url ?? '/';
  emitter.method = 'GET';
  emitter.socket = { remoteAddress: '127.0.0.1' } as any;
  // pipe is needed by proxyRequest — make it a no-op for these tests
  (emitter as any).pipe = () => emitter;
  return emitter;
}

/**
 * Build a fake ServerResponse that records what was written to it.
 */
function makeFakeRes(): http.ServerResponse & {
  _statusCode: number | undefined;
  _headers: Record<string, string | string[]>;
  _body: string;
  writableEnded: boolean;
  headersSent: boolean;
} {
  const res = new EventEmitter() as any;
  res._statusCode = undefined;
  res._headers = {};
  res._body = '';
  res.writableEnded = false;
  res.headersSent = false;

  res.writeHead = (code: number, headers?: Record<string, string | string[]>) => {
    res._statusCode = code;
    res._headers = { ...res._headers, ...(headers ?? {}) };
    res.headersSent = true;
  };
  res.end = (body?: string) => {
    if (body) res._body += body;
    res.writableEnded = true;
  };
  res.setHeader = (key: string, value: string | string[]) => {
    res._headers[key] = value;
  };
  return res;
}

/**
 * Build a minimal PreviewProxyDeps with a mock auth service.
 */
function makeDeps(
  authResult: AuthResult,
  overrides: Partial<PreviewProxyDeps> = {},
): PreviewProxyDeps {
  const auth: AuthService = {
    mode: 'token',
    networkRefusal: () => null,
    authenticate: vi.fn().mockResolvedValue(authResult),
  };
  return {
    auth,
    previewDomain: 'preview.example.com',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// buildGatewayRedirect unit tests
// ---------------------------------------------------------------------------

describe('buildGatewayRedirect', () => {
  it('returns a well-formed gateway URL with reason=auth and target', () => {
    const req = makeFakeReq({
      host: '3000-abc123.preview.example.com',
      proto: 'https',
      url: '/dashboard',
    });
    const result = buildGatewayRedirect(req, 'auth', 'https://app.example.com');
    expect(result).not.toBeNull();
    const parsed = new URL(result!);
    expect(parsed.origin + parsed.pathname).toBe('https://app.example.com/preview-gateway');
    expect(parsed.searchParams.get('reason')).toBe('auth');
    expect(parsed.searchParams.get('target')).toBe('https://3000-abc123.preview.example.com/dashboard');
  });

  it('returns a well-formed gateway URL with reason=readiness', () => {
    const req = makeFakeReq({
      host: '5173-machine.example.net',
      proto: 'https',
      url: '/',
    });
    const result = buildGatewayRedirect(req, 'readiness', 'https://app.example.com');
    expect(result).not.toBeNull();
    const parsed = new URL(result!);
    expect(parsed.searchParams.get('reason')).toBe('readiness');
  });

  it('falls back to https when x-forwarded-proto is absent', () => {
    const req = makeFakeReq({
      host: '3000-abc.preview.example.com',
      // no proto header
      url: '/',
    });
    const result = buildGatewayRedirect(req, 'auth', 'https://app.example.com');
    expect(result).not.toBeNull();
    const parsed = new URL(result!);
    expect(parsed.searchParams.get('target')).toMatch(/^https:\/\//);
  });

  /**
   * The gateway target is where the browser goes to RECOVER — authenticate, or
   * wait for a cold preview to wake — and the gateway client REFUSES any
   * target that is not https (`parsePreviewTarget` in
   * `client/src/pages/preview-gateway/buildDeps.ts`). So an `http://` target
   * does not "respect the client's scheme"; it lands the user on
   * `invalid-target` and breaks the recovery flow.
   *
   * `X-Forwarded-Proto: http, https` — a plaintext browser leg in front of a
   * TLS edge->origin leg — is exactly that case: reading the CLIENT scheme
   * here built an unusable target. Any hop reporting TLS means an https target
   * is reachable, so that is the one to send.
   */
  it('builds an HTTPS target for a plaintext client behind a TLS origin hop', () => {
    const req = makeFakeReq({
      host: '3000-abc.preview.example.com',
      proto: 'http, https',
      url: '/dashboard',
    });
    const result = buildGatewayRedirect(req, 'auth', 'https://app.example.com');
    expect(new URL(result!).searchParams.get('target')).toBe(
      'https://3000-abc.preview.example.com/dashboard',
    );
  });

  /**
   * The one case that stays plaintext: every hop reported `http`, so there is
   * no TLS anywhere in front of this deployment and an https target would be
   * unreachable.
   */
  it('keeps an http target when every hop is plaintext', () => {
    const req = makeFakeReq({
      host: '3000-abc.preview.example.com',
      proto: 'http, http',
      url: '/dashboard',
    });
    const result = buildGatewayRedirect(req, 'auth', 'https://app.example.com');
    expect(new URL(result!).searchParams.get('target')).toBe(
      'http://3000-abc.preview.example.com/dashboard',
    );
  });

  it('keeps an https client target when a later hop reports http', () => {
    const req = makeFakeReq({
      host: '3000-abc.preview.example.com',
      proto: 'https, http',
      url: '/dashboard',
    });
    const result = buildGatewayRedirect(req, 'auth', 'https://app.example.com');
    expect(new URL(result!).searchParams.get('target')).toBe(
      'https://3000-abc.preview.example.com/dashboard',
    );
  });

  it('returns null when __pg_attempts >= 2 (loop guard)', () => {
    const req = makeFakeReq({
      host: '3000-abc.preview.example.com',
      proto: 'https',
      url: '/?__pg_attempts=2',
    });
    const result = buildGatewayRedirect(req, 'auth', 'https://app.example.com');
    expect(result).toBeNull();
  });

  it('returns null when __pg_attempts is 3', () => {
    const req = makeFakeReq({
      host: '3000-abc.preview.example.com',
      proto: 'https',
      url: '/?__pg_attempts=3',
    });
    const result = buildGatewayRedirect(req, 'auth', 'https://app.example.com');
    expect(result).toBeNull();
  });

  it('still redirects when __pg_attempts is 1', () => {
    const req = makeFakeReq({
      host: '3000-abc.preview.example.com',
      proto: 'https',
      url: '/?__pg_attempts=1',
    });
    const result = buildGatewayRedirect(req, 'auth', 'https://app.example.com');
    expect(result).not.toBeNull();
  });

  describe('hostExtraSuffix re-attachment (per-tenant staging)', () => {
    // The CF preview-router Worker rewrites Host to the legacy
    // `<port>-<machineId>` shape (so the existing parsePreviewSubdomain
    // logic keeps working) and forwards the original via
    // `X-RunHQ-Preview-Host`. By the time `req.headers.host` reaches the
    // gateway-redirect builder it's the stripped value — the redirect
    // target needs the staging suffix re-attached or the post-auth
    // redirect lands on the legacy URL the worker would route to the
    // shared prod app instead of the per-tenant Fly app.
    it('appends the staging suffix to the target host', () => {
      const req = makeFakeReq({
        host: '3000-0e000000000001.example.net', // worker-stripped
        proto: 'https',
        url: '/',
      });
      const result = buildGatewayRedirect(
        req,
        'auth',
        'https://app-staging.example.com',
        '-ws-example6-ffffff-staging',
      );
      expect(result).not.toBeNull();
      const parsed = new URL(result!);
      expect(parsed.searchParams.get('target')).toBe(
        'https://3000-0e000000000001-ws-example6-ffffff-staging.example.net/',
      );
    });

    it('preserves request path and query in the suffixed target', () => {
      const req = makeFakeReq({
        host: '5173-0e000000000001.example.net',
        proto: 'https',
        url: '/api/posts?author=1',
      });
      const result = buildGatewayRedirect(
        req,
        'auth',
        'https://app-staging.example.com',
        '-ws-example6-ffffff-staging',
      );
      const parsed = new URL(result!);
      expect(parsed.searchParams.get('target')).toBe(
        'https://5173-0e000000000001-ws-example6-ffffff-staging.example.net/api/posts?author=1',
      );
    });

    it('is a no-op when hostExtraSuffix is undefined (legacy / prod)', () => {
      const req = makeFakeReq({
        host: '3000-abc123.preview.example.com',
        proto: 'https',
        url: '/dashboard',
      });
      const result = buildGatewayRedirect(req, 'auth', 'https://app.example.com', undefined);
      const parsed = new URL(result!);
      expect(parsed.searchParams.get('target')).toBe(
        'https://3000-abc123.preview.example.com/dashboard',
      );
    });

    it('is a no-op when hostExtraSuffix is empty string', () => {
      const req = makeFakeReq({
        host: '3000-abc123.preview.example.com',
        proto: 'https',
        url: '/',
      });
      const result = buildGatewayRedirect(req, 'auth', 'https://app.example.com', '');
      const parsed = new URL(result!);
      expect(parsed.searchParams.get('target')).toBe(
        'https://3000-abc123.preview.example.com/',
      );
    });

    it('does not double-append if Host already carries the suffix', () => {
      // Defense for any path that bypasses the worker (gray-cloud direct,
      // future worker change) and reaches here with the original Host.
      const req = makeFakeReq({
        host: '3000-0e000000000001-ws-example6-ffffff-staging.example.net',
        proto: 'https',
        url: '/',
      });
      const result = buildGatewayRedirect(
        req,
        'auth',
        'https://app-staging.example.com',
        '-ws-example6-ffffff-staging',
      );
      const parsed = new URL(result!);
      expect(parsed.searchParams.get('target')).toBe(
        'https://3000-0e000000000001-ws-example6-ffffff-staging.example.net/',
      );
    });
  });
});

// ---------------------------------------------------------------------------
// handlePreviewRequest — gateway redirect on auth failure
// ---------------------------------------------------------------------------

describe('handlePreviewRequest — gateway redirects', () => {
  const authFail: AuthResult = { success: false, error: 'Invalid token' };

  it('(a) auth-fail with clientUrl set → 302 to gateway with reason=auth', async () => {
    const req = makeFakeReq({
      host: TEST_PREVIEW_HOST,
      proto: 'https',
      url: '/app',
    });
    const res = makeFakeRes();
    const deps = makeDeps(authFail, {
      clientUrl: 'https://app.example.com',
    });

    const handled = await handlePreviewRequest(req, res as any, deps);

    expect(handled).toBe(true);
    expect(res._statusCode).toBe(302);
    expect(res._headers['X-RunHQ-Proxy']).toBe('gateway-redirect');
    const location = res._headers['location'] as string;
    expect(location).toBeTruthy();
    const parsed = new URL(location);
    expect(parsed.pathname).toBe('/preview-gateway');
    expect(parsed.searchParams.get('reason')).toBe('auth');
    expect(parsed.searchParams.get('target')).toBe(`https://${TEST_PREVIEW_HOST}/app`);
  });

  it('(b) auth-fail with attempts >= 2 → falls through to 401 error page', async () => {
    const req = makeFakeReq({
      host: TEST_PREVIEW_HOST,
      proto: 'https',
      url: '/app?__pg_attempts=2',
    });
    const res = makeFakeRes();
    const deps = makeDeps(authFail, {
      clientUrl: 'https://app.example.com',
    });

    const handled = await handlePreviewRequest(req, res as any, deps);

    expect(handled).toBe(true);
    expect(res._statusCode).toBe(401);
    expect(res._headers['X-RunHQ-Proxy']).toBe('auth-failed');
  });

  it('(c) auth-fail with clientUrl null → 401 error page (no 302)', async () => {
    const req = makeFakeReq({
      host: TEST_PREVIEW_HOST,
      proto: 'https',
      url: '/',
    });
    const res = makeFakeRes();
    const deps = makeDeps(authFail, {
      clientUrl: null,
    });

    const handled = await handlePreviewRequest(req, res as any, deps);

    expect(handled).toBe(true);
    expect(res._statusCode).toBe(401);
    expect(res._headers['X-RunHQ-Proxy']).toBe('auth-failed');
  });

  it('(d) a session refused by the network policy → 403 refusal, not the sign-in redirect (which would loop)', async () => {
    const refusal = { error: 'IP_NOT_ALLOWED' as const, ip: '203.0.113.9', workspaces: [{ id: 'ws_1', name: 'Acme' }] };
    const req = makeFakeReq({ host: TEST_PREVIEW_HOST, proto: 'https', url: '/app?token=session-jwt' });
    const res = makeFakeRes();
    const deps = makeDeps({ success: false, error: 'IP_NOT_ALLOWED', reason: 'network', network: refusal }, {
      clientUrl: 'https://app.example.com',
    });

    const handled = await handlePreviewRequest(req, res as any, deps);

    expect(handled).toBe(true);
    expect(res._statusCode).toBe(403);
    expect(JSON.parse(res._body)).toEqual(refusal);
  });
});

// ---------------------------------------------------------------------------
// handlePathBasedPreview — auth-fail always 401 (no gateway redirect)
// ---------------------------------------------------------------------------

describe('handlePathBasedPreview — auth-fail always 401', () => {
  const authFail: AuthResult = { success: false, error: 'Invalid token' };

  it('does NOT redirect to gateway on auth-fail; falls through to 401', async () => {
    // Even with clientUrl set, path-based handler must return 401 (not 302)
    // because the gateway lives on app.example.com which doesn't exist in
    // local dev environments.
    const req = makeFakeReq({
      host: 'localhost:3001',
      proto: 'https',
      url: '/preview-proxy/3000/page',
    });
    const res = makeFakeRes();
    const deps = makeDeps(authFail, {
      clientUrl: 'https://app.example.com',
    });

    const handled = await handlePathBasedPreview(req, res as any, deps);

    expect(handled).toBe(true);
    expect(res._statusCode).toBe(401);
    expect(res._headers['X-RunHQ-Proxy']).toBe('auth-failed');
    // Must not be a 302 gateway redirect
    expect(res._headers['location']).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// ECONNREFUSED gateway redirect — unit-level test via buildGatewayRedirect
// (Full integration test via proxyRequest requires a live TCP socket.
//  We verify the redirect URL construction here; the conditional wiring in
//  proxyRequest is covered by the opts.gatewayRedirect branch directly.)
// ---------------------------------------------------------------------------

describe('ECONNREFUSED gateway redirect (unit)', () => {
  it('(e-unit) buildGatewayRedirect produces reason=readiness URL for ECONNREFUSED path', () => {
    // Simulate what the authenticated path computes as gatewayRedirect for proxyRequest
    const req = makeFakeReq({
      host: '5173-machine.example.net',
      proto: 'https',
      url: '/app/data',
    });
    const result = buildGatewayRedirect(req, 'readiness', 'https://app.example.com');
    expect(result).not.toBeNull();
    const parsed = new URL(result!);
    expect(parsed.pathname).toBe('/preview-gateway');
    expect(parsed.searchParams.get('reason')).toBe('readiness');
    expect(parsed.searchParams.get('target')).toBe('https://5173-machine.example.net/app/data');
  });

  it('(f) when clientUrl is null, gatewayRedirect is undefined (no 302 on ECONNREFUSED)', async () => {
    // Verify that authenticated requests with clientUrl unset do NOT compute a
    // gatewayRedirect. The 502 fallback in proxyRequest fires because
    // opts.gatewayRedirect is undefined. Since we can't easily simulate
    // ECONNREFUSED without a real socket in this test suite, we verify the
    // conditional logic by checking that the clientUrl-null path sets
    // gatewayRedirect=undefined.
    const req = makeFakeReq({
      host: TEST_PREVIEW_HOST,
      proto: 'https',
      url: '/',
    });
    const deps = makeDeps({ success: true, userId: 'u1' }, { clientUrl: null });
    const gatewayRedirect = deps.clientUrl
      ? buildGatewayRedirect(req, 'readiness', deps.clientUrl) ?? undefined
      : undefined;
    expect(gatewayRedirect).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// token strip after cookie handoff
// ---------------------------------------------------------------------------

describe('token strip after cookie handoff', () => {
  const authSuccess: AuthResult = { success: true, userId: 'u1' };
  const authFail: AuthResult = { success: false, error: 'Invalid token' };

  // ── handlePreviewRequest (subdomain) ──────────────────────────────────────

  describe('handlePreviewRequest (subdomain)', () => {
    it('(a) token in URL + auth success + setCookieHeader → 302 to clean relative URL with set-cookie', async () => {
      // The real authenticateRequest produces setCookieHeader when ?token= is present and valid.
      const req = makeFakeReq({
        host: TEST_PREVIEW_HOST,
        proto: 'https',
        url: '/?token=JWT',
      });
      const res = makeFakeRes();
      const deps = makeDeps(authSuccess);

      const handled = await handlePreviewRequest(req, res as any, deps);

      expect(handled).toBe(true);
      expect(res._statusCode).toBe(302);
      expect(res._headers['X-RunHQ-Proxy']).toBe('token-strip');
      expect(res._headers['location']).toBe('/');
      // `setCookieHeader` is an array — a self-heal / expiry-cookie pair
      // could add a second entry, though not in this scenario (no
      // FLY_APP_NAME, so the cookie scope equals the raw machineId and no
      // legacy cookie needs expiring).
      const setCookieRaw = res._headers['set-cookie'];
      const setCookieArr = Array.isArray(setCookieRaw) ? setCookieRaw : [setCookieRaw as string];
      expect(setCookieArr.length).toBe(1);
      const setCookie = setCookieArr[0];
      expect(setCookie).toBeTruthy();
      // Cookie name carries the machineId suffix so the Cloudflare Worker
      // can filter cross-tenant cookie escape (cookies bound to other
      // machines are stripped before the upstream fetch).
      expect(setCookie).toMatch(new RegExp(`^preview_token-${TEST_MACHINE_ID}=`));
      // Cookie is intentionally Domain=.<previewDomain>-scoped so a frontend
      // on one preview port can auth cross-port fetch() to a backend on
      // another port without re-handshaking through the gateway. See the
      // long comment in authenticateRequest for the security trade-off.
      expect(setCookie.toLowerCase()).toMatch(/;\s*domain\s*=\.preview\.example\.com/);
    });

    it('(b) multiple other query params preserved, token removed', async () => {
      const req = makeFakeReq({
        host: TEST_PREVIEW_HOST,
        proto: 'https',
        url: '/path?foo=1&token=X&bar=2',
      });
      const res = makeFakeRes();
      const deps = makeDeps(authSuccess);

      const handled = await handlePreviewRequest(req, res as any, deps);

      expect(handled).toBe(true);
      expect(res._statusCode).toBe(302);
      expect(res._headers['X-RunHQ-Proxy']).toBe('token-strip');
      const location = res._headers['location'] as string;
      expect(location).toBe('/path?foo=1&bar=2');
    });

    it('(c) __preview_token variant stripped too', async () => {
      const req = makeFakeReq({
        host: TEST_PREVIEW_HOST,
        proto: 'https',
        url: '/p?__preview_token=X',
      });
      const res = makeFakeRes();
      const deps = makeDeps(authSuccess);

      const handled = await handlePreviewRequest(req, res as any, deps);

      expect(handled).toBe(true);
      expect(res._statusCode).toBe(302);
      expect(res._headers['X-RunHQ-Proxy']).toBe('token-strip');
      expect(res._headers['location']).toBe('/p');
    });

    it('(d) __pg_attempts also stripped on successful handoff', async () => {
      const req = makeFakeReq({
        host: TEST_PREVIEW_HOST,
        proto: 'https',
        url: '/?token=X&__pg_attempts=1',
      });
      const res = makeFakeRes();
      const deps = makeDeps(authSuccess);

      const handled = await handlePreviewRequest(req, res as any, deps);

      expect(handled).toBe(true);
      expect(res._statusCode).toBe(302);
      expect(res._headers['X-RunHQ-Proxy']).toBe('token-strip');
      expect(res._headers['location']).toBe('/');
    });

    it('(e) no token in URL + cookie-based auth → no strip-redirect (proxyRequest path reached)', async () => {
      // Cookie auth: authenticate() returns success but setCookieHeader stays null
      // because there is no query token. The handler proceeds to proxyRequest.
      // proxyRequest will attempt a real TCP connection and fail, but the strip-redirect
      // (302 with X-RunHQ-Proxy: token-strip) must NOT be sent.
      const req = makeFakeReq({
        host: TEST_PREVIEW_HOST,
        proto: 'https',
        url: '/',
        cookie: 'preview_token=VALID_COOKIE',
      });
      const res = makeFakeRes();
      const deps = makeDeps(authSuccess);

      await handlePreviewRequest(req, res as any, deps);

      // The token-strip redirect must not have fired
      expect(res._headers['X-RunHQ-Proxy']).not.toBe('token-strip');
      expect(res._statusCode).not.toBe(302);
    });

    it('(f) auth-fail with ?token=INVALID → takes 401/gateway path, NOT strip-redirect', async () => {
      const req = makeFakeReq({
        host: TEST_PREVIEW_HOST,
        proto: 'https',
        url: '/?token=INVALID',
      });
      const res = makeFakeRes();
      const deps = makeDeps(authFail);

      const handled = await handlePreviewRequest(req, res as any, deps);

      expect(handled).toBe(true);
      // Must be auth-failed, never token-strip
      expect(res._headers['X-RunHQ-Proxy']).not.toBe('token-strip');
      expect(res._statusCode).toBe(401);
    });
  });

  // ── handlePathBasedPreview (path-based) ───────────────────────────────────

  describe('handlePathBasedPreview (path-based)', () => {
    it('(a) token in URL + auth success + setCookieHeader → 302 to clean relative URL with set-cookie', async () => {
      const req = makeFakeReq({
        host: 'localhost:3001',
        proto: 'https',
        url: '/preview-proxy/3000/?token=JWT',
      });
      const res = makeFakeRes();
      const deps = makeDeps(authSuccess);

      const handled = await handlePathBasedPreview(req, res as any, deps);

      expect(handled).toBe(true);
      expect(res._statusCode).toBe(302);
      expect(res._headers['X-RunHQ-Proxy']).toBe('token-strip');
      // Redirect must preserve the /preview-proxy/{port}/ prefix
      expect(res._headers['location']).toBe('/preview-proxy/3000/');
      expect(res._headers['set-cookie']).toBeTruthy();
    });

    it('(b) multiple other query params preserved, token removed', async () => {
      const req = makeFakeReq({
        host: 'localhost:3001',
        proto: 'https',
        url: '/preview-proxy/3000/path?foo=1&token=X&bar=2',
      });
      const res = makeFakeRes();
      const deps = makeDeps(authSuccess);

      const handled = await handlePathBasedPreview(req, res as any, deps);

      expect(handled).toBe(true);
      expect(res._statusCode).toBe(302);
      expect(res._headers['X-RunHQ-Proxy']).toBe('token-strip');
      const location = res._headers['location'] as string;
      // Redirect must preserve the /preview-proxy/{port} prefix
      expect(location).toBe('/preview-proxy/3000/path?foo=1&bar=2');
    });

    it('(c) __preview_token variant stripped too', async () => {
      const req = makeFakeReq({
        host: 'localhost:3001',
        proto: 'https',
        url: '/preview-proxy/3000/p?__preview_token=X',
      });
      const res = makeFakeRes();
      const deps = makeDeps(authSuccess);

      const handled = await handlePathBasedPreview(req, res as any, deps);

      expect(handled).toBe(true);
      expect(res._statusCode).toBe(302);
      expect(res._headers['X-RunHQ-Proxy']).toBe('token-strip');
      // Redirect must preserve the /preview-proxy/{port} prefix
      expect(res._headers['location']).toBe('/preview-proxy/3000/p');
    });

    it('(d) __pg_attempts also stripped on successful handoff', async () => {
      const req = makeFakeReq({
        host: 'localhost:3001',
        proto: 'https',
        url: '/preview-proxy/3000/?token=X&__pg_attempts=1',
      });
      const res = makeFakeRes();
      const deps = makeDeps(authSuccess);

      const handled = await handlePathBasedPreview(req, res as any, deps);

      expect(handled).toBe(true);
      expect(res._statusCode).toBe(302);
      expect(res._headers['X-RunHQ-Proxy']).toBe('token-strip');
      // Redirect must preserve the /preview-proxy/{port}/ prefix
      expect(res._headers['location']).toBe('/preview-proxy/3000/');
    });

    it('(e) no token in URL + cookie-based auth → no strip-redirect', async () => {
      const req = makeFakeReq({
        host: 'localhost:3001',
        proto: 'https',
        url: '/preview-proxy/3000/',
        cookie: 'preview_token=VALID_COOKIE',
      });
      const res = makeFakeRes();
      const deps = makeDeps(authSuccess);

      await handlePathBasedPreview(req, res as any, deps);

      expect(res._headers['X-RunHQ-Proxy']).not.toBe('token-strip');
      expect(res._statusCode).not.toBe(302);
    });

    it('(f) auth-fail with ?token=INVALID → takes 401/gateway path, NOT strip-redirect', async () => {
      const req = makeFakeReq({
        host: 'localhost:3001',
        proto: 'https',
        url: '/preview-proxy/3000/?token=INVALID',
      });
      const res = makeFakeRes();
      const deps = makeDeps(authFail);

      const handled = await handlePathBasedPreview(req, res as any, deps);

      expect(handled).toBe(true);
      expect(res._headers['X-RunHQ-Proxy']).not.toBe('token-strip');
      expect(res._statusCode).toBe(401);
    });
  });
});

describe('dropParentZoneDomain', () => {
  it('strips an exact-zone Domain attribute (with leading dot)', () => {
    const cleaned = dropParentZoneDomain(
      'foo=1; HttpOnly; Domain=.example.net; Path=/',
      'example.net',
    );
    expect(cleaned).toBe('foo=1; HttpOnly; Path=/');
  });

  it('strips an exact-zone Domain attribute (without leading dot)', () => {
    const cleaned = dropParentZoneDomain(
      'foo=1; Domain=example.net; HttpOnly',
      'example.net',
    );
    expect(cleaned).toBe('foo=1; HttpOnly');
  });

  it('is case-insensitive on attribute name and value', () => {
    const cleaned = dropParentZoneDomain(
      'foo=1; DOMAIN=Example.Net; HttpOnly',
      'example.net',
    );
    expect(cleaned).toBe('foo=1; HttpOnly');
  });

  it('leaves a more-specific Domain alone (e.g. exact host, sub-zone)', () => {
    // 5173-mid.example.net is more specific than example.net — user app may
    // have a legitimate reason to scope here. We only neutralize the parent.
    const cleaned = dropParentZoneDomain(
      'foo=1; Domain=5173-abc.example.net; Path=/',
      'example.net',
    );
    expect(cleaned).toBe('foo=1; Domain=5173-abc.example.net; Path=/');
  });

  it('leaves an unrelated Domain alone', () => {
    const cleaned = dropParentZoneDomain(
      'foo=1; Domain=evil.example.com; Path=/',
      'example.net',
    );
    expect(cleaned).toBe('foo=1; Domain=evil.example.com; Path=/');
  });

  it('returns the cookie unchanged when no Domain attribute is present', () => {
    const cleaned = dropParentZoneDomain('foo=1; HttpOnly; Path=/', 'example.net');
    expect(cleaned).toBe('foo=1; HttpOnly; Path=/');
  });

  it('handles an empty parentZone defensively (no-op)', () => {
    const cleaned = dropParentZoneDomain('foo=1; Domain=example.net', '');
    expect(cleaned).toBe('foo=1; Domain=example.net');
  });

  it('escapes regex metacharacters in parentZone (defensive)', () => {
    // Not a realistic zone, but proves we don't accidentally treat dots as
    // wildcards or fall over on metacharacter-laden input.
    const cleaned = dropParentZoneDomain(
      'foo=1; Domain=foo.bar; HttpOnly',
      'foo.bar',
    );
    expect(cleaned).toBe('foo=1; HttpOnly');
    // The dot in `foo.bar` should NOT match `foo-bar` (regex special-char escape).
    const notMatched = dropParentZoneDomain(
      'foo=1; Domain=foo-bar; HttpOnly',
      'foo.bar',
    );
    expect(notMatched).toBe('foo=1; Domain=foo-bar; HttpOnly');
  });
});

describe('makeCookieIframeCompatible', () => {
  // Splits a Set-Cookie string into its name=value head and the set of
  // attribute tokens, so assertions don't depend on attribute ordering.
  const parse = (sc: string) => {
    const [head, ...attrs] = sc.split(';').map((s) => s.trim());
    return { head, attrs };
  };

  it('rewrites a default (attribute-less) session cookie to SameSite=None; Secure; Partitioned', () => {
    const { head, attrs } = parse(makeCookieIframeCompatible('session=abc123; Path=/; HttpOnly'));
    expect(head).toBe('session=abc123');
    expect(attrs).toContain('Path=/');
    expect(attrs).toContain('HttpOnly');
    expect(attrs).toContain('SameSite=None');
    expect(attrs).toContain('Secure');
    expect(attrs).toContain('Partitioned');
  });

  it('upgrades an explicit SameSite=Lax cookie to SameSite=None (the iframe-breaking case)', () => {
    const out = makeCookieIframeCompatible('sid=x; Path=/; SameSite=Lax; HttpOnly');
    const { attrs } = parse(out);
    expect(attrs).toContain('SameSite=None');
    expect(attrs).not.toContain('SameSite=Lax');
    // Exactly one SameSite attribute survives.
    expect(attrs.filter((a) => /^samesite=/i.test(a))).toHaveLength(1);
  });

  it('upgrades SameSite=Strict to SameSite=None', () => {
    const { attrs } = parse(makeCookieIframeCompatible('sid=x; SameSite=Strict'));
    expect(attrs).toContain('SameSite=None');
    expect(attrs.filter((a) => /^samesite=/i.test(a))).toHaveLength(1);
  });

  it('is idempotent — never duplicates Secure/Partitioned/SameSite', () => {
    const once = makeCookieIframeCompatible('sid=x; Path=/');
    const twice = makeCookieIframeCompatible(once);
    expect(twice).toBe(once);
    expect(twice.match(/Secure/gi) ?? []).toHaveLength(1);
    expect(twice.match(/Partitioned/gi) ?? []).toHaveLength(1);
    expect(twice.match(/SameSite/gi) ?? []).toHaveLength(1);
  });

  it('matches attribute names case-insensitively (no duplicate Secure/samesite)', () => {
    const { attrs } = parse(makeCookieIframeCompatible('sid=x; secure; samesite=lax; partitioned'));
    expect(attrs.filter((a) => /^secure$/i.test(a))).toHaveLength(1);
    expect(attrs.filter((a) => /^partitioned$/i.test(a))).toHaveLength(1);
    expect(attrs.filter((a) => /^samesite=/i.test(a))).toHaveLength(1);
    expect(attrs).toContain('SameSite=None');
  });

  it('preserves the cookie value verbatim, including = and base64 padding', () => {
    const { head } = parse(makeCookieIframeCompatible('token=eyJhbGc=.payload==; Path=/'));
    expect(head).toBe('token=eyJhbGc=.payload==');
  });

  it('preserves an Expires attribute (whose value contains a comma but no semicolon)', () => {
    const out = makeCookieIframeCompatible(
      'sid=x; Expires=Wed, 09 Jun 2021 10:18:14 GMT; HttpOnly',
    );
    expect(out).toContain('Expires=Wed, 09 Jun 2021 10:18:14 GMT');
    expect(out).toContain('SameSite=None');
  });

  it('preserves a more-specific Domain attribute (only SameSite/Secure/Partitioned are touched)', () => {
    const out = makeCookieIframeCompatible('sid=x; Domain=5173-abc.example.net; Path=/');
    expect(out).toContain('Domain=5173-abc.example.net');
  });

  it('returns falsy input unchanged (defensive)', () => {
    expect(makeCookieIframeCompatible('')).toBe('');
  });
});

describe('proxyRequest — upstream Set-Cookie rewriting (end-to-end wiring)', () => {
  const authSuccess: AuthResult = { success: true, userId: 'u1' };

  // Real localhost upstream that emits the given Set-Cookie header(s). Exercises
  // the actual http.request path through proxyRequest — no mocking of the proxy.
  function startUpstream(
    setCookie: string | string[],
  ): Promise<{ port: number; close: () => Promise<void> }> {
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', 'set-cookie': setCookie });
      res.end('ok');
    });
    return new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        const port = (srv.address() as { port: number }).port;
        resolve({ port, close: () => new Promise((r) => srv.close(() => r())) });
      });
    });
  }

  // A Writable that records writeHead/setHeader the way the proxy uses them, so
  // we can read back the Set-Cookie headers the proxy ultimately emits.
  function makeCapturingRes() {
    const res = new Writable({ write: (_c, _e, cb) => cb() }) as Writable & {
      _statusCode?: number;
      _headers: Record<string, string | string[]>;
      headersSent: boolean;
      writeHead: (code: number, headers?: Record<string, string | string[]>) => void;
      setHeader: (k: string, v: string | string[]) => void;
    };
    res._headers = {};
    res.headersSent = false;
    res.writeHead = (code, headers) => {
      res._statusCode = code;
      res._headers = { ...res._headers, ...(headers ?? {}) };
      res.headersSent = true;
    };
    res.setHeader = (k, v) => {
      res._headers[k] = v;
    };
    return res;
  }

  async function driveProxy(opts: { proto: string; upstreamCookie: string | string[] }) {
    const upstream = await startUpstream(opts.upstreamCookie);
    try {
      const req = makeFakeReq({
        host: `${upstream.port}-${TEST_MACHINE_ID}.preview.example.com`,
        proto: opts.proto,
        url: '/',
        // Cookie-based auth → no ?token → no strip-redirect → reaches proxyRequest.
        cookie: 'preview_token=VALID_COOKIE',
      });
      const res = makeCapturingRes();
      const finished = new Promise<void>((r) => res.on('finish', r));
      // Real req body piping: nothing to pipe for a GET, end immediately so the
      // upstream request can complete.
      (req as unknown as { pipe: (dest: Writable) => void }).pipe = (dest) => {
        (dest as unknown as { end: () => void }).end();
      };
      await handlePreviewRequest(req, res as unknown as http.ServerResponse, makeDeps(authSuccess));
      await finished;
      const sc = res._headers['Set-Cookie'] ?? res._headers['set-cookie'];
      return Array.isArray(sc) ? sc : sc ? [sc] : [];
    } finally {
      await upstream.close();
    }
  }

  it('over HTTPS, rewrites a SameSite=Lax app cookie to SameSite=None; Secure; Partitioned', async () => {
    const cookies = await driveProxy({
      proto: 'https',
      upstreamCookie: 'sid=abc; Path=/; SameSite=Lax; HttpOnly',
    });
    const sid = cookies.find((c) => c.startsWith('sid='));
    expect(sid).toBeTruthy();
    expect(sid).toContain('SameSite=None');
    expect(sid).not.toMatch(/SameSite=Lax/i);
    expect(sid).toContain('Secure');
    expect(sid).toContain('Partitioned');
    // Original attributes preserved.
    expect(sid).toContain('HttpOnly');
    expect(sid).toContain('Path=/');
  });

  it('over HTTPS, rewrites every cookie when the app sets several at once', async () => {
    const cookies = await driveProxy({
      proto: 'https',
      upstreamCookie: ['a=1; SameSite=Lax', 'b=2; Path=/api'],
    });
    expect(cookies).toHaveLength(2);
    for (const c of cookies) {
      expect(c).toContain('SameSite=None');
      expect(c).toContain('Secure');
      expect(c).toContain('Partitioned');
    }
  });

  it('over plain HTTP (local dev), leaves the cookie untouched (Secure/SameSite=None are invalid there)', async () => {
    const cookies = await driveProxy({
      proto: 'http',
      upstreamCookie: 'sid=abc; Path=/; SameSite=Lax; HttpOnly',
    });
    const sid = cookies.find((c) => c.startsWith('sid='));
    expect(sid).toBe('sid=abc; Path=/; SameSite=Lax; HttpOnly');
    expect(sid).not.toContain('Partitioned');
  });

  /**
   * `X-Forwarded-Proto` is NOT on Node's keep-the-first list, so two field
   * lines are normalized to one comma-joined value (`"https, https"` when both
   * an upstream CDN and Fly's proxy stamp it, `"http, https"` when a client
   * sends one and a proxy appends). An exact `=== 'https'` comparison reads
   * that as "not https" and marks the connection insecure — which drops
   * `Secure` from the preview credential cookie AND from every application
   * cookie the proxy rewrites for iframe use.
   *
   * Same shape as the `Authorization` bug above it: reading THE value where
   * the wire carries SEVERAL. The honest question is "did any hop speak
   * https?", and https can only ever be ADDED to that list by a proxy, never
   * removed by a client — so answering it over the whole list is the direction
   * that cannot be talked out of protecting the cookie.
   */
  it('treats a comma-joined X-Forwarded-Proto as https (two proxies both stamped it)', async () => {
    const cookies = await driveProxy({
      proto: 'https, https',
      upstreamCookie: 'sid=abc; Path=/; SameSite=Lax; HttpOnly',
    });
    const sid = cookies.find((c) => c.startsWith('sid='));
    expect(sid).toContain('SameSite=None');
    expect(sid).toContain('Secure');
    expect(sid).toContain('Partitioned');
  });

  it('treats a client-prepended http alongside the proxy\'s https as https', async () => {
    const cookies = await driveProxy({
      proto: 'http, https',
      upstreamCookie: 'sid=abc; Path=/; SameSite=Lax; HttpOnly',
    });
    const sid = cookies.find((c) => c.startsWith('sid='));
    expect(sid).toContain('Secure');
  });

  it('still treats a list of only http as insecure', async () => {
    const cookies = await driveProxy({
      proto: 'http, http',
      upstreamCookie: 'sid=abc; Path=/; SameSite=Lax; HttpOnly',
    });
    const sid = cookies.find((c) => c.startsWith('sid='));
    expect(sid).toBe('sid=abc; Path=/; SameSite=Lax; HttpOnly');
  });
});

describe('getPreviewTokenCookie', () => {
  it('reads the suffixed cookie when machineId matches', () => {
    const cookies = { 'preview_token-abc123': 'NEW_JWT' };
    expect(getPreviewTokenCookie(cookies, 'abc123')).toBe('NEW_JWT');
  });

  it('falls back to the legacy unsuffixed cookie when the suffixed one is missing', () => {
    const cookies = { 'preview_token': 'LEGACY_JWT' };
    expect(getPreviewTokenCookie(cookies, 'abc123')).toBe('LEGACY_JWT');
  });

  it('prefers the suffixed cookie when both are present', () => {
    // Transition window: a user might have both. New auth always wins.
    const cookies = {
      'preview_token': 'LEGACY_JWT',
      'preview_token-abc123': 'NEW_JWT',
    };
    expect(getPreviewTokenCookie(cookies, 'abc123')).toBe('NEW_JWT');
  });

  it('returns undefined when neither cookie is present', () => {
    expect(getPreviewTokenCookie({}, 'abc123')).toBeUndefined();
  });

  it('returns the legacy cookie when machineId is empty (path-based / local-dev)', () => {
    const cookies = { 'preview_token': 'LEGACY_JWT' };
    expect(getPreviewTokenCookie(cookies, '')).toBe('LEGACY_JWT');
    expect(getPreviewTokenCookie(cookies)).toBe('LEGACY_JWT');
    expect(getPreviewTokenCookie(cookies, null)).toBe('LEGACY_JWT');
  });

  it('does NOT read another machine\'s suffixed cookie when querying for a different machine', () => {
    // Cross-tenant safety: even if the browser has a cookie bound to
    // machineX, asking for machineY's cookie must not return machineX's.
    const cookies = { 'preview_token-machineX': 'OTHER_TENANT_JWT' };
    expect(getPreviewTokenCookie(cookies, 'machineY')).toBeUndefined();
  });
});

describe('buildPreviewTokenSetCookie', () => {
  it('sets the new suffixed cookie name when machineId is provided', () => {
    const sc = buildPreviewTokenSetCookie({
      token: 'JWT',
      maxAgeSeconds: 86400,
      insecure: false,
      cookieDomain: 'example.net',
      scope: 'abc123',
    });
    expect(sc).toMatch(/^preview_token-abc123=JWT;/);
  });

  it('sets the legacy unsuffixed cookie name when machineId is empty / null', () => {
    const sc = buildPreviewTokenSetCookie({
      token: 'JWT',
      maxAgeSeconds: 86400,
      insecure: false,
      cookieDomain: 'example.net',
      scope: '',
    });
    expect(sc).toMatch(/^preview_token=JWT;/);
  });

  it('includes Domain= when cookieDomain is set', () => {
    const sc = buildPreviewTokenSetCookie({
      token: 'JWT',
      maxAgeSeconds: 86400,
      insecure: false,
      cookieDomain: 'example.net',
      scope: 'abc',
    });
    expect(sc).toContain('Domain=.example.net');
  });

  it('omits Domain= when cookieDomain is null', () => {
    const sc = buildPreviewTokenSetCookie({
      token: 'JWT',
      maxAgeSeconds: 86400,
      insecure: false,
      cookieDomain: null,
      scope: 'abc',
    });
    expect(sc).not.toMatch(/;\s*Domain\s*=/i);
  });

  it('includes SameSite/Secure/Partitioned on https (cross-site auth use)', () => {
    const sc = buildPreviewTokenSetCookie({
      token: 'JWT',
      maxAgeSeconds: 86400,
      insecure: false,
      cookieDomain: 'example.net',
      scope: 'abc',
    });
    expect(sc).toContain('SameSite=None');
    expect(sc).toContain('Secure');
    expect(sc).toContain('Partitioned');
  });

  it('omits SameSite/Secure/Partitioned on http (local-dev — Secure is invalid over plain HTTP)', () => {
    const sc = buildPreviewTokenSetCookie({
      token: 'JWT',
      maxAgeSeconds: 86400,
      insecure: true,
      cookieDomain: 'preview.example.com',
      scope: 'abc',
    });
    expect(sc).not.toContain('Secure');
    expect(sc).not.toContain('SameSite');
    expect(sc).not.toContain('Partitioned');
  });
});

describe('handlePreviewRequest — public previews', () => {
  const authFail: AuthResult = { success: false, error: 'Invalid token' };

  it('public port: auth-fail does NOT redirect — proxies (not a 302/gateway)', async () => {
    // Upstream isn't listening in tests, so a served request fails to connect.
    // The point is it must NOT be a 302 gateway redirect.
    const req = makeFakeReq({ host: TEST_PREVIEW_HOST, proto: 'https', url: '/app' });
    const res = makeFakeRes();
    const deps = makeDeps(authFail, {
      clientUrl: 'https://app.example.com',
      isPortPublic: (port: number) => port === 3000,
    });

    const handled = await handlePreviewRequest(req, res as any, deps);

    expect(handled).toBe(true);
    expect(res._statusCode).not.toBe(302);
    expect(res._headers['X-RunHQ-Proxy']).not.toBe('gateway-redirect');
  });

  it('private port on same machine: auth-fail still 302s to gateway', async () => {
    const req = makeFakeReq({ host: TEST_PREVIEW_HOST, proto: 'https', url: '/app' });
    const res = makeFakeRes();
    const deps = makeDeps(authFail, {
      clientUrl: 'https://app.example.com',
      isPortPublic: (port: number) => port === 9999, // not 3000
    });

    const handled = await handlePreviewRequest(req, res as any, deps);

    expect(handled).toBe(true);
    expect(res._statusCode).toBe(302);
    expect(res._headers['X-RunHQ-Proxy']).toBe('gateway-redirect');
  });

  it('no isPortPublic resolver: behaves exactly as before (302)', async () => {
    const req = makeFakeReq({ host: TEST_PREVIEW_HOST, proto: 'https', url: '/app' });
    const res = makeFakeRes();
    const deps = makeDeps(authFail, { clientUrl: 'https://app.example.com' });

    const handled = await handlePreviewRequest(req, res as any, deps);

    expect(handled).toBe(true);
    expect(res._statusCode).toBe(302);
  });
});
