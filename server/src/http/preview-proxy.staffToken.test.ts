/**
 * Tests for the staff-preview-token auth path in preview-proxy.
 *
 * A request carrying a valid signed staff preview token (`__preview_token`)
 * for the specific port is authorized even when the workspace session auth
 * fails. Invalid/expired/wrong-port tokens fall through to the existing reject
 * behavior (401 or redirect).
 */

import { describe, it, expect, vi, afterEach, beforeAll, afterAll } from 'vitest';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { EventEmitter } from 'events';
import { handlePreviewRequest, handlePathBasedPreview } from './preview-proxy.js';
import type { PreviewProxyDeps } from './preview-proxy.js';
import type { AuthService, AuthResult } from '../auth/index.js';
import { signPreviewToken, verifyPreviewToken } from '../services/prPreview/previewToken.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const SECRET = 'test-staff-secret';
const TEST_PORT = 3101;
// The job currently occupying TEST_PORT — the validator binds the token to it.
const TEST_JOB_ID = 'job_test1';
const TEST_MACHINE_ID = process.env.FLY_MACHINE_ID ?? 'testmachine';
const TEST_PREVIEW_HOST = `${TEST_PORT}-${TEST_MACHINE_ID}.preview.example.com`;

// ---------------------------------------------------------------------------
// Test helpers (mirrors preview-proxy.test.ts style)
// ---------------------------------------------------------------------------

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
  (emitter as any).pipe = () => emitter;
  return emitter;
}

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

/** Build deps where session auth always fails but staff token validator is wired. */
function makeDepsWithStaffValidator(overrides: Partial<PreviewProxyDeps> = {}): PreviewProxyDeps {
  const authFail: AuthResult = { success: false, error: 'Invalid token' };
  const auth: AuthService = {
    mode: 'token',
    networkRefusal: () => null,
    authenticate: vi.fn().mockResolvedValue(authFail),
  };
  return {
    auth,
    previewDomain: 'preview.example.com',
    validateStaffPreviewToken: (token: string, port: number) =>
      verifyPreviewToken(SECRET, token, port, Date.now(), TEST_JOB_ID),
    ...overrides,
  };
}

