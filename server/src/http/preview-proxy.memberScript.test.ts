/**
 * memberOnlySetupScript gating.
 *
 * The PR-preview branch badge names an internal git branch and paints RunHQ
 * chrome onto the user's page. Both are fine for a workspace member and wrong
 * for anyone else — and "anyone else" is not distinguishable by cookie:
 * staff preview tokens are persisted into the SAME `preview_token-<mid>`
 * cookie as a real session, and public ports authorize visitors with no cookie
 * at all. Only `sessionAuthenticated` separates them, so these tests drive the
 * real handlers end-to-end through a real upstream and assert on the bytes.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as http from 'http';
import { EventEmitter } from 'events';
import { Writable } from 'stream';
import { handlePreviewRequest, handlePathBasedPreview } from './preview-proxy.js';
import type { PreviewProxyDeps } from './preview-proxy.js';
import type { AuthService, AuthResult } from '../auth/index.js';
import { signPreviewToken, verifyPreviewToken } from '../services/prPreview/previewToken.js';

const SECRET = 'member-script-secret';
const JOB_ID = 'job_member1';
const MACHINE_ID = 'testmachine';

// The server's own machine (the path-based handler reads its cookie scope from it), pinned: on a Fly machine the host's
// would leak in, and off one there is none, so the test would pass or fail by where it runs.
beforeEach(() => {
  vi.stubEnv('FLY_MACHINE_ID', MACHINE_ID);
  vi.stubEnv('FLY_APP_NAME', '');
});
afterEach(() => vi.unstubAllEnvs());
const MARKER = '<script>/*BADGE*/</script>';
/** Distinctive upstream bytes, so a negative assertion can prove the proxy ran. */
const UPSTREAM_BODY = 'UPSTREAM-OK';