/** Build deps where session auth always fails and NO staff token validator is wired. */
function makeDepsWithoutStaffValidator(overrides: Partial<PreviewProxyDeps> = {}): PreviewProxyDeps {
  const authFail: AuthResult = { success: false, error: 'Invalid token' };
  const auth: AuthService = {
    mode: 'token',
    networkRefusal: () => null,
    authenticate: vi.fn().mockResolvedValue(authFail),
  };
  return {
    auth,
    previewDomain: 'preview.example.com',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// handlePreviewRequest — subdomain-based
// ---------------------------------------------------------------------------

describe('handlePreviewRequest — staff token cookie handoff', () => {
  it('persists the staff token as an HttpOnly preview cookie and strips it from the URL', async () => {
    const tok = signPreviewToken(SECRET, TEST_PORT, Date.now() + 60_000, TEST_JOB_ID);
    const req = makeFakeReq({
      host: TEST_PREVIEW_HOST,
      proto: 'https',
      url: `/?__preview_token=${tok}`,
    });
    const res = makeFakeRes();
    const deps = makeDepsWithStaffValidator({ clientUrl: null });

    await handlePreviewRequest(req, res as any, deps);

    // Token in the query → cookie handoff + strip redirect (so the token leaves
    // the URL but rides subsequent asset / WS requests via the cookie).
    expect(res._statusCode).toBe(302);
    expect(res._headers['X-RunHQ-Proxy']).toBe('token-strip');
    const setCookie = String(res._headers['set-cookie'] ?? '');
    expect(setCookie).toContain(`preview_token-${TEST_MACHINE_ID}=${tok}`);
    expect(setCookie).toContain('HttpOnly');
    // Redirect target must not carry the token anymore.
    expect(String(res._headers['location'] ?? '')).not.toContain('__preview_token');
  });

  it('authorizes a follow-up request whose staff token is already in the cookie (no re-set, no redirect)', async () => {
    const tok = signPreviewToken(SECRET, TEST_PORT, Date.now() + 60_000, TEST_JOB_ID);
    const req = makeFakeReq({
      host: TEST_PREVIEW_HOST,
      proto: 'https',
      url: '/asset.js',
      cookie: `preview_token-${TEST_MACHINE_ID}=${tok}`,
    });
    const res = makeFakeRes();
    const deps = makeDepsWithStaffValidator({ clientUrl: null });

    await handlePreviewRequest(req, res as any, deps);

    // Authorized via the cookie → no 401, and no token-strip redirect (the
    // token is already in the cookie, so it is not re-emitted).
    expect(res._statusCode).not.toBe(401);
    expect(res._headers['X-RunHQ-Proxy']).not.toBe('auth-failed');
    expect(res._headers['X-RunHQ-Proxy']).not.toBe('token-strip');
  });
});

describe('handlePreviewRequest — staff preview token', () => {
  it('authorizes a request carrying a valid staff token for the correct port (no 401)', async () => {
    const tok = signPreviewToken(SECRET, TEST_PORT, Date.now() + 60_000, TEST_JOB_ID);
    const req = makeFakeReq({
      host: TEST_PREVIEW_HOST,
      proto: 'https',
      url: `/?__preview_token=${tok}`,
    });
    const res = makeFakeRes();
    const deps = makeDepsWithStaffValidator({ clientUrl: null });

    const handled = await handlePreviewRequest(req, res as any, deps);

    expect(handled).toBe(true);
    // Should NOT be a 401 — the staff token grants access.
    // The handler proceeds to proxy (port 3101 will be refused, which is a 502/error),
    // so we assert it is NOT 401/auth-failed.
    expect(res._statusCode).not.toBe(401);
    expect(res._headers['X-RunHQ-Proxy']).not.toBe('auth-failed');
  });

  it('authorizes a valid staff token sitting in the SECOND ?token= position', async () => {
    // `presentedToken` came from the FIRST value of the parameter only, so a
    // staff token appended after an application's own `?token=` was never
    // offered to the validator and the staff user was denied.
    const tok = signPreviewToken(SECRET, TEST_PORT, Date.now() + 60_000, TEST_JOB_ID);
    const req = makeFakeReq({
      host: TEST_PREVIEW_HOST,
      proto: 'https',
      url: `/?token=app-opaque&token=${tok}`,
    });
    const res = makeFakeRes();
    const deps = makeDepsWithStaffValidator({ clientUrl: null });

    const handled = await handlePreviewRequest(req, res as any, deps);

    expect(handled).toBe(true);
    expect(res._statusCode).not.toBe(401);
    expect(res._headers['X-RunHQ-Proxy']).not.toBe('auth-failed');
    // …and the staff credential is what gets persisted + stripped, while the
    // application's own `?token=` survives in the clean URL.
    expect(String(res._headers['set-cookie'] ?? res._headers['Set-Cookie'] ?? '')).toContain(tok);
    expect(String(res._headers['location'] ?? '')).toBe('/?token=app-opaque');
  });

  it('does NOT authorize a request with an expired staff token → 401', async () => {
    // Expired 1 second ago
    const tok = signPreviewToken(SECRET, TEST_PORT, Date.now() - 1_000, TEST_JOB_ID);
    const req = makeFakeReq({
      host: TEST_PREVIEW_HOST,
      proto: 'https',
      url: `/?__preview_token=${tok}`,
    });
    const res = makeFakeRes();
    const deps = makeDepsWithStaffValidator({ clientUrl: null });

    const handled = await handlePreviewRequest(req, res as any, deps);

    expect(handled).toBe(true);
    expect(res._statusCode).toBe(401);
    expect(res._headers['X-RunHQ-Proxy']).toBe('auth-failed');
  });

  it('does NOT authorize a staff token signed for a DIFFERENT port → 401', async () => {
    // Token is for port 9999, but request is to port 3101
    const tok = signPreviewToken(SECRET, 9999, Date.now() + 60_000, TEST_JOB_ID);
    const req = makeFakeReq({
      host: TEST_PREVIEW_HOST, // 3101
      proto: 'https',
      url: `/?__preview_token=${tok}`,
    });
    const res = makeFakeRes();
    const deps = makeDepsWithStaffValidator({ clientUrl: null });

    const handled = await handlePreviewRequest(req, res as any, deps);

    expect(handled).toBe(true);
    expect(res._statusCode).toBe(401);
    expect(res._headers['X-RunHQ-Proxy']).toBe('auth-failed');
  });

  it('does NOT authorize when no token is presented → 401', async () => {
    const req = makeFakeReq({
      host: TEST_PREVIEW_HOST,
      proto: 'https',
      url: '/',
    });
    const res = makeFakeRes();
    const deps = makeDepsWithStaffValidator({ clientUrl: null });

    const handled = await handlePreviewRequest(req, res as any, deps);

    expect(handled).toBe(true);
    expect(res._statusCode).toBe(401);
    expect(res._headers['X-RunHQ-Proxy']).toBe('auth-failed');
  });

  it('does NOT authorize when validateStaffPreviewToken dep is absent (inert) → 401', async () => {
    const tok = signPreviewToken(SECRET, TEST_PORT, Date.now() + 60_000, TEST_JOB_ID);
    const req = makeFakeReq({
      host: TEST_PREVIEW_HOST,
      proto: 'https',
      url: `/?__preview_token=${tok}`,
    });
    const res = makeFakeRes();
    // No validateStaffPreviewToken wired — dep absent means inert
    const deps = makeDepsWithoutStaffValidator({ clientUrl: null });

    const handled = await handlePreviewRequest(req, res as any, deps);

    expect(handled).toBe(true);
    expect(res._statusCode).toBe(401);
    expect(res._headers['X-RunHQ-Proxy']).toBe('auth-failed');
  });

  it('existing session auth is unchanged when dep is unset (token mode, auth fails → redirect)', async () => {
    // When clientUrl is set, auth-fail normally redirects to gateway — confirm
    // that adding no validateStaffPreviewToken dep doesn't break this.
    const req = makeFakeReq({
      host: TEST_PREVIEW_HOST,
      proto: 'https',
      url: '/app',
    });
    const res = makeFakeRes();
    const deps = makeDepsWithoutStaffValidator({ clientUrl: 'https://app.example.com' });

    const handled = await handlePreviewRequest(req, res as any, deps);

    expect(handled).toBe(true);
    expect(res._statusCode).toBe(302);
    expect(res._headers['X-RunHQ-Proxy']).toBe('gateway-redirect');
  });
});

// ---------------------------------------------------------------------------
// handlePathBasedPreview — path-based (local dev)
// ---------------------------------------------------------------------------

describe('handlePathBasedPreview — staff preview token', () => {
  it('authorizes a request carrying a valid staff token for the correct port', async () => {
    const tok = signPreviewToken(SECRET, TEST_PORT, Date.now() + 60_000, TEST_JOB_ID);
    const req = makeFakeReq({
      host: 'localhost:3001',
      proto: 'https',
      url: `/preview-proxy/${TEST_PORT}/?__preview_token=${tok}`,
    });
    const res = makeFakeRes();
    const deps = makeDepsWithStaffValidator();

    const handled = await handlePathBasedPreview(req, res as any, deps);

    expect(handled).toBe(true);
    expect(res._statusCode).not.toBe(401);
    expect(res._headers['X-RunHQ-Proxy']).not.toBe('auth-failed');
  });

  it('rejects an expired staff token for path-based preview → 401', async () => {
    const tok = signPreviewToken(SECRET, TEST_PORT, Date.now() - 1_000, TEST_JOB_ID);
    const req = makeFakeReq({
      host: 'localhost:3001',
      proto: 'https',
      url: `/preview-proxy/${TEST_PORT}/?__preview_token=${tok}`,
    });
    const res = makeFakeRes();
    const deps = makeDepsWithStaffValidator();

    const handled = await handlePathBasedPreview(req, res as any, deps);

    expect(handled).toBe(true);
    expect(res._statusCode).toBe(401);
    expect(res._headers['X-RunHQ-Proxy']).toBe('auth-failed');
  });

  it('rejects a staff token for wrong port in path-based preview → 401', async () => {
    const tok = signPreviewToken(SECRET, 9999, Date.now() + 60_000, TEST_JOB_ID);
    const req = makeFakeReq({
      host: 'localhost:3001',
      proto: 'https',
      url: `/preview-proxy/${TEST_PORT}/?__preview_token=${tok}`,
    });
    const res = makeFakeRes();
    const deps = makeDepsWithStaffValidator();

    const handled = await handlePathBasedPreview(req, res as any, deps);

    expect(handled).toBe(true);
    expect(res._statusCode).toBe(401);
    expect(res._headers['X-RunHQ-Proxy']).toBe('auth-failed');
  });

  it('is inert when validateStaffPreviewToken dep is absent → 401', async () => {
    const tok = signPreviewToken(SECRET, TEST_PORT, Date.now() + 60_000, TEST_JOB_ID);
    const req = makeFakeReq({
      host: 'localhost:3001',
      proto: 'https',
      url: `/preview-proxy/${TEST_PORT}/?__preview_token=${tok}`,
    });
    const res = makeFakeRes();
    const deps = makeDepsWithoutStaffValidator();

    const handled = await handlePathBasedPreview(req, res as any, deps);

    expect(handled).toBe(true);
    expect(res._statusCode).toBe(401);
    expect(res._headers['X-RunHQ-Proxy']).toBe('auth-failed');
  });
});

// ---------------------------------------------------------------------------
// Staff-preview cookie migration off the legacy machineId-scoped name
// (see the guard right before `buildStaffPreviewCookie` in preview-proxy.ts)
//
// These drive the REAL handler against a REAL upstream over the network —
// unlike the fake-req/fake-res tests above, `proxyRequest` only attaches
// `setCookieHeader` to the response once the upstream connection actually
// succeeds, so a fake port (ECONNREFUSED → 502, no cookie) can't observe it.
// ---------------------------------------------------------------------------

describe('handlePreviewRequest — staff token cookie migrates off the legacy machineId name', () => {
  let migOrigin: http.Server;
  let migOriginPort: number;
  let migProxy: http.Server;
  let migProxyPort: number;
  const MIG_MACHINE_ID = 'mig-machine';
  const MIG_FLY_APP = 'ws-ws-victim-abc123';

  beforeAll(async () => {
    migOrigin = http.createServer((_req, res) => { res.writeHead(200); res.end('ok'); });
    await new Promise<void>((r) => migOrigin.listen(0, '127.0.0.1', r));
    migOriginPort = (migOrigin.address() as AddressInfo).port;

    const deps = makeDepsWithStaffValidator({ clientUrl: null });
    migProxy = http.createServer((req, res) => {
      void (async () => {
        if (await handlePreviewRequest(req, res, deps)) return;
        res.writeHead(404); res.end();
      })();
    });
    await new Promise<void>((r) => migProxy.listen(0, '127.0.0.1', r));
    migProxyPort = (migProxy.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => { migProxy.close(() => r()); });
    await new Promise<void>((r) => { migOrigin.close(() => r()); });
  });

  afterEach(() => {
    delete process.env.FLY_APP_NAME;
  });

  function migReq(cookie: string): Promise<{ headers: http.IncomingHttpHeaders; statusCode: number | undefined }> {
    return new Promise((resolve, reject) => {
      const r = http.request({
        hostname: '127.0.0.1',
        port: migProxyPort,
        path: '/asset.js',
        headers: {
          host: `${migOriginPort}-${MIG_MACHINE_ID}.preview.example.com`,
          cookie,
        },
      }, (res) => { res.resume(); res.on('end', () => resolve({ headers: res.headers, statusCode: res.statusCode })); });
      r.on('error', reject); r.end();
    });
  }

  it('re-issues under the app-scoped cookie name for a staff user still on the legacy machineId-named cookie', async () => {
    process.env.FLY_APP_NAME = MIG_FLY_APP;
    const tok = signPreviewToken(SECRET, migOriginPort, Date.now() + 60_000, TEST_JOB_ID);

    // Legacy name only — no `preview_token-<MIG_FLY_APP>` cookie yet.
    const { headers, statusCode } = await migReq(`preview_token-${MIG_MACHINE_ID}=${tok}`);

    expect(statusCode).not.toBe(401);
    const setCookies = headers['set-cookie'] ?? [];
    const joined = setCookies.join('\n');
    expect(joined).toContain(`preview_token-${MIG_FLY_APP}=${tok}`);

    // Issuing the new name is only half the migration: the browser must also be
    // told to DROP the machine-scoped one, or it keeps sending a harvestable
    // staff credential under the broader name for the whole migration window.
    // The session-JWT self-heal path already does this (buildLegacyCookieExpiry).
    const legacy = setCookies.find((c) => c.startsWith(`preview_token-${MIG_MACHINE_ID}=`));
    expect(legacy).toBeDefined();
    expect(legacy).toContain('Max-Age=0');
    expect(legacy).not.toContain(tok);

    // …and the older, fully unsuffixed name from before scoping existed.
    const unsuffixed = setCookies.find((c) => c.startsWith('preview_token='));
    expect(unsuffixed).toBeDefined();
    expect(unsuffixed).toContain('Max-Age=0');
  });

  it('does NOT re-issue a cookie for a staff user already on the app-scoped name', async () => {
    process.env.FLY_APP_NAME = MIG_FLY_APP;
    const tok = signPreviewToken(SECRET, migOriginPort, Date.now() + 60_000, TEST_JOB_ID);

    // Already migrated to the app-scoped name.
    const { headers, statusCode } = await migReq(`preview_token-${MIG_FLY_APP}=${tok}`);

    expect(statusCode).not.toBe(401);
    expect(headers['set-cookie']).toBeUndefined();
  });
});