/** Real localhost upstream serving HTML, so the proxy's inject path runs. */
function startHtmlUpstream(): Promise<{ port: number; close: () => Promise<void> }> {
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<html><head></head><body>${UPSTREAM_BODY}</body></html>`);
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as { port: number }).port;
      resolve({ port, close: () => new Promise<void>((r) => srv.close(() => r())) });
    });
  });
}

function makeReq(opts: { host: string; url: string; cookie?: string }): http.IncomingMessage {
  const req = new EventEmitter() as http.IncomingMessage;
  req.headers = {
    host: opts.host,
    'x-forwarded-proto': 'https',
    ...(opts.cookie ? { cookie: opts.cookie } : {}),
  };
  req.rawHeaders = [];
  req.url = opts.url;
  req.method = 'GET';
  req.socket = { remoteAddress: '127.0.0.1' } as never;
  // GET has no body: end the upstream request immediately so it can complete.
  (req as unknown as { pipe: (dest: Writable) => Writable }).pipe = (dest) => {
    dest.end();
    return dest;
  };
  return req;
}

type CapturingRes = Writable & {
  _statusCode?: number;
  _headers: Record<string, string | string[]>;
  headersSent: boolean;
  writeHead: (code: number, headers?: Record<string, string | string[]>) => void;
  setHeader: (k: string, v: string | string[]) => void;
  body: () => string;
};

/** Captures the proxied bytes so we can assert on what the visitor receives. */
function makeCapturingRes(): CapturingRes {
  const chunks: string[] = [];
  const res = new Writable({
    write: (c, _e, cb) => {
      chunks.push(String(c));
      cb();
    },
  }) as CapturingRes;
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
  res.body = () => chunks.join('');
  return res;
}

function makeAuth(success: boolean): AuthService {
  const result = (
    success ? { success: true, userId: 'u1' } : { success: false, error: 'nope' }
  ) as AuthResult;
  return { mode: 'token', authenticate: vi.fn().mockResolvedValue(result) } as unknown as AuthService;
}

/**
 * Wait for the response to finish.
 *
 * The ceiling exists so a hung proxy cannot wedge the suite — but it resolves
 * rather than throws, which would let a never-responding proxy masquerade as a
 * clean negative. `expectProxiedButUnbadged` closes that hole by requiring the
 * upstream's bytes, so a timeout surfaces as a failed body assertion.
 */
async function settle(res: CapturingRes): Promise<void> {
  await new Promise<void>((resolve) => {
    if ((res as unknown as { writableEnded: boolean }).writableEnded) return resolve();
    res.on('finish', () => resolve());
    setTimeout(resolve, 3000);
  });
}

/**
 * Assert a negative case NON-vacuously.
 *
 * "the marker is absent" passes trivially on an empty body — a proxy that
 * never responded at all, or bailed before reaching the injection point, would
 * look identical to a correctly-withheld badge. So also require the upstream's
 * own bytes: that proves the request really reached `proxyRequest`, really got
 * a 200 HTML response back, and the badge was withheld by the GATE rather than
 * by an early return.
 */
function expectProxiedButUnbadged(body: string): void {
  expect(body).toContain(UPSTREAM_BODY);
  expect(body).not.toContain(MARKER);
}

/** Drive a subdomain preview request end-to-end and return the proxied body. */
async function driveSubdomain(deps: Partial<PreviewProxyDeps>, opts: { url: string; cookie?: string }) {
  const upstream = await startHtmlUpstream();
  try {
    const req = makeReq({
      host: `${upstream.port}-${MACHINE_ID}.preview.example.com`,
      url: opts.url,
      cookie: opts.cookie,
    });
    const res = makeCapturingRes();
    await handlePreviewRequest(req, res as unknown as http.ServerResponse, {
      previewDomain: 'preview.example.com',
      clientUrl: null,
      memberOnlySetupScript: () => MARKER,
      ...deps,
    } as PreviewProxyDeps);
    await settle(res);
    return { body: res.body(), status: res._statusCode, port: upstream.port };
  } finally {
    await upstream.close();
  }
}

describe('memberOnlySetupScript', () => {
  it('injects for a caller holding a real workspace session', async () => {
    const { body } = await driveSubdomain(
      { auth: makeAuth(true) },
      { url: '/', cookie: `preview_token-${MACHINE_ID}=SESSION` },
    );
    expect(body).toContain(MARKER);
  });

  it('does NOT inject for a staff-preview-token caller', async () => {
    const upstream = await startHtmlUpstream();
    try {
      const tok = signPreviewToken(SECRET, upstream.port, Date.now() + 60_000, JOB_ID);
      const req = makeReq({
        host: `${upstream.port}-${MACHINE_ID}.preview.example.com`,
        url: '/',
        cookie: `preview_token-${MACHINE_ID}=${tok}`,
      });
      const res = makeCapturingRes();
      await handlePreviewRequest(req, res as unknown as http.ServerResponse, {
        auth: makeAuth(false),
        previewDomain: 'preview.example.com',
        clientUrl: null,
        validateStaffPreviewToken: (t: string, p: number) =>
          verifyPreviewToken(SECRET, t, p, Date.now(), JOB_ID),
        memberOnlySetupScript: () => MARKER,
      } as PreviewProxyDeps);
      await settle(res);
      expectProxiedButUnbadged(res.body());
      expect(res._statusCode).not.toBe(401); // it WAS authorized — just not a member
    } finally {
      await upstream.close();
    }
  });

  it('does NOT inject for an anonymous visitor on a public port', async () => {
    const { body, status } = await driveSubdomain(
      { auth: makeAuth(false), isPortPublic: () => true },
      { url: '/' },
    );
    expectProxiedButUnbadged(body);
    expect(status).not.toBe(401);
  });

  it('DOES inject for an anonymous caller when AUTH_MODE=none — documented, not a hole', async () => {
    // `authenticateRequest` marks everyone session-authenticated when auth is
    // disabled, so the badge reaches any caller. Pinned deliberately: with auth
    // off there is no notion of a member, and the same anonymous caller is
    // already receiving the whole previewed app — a branch name is not the
    // sensitive part. Production is always AUTH_MODE=cloud. If this test ever
    // flips, decide it on purpose rather than by accident.
    const noAuth = {
      mode: 'none',
      authenticate: vi.fn().mockResolvedValue({ success: false, error: 'nope' } as AuthResult),
    } as unknown as AuthService;
    const { body } = await driveSubdomain({ auth: noAuth }, { url: '/' });
    expect(body).toContain(MARKER);
  });

  it('is not called at all when the caller is not session-authenticated', async () => {
    const spy = vi.fn(() => MARKER);
    await driveSubdomain(
      { auth: makeAuth(false), isPortPublic: () => true, memberOnlySetupScript: spy },
      { url: '/' },
    );
    expect(spy).not.toHaveBeenCalled();
  });

  it('injects on the path-based handler too (local dev)', async () => {
    const upstream = await startHtmlUpstream();
    try {
      const req = makeReq({
        host: 'localhost:3001',
        url: `/preview-proxy/${upstream.port}/`,
        cookie: `preview_token-${MACHINE_ID}=SESSION`,
      });
      const res = makeCapturingRes();
      await handlePathBasedPreview(req, res as unknown as http.ServerResponse, {
        auth: makeAuth(true),
        previewDomain: null,
        clientUrl: null,
        memberOnlySetupScript: () => MARKER,
      } as PreviewProxyDeps);
      await settle(res);
      expect(res.body()).toContain(MARKER);
    } finally {
      await upstream.close();
    }
  });

  it('does NOT inject on the path-based handler for a public-port visitor', async () => {
    const upstream = await startHtmlUpstream();
    try {
      const req = makeReq({ host: 'localhost:3001', url: `/preview-proxy/${upstream.port}/` });
      const res = makeCapturingRes();
      await handlePathBasedPreview(req, res as unknown as http.ServerResponse, {
        auth: makeAuth(false),
        isPortPublic: () => true,
        previewDomain: null,
        clientUrl: null,
        memberOnlySetupScript: () => MARKER,
      } as PreviewProxyDeps);
      await settle(res);
      expectProxiedButUnbadged(res.body());
      expect(res._statusCode).not.toBe(401);
    } finally {
      await upstream.close();
    }
  });

  it('does NOT inject on the path-based handler for a staff-preview-token caller', async () => {
    // Mutation coverage: without this, flipping ONLY the path-based gate from
    // `sessionAuthenticated` to `authenticated` would pass every other test —
    // the public-port cases authorize via `isPublic`, which leaves
    // `authenticated` false, so they cannot catch that mutation.
    const upstream = await startHtmlUpstream();
    try {
      const tok = signPreviewToken(SECRET, upstream.port, Date.now() + 60_000, JOB_ID);
      const req = makeReq({
        host: 'localhost:3001',
        url: `/preview-proxy/${upstream.port}/`,
        cookie: `preview_token=${tok}`,
      });
      const res = makeCapturingRes();
      await handlePathBasedPreview(req, res as unknown as http.ServerResponse, {
        auth: makeAuth(false),
        previewDomain: null,
        clientUrl: null,
        validateStaffPreviewToken: (t: string, p: number) =>
          verifyPreviewToken(SECRET, t, p, Date.now(), JOB_ID),
        memberOnlySetupScript: () => MARKER,
      } as PreviewProxyDeps);
      await settle(res);
      expectProxiedButUnbadged(res.body());
      expect(res._statusCode).not.toBe(401);
    } finally {
      await upstream.close();
    }
  });

  it('still injects the base setupScript when no member script is supplied', async () => {
    const upstream = await startHtmlUpstream();
    try {
      const req = makeReq({
        host: `${upstream.port}-${MACHINE_ID}.preview.example.com`,
        url: '/',
        cookie: `preview_token-${MACHINE_ID}=SESSION`,
      });
      const res = makeCapturingRes();
      await handlePreviewRequest(
        req,
        res as unknown as http.ServerResponse,
        {
          auth: makeAuth(true),
          previewDomain: 'preview.example.com',
          clientUrl: null,
        } as PreviewProxyDeps,
        '<script>/*BASE*/</script>',
      );
      await settle(res);
      expect(res.body()).toContain('/*BASE*/');
    } finally {
      await upstream.close();
    }
  });
});
