/**
 * Query-string fidelity through the preview proxy — end-to-end.
 *
 * REGRESSION GUARD for a reported class of bug that is near-impossible to
 * diagnose from the application side: the proxy silently removed the caller's
 * `?token=` parameter from every forwarded request, because RunHQ's own
 * auth-param stripper treated the *generic* name `token` as its own.
 *
 * Real symptoms it produced in a Vite app on a preview URL:
 *   - `EventSource('/…/stream?token=…')` reached the origin with no token, so
 *     the stream 401'd. (EventSource cannot send headers — the URL is the only
 *     channel a token has.)
 *   - Vite's HMR WebSocket authenticates with `?token=…` whenever the request
 *     carries an `Origin` header. Refused ⇒ hot reload silently never fires.
 *
 * These tests drive the REAL handlers against a REAL origin HTTP server and
 * assert on what the origin actually received — not on the return value of the
 * stripping helper, which is what let the bug through in the first place.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as http from 'http';
import * as net from 'net';
import type { AddressInfo } from 'net';
import { randomBytes } from 'node:crypto';
import {
  handlePreviewRequest,
  handlePathBasedPreview,
  handlePreviewUpgrade,
  stripAuthParams,
  sanitizeReferer,
  stripConsumedTokensFromLocation,
} from './preview-proxy.js';
import type { PreviewProxyDeps } from './preview-proxy.js';
import { signPreviewToken } from '../services/prPreview/previewToken.js';
import { SERVER_SESSION_SCOPE, type AuthService, type AuthResult } from '../auth/index.js';

const PREVIEW_DOMAIN = 'preview.example.com';
const MACHINE_ID = 'testmachine';
const SESSION_TOKEN = 'valid-session-token';

const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

/**
 * A real-shaped RunHQ workspace session JWT — the credential `toProxyUrl`
 * appends to a preview link. Accepted by `makeAuth` alongside the opaque
 * `SESSION_TOKEN` so the duplicate-`?token=` tests can exercise the case where
 * RunHQ's own credential is what authenticated the request.
 */
const RUNHQ_SESSION_JWT = [
  b64url({ alg: 'EdDSA', kid: 'k1' }),
  b64url({ userId: 'u1', serverId: 'ws_abc', scope: 'server:connect', exp: 4102444800 }),
  'signature',
].join('.');

/** Auth that accepts our workspace session credentials and nothing else. */
function makeAuth(): AuthService {
  const ok: AuthResult = { success: true, userId: 'u1', userName: 'Tester', isOwner: true } as AuthResult;
  const fail: AuthResult = { success: false, error: 'nope' } as AuthResult;
  return {
    mode: 'token',
    authenticate: vi.fn(async (t?: string) =>
      t === SESSION_TOKEN || t === RUNHQ_SESSION_JWT ? ok : fail,
    ),
  } as unknown as AuthService;
}

function makeDeps(over: Partial<PreviewProxyDeps> = {}): PreviewProxyDeps {
  return {
    auth: makeAuth(),
    previewDomain: PREVIEW_DOMAIN,
    isPortPublic: vi.fn().mockResolvedValue(false),
    ...over,
  };
}

// --- Real origin server: records exactly what URL it was asked for ----------
let origin: http.Server;
let originPort: number;
const received: string[] = [];

// --- Real proxy server in front of it --------------------------------------
let proxy: http.Server;
let proxyPort: number;

// --- Raw TCP origin for the WebSocket-upgrade case -------------------------
let wsOrigin: net.Server;
let wsOriginPort: number;
let wsRequestLine = '';

beforeAll(async () => {
  origin = http.createServer((req, res) => {
    received.push(req.url || '');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ sawUrl: req.url }));
  });
  await new Promise<void>((r) => origin.listen(0, '127.0.0.1', r));
  originPort = (origin.address() as AddressInfo).port;

  wsOrigin = net.createServer((sock) => {
    sock.once('data', (buf) => {
      wsRequestLine = buf.toString('utf8').split('\r\n')[0] ?? '';
      sock.end();
    });
  });
  await new Promise<void>((r) => wsOrigin.listen(0, '127.0.0.1', r));
  wsOriginPort = (wsOrigin.address() as AddressInfo).port;

  proxy = http.createServer((req, res) => {
    void (async () => {
      // Path-based route first (it owns the /preview-proxy/ prefix), then the
      // subdomain route — mirrors the dispatch order in server.ts.
      if (await handlePathBasedPreview(req, res, makeDeps())) return;
      if (await handlePreviewRequest(req, res, makeDeps())) return;
      res.writeHead(404);
      res.end('no route');
    })();
  });
  proxy.on('upgrade', (req, socket, head) => {
    handlePreviewUpgrade(req, socket, head, makeDeps());
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  proxyPort = (proxy.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((r) => { proxy.close(() => r()); });
  await new Promise<void>((r) => { origin.close(() => r()); });
  await new Promise<void>((r) => { wsOrigin.close(() => r()); });
});

/** Issue a real GET through the proxy on the preview subdomain for `port`. */
function get(
  path: string,
  opts: { port?: number; host?: string; cookie?: string } = {},
): Promise<{ status: number; body: string; location?: string }> {
  const port = opts.port ?? originPort;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: proxyPort,
        path,
        method: 'GET',
        headers: {
          host: opts.host ?? `${port}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          cookie: opts.cookie ?? `preview_token-${MACHINE_ID}=${SESSION_TOKEN}`,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode || 0,
            body: Buffer.concat(chunks).toString('utf8'),
            location: res.headers.location,
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('preview proxy — query strings survive forwarding (subdomain route)', () => {
  it("forwards an application's own ?token= parameter to the origin", async () => {
    // 48 chars, exactly the shape the reporting team used for their SSE stream.
    const appToken = 'a'.repeat(48);
    received.length = 0;

    const res = await get(`/__inspector/chat/stream?token=${appToken}`);

    expect(res.status).toBe(200);
    expect(received).toEqual([`/__inspector/chat/stream?token=${appToken}`]);
  });

  it('still strips RunHQ\'s own __preview_token, keeping every other param', async () => {
    received.length = 0;

    const res = await get('/api/data?limit=10&__preview_token=secret&offset=0');

    expect(res.status).toBe(200);
    expect(received).toEqual(['/api/data?limit=10&offset=0']);
  });

  it("preserves Vite's ?t= cache-busting timestamp", async () => {
    received.length = 0;

    await get('/src/App.tsx?t=1755000000000');

    expect(received).toEqual(['/src/App.tsx?t=1755000000000']);
  });

  it('preserves a query string byte-for-byte, without re-encoding it', async () => {
    received.length = 0;

    // `URLSearchParams.toString()` would rewrite this to `q=a+b&arr%5B%5D=1`.
    // Some origins (and signed-URL schemes) are sensitive to that, so the
    // proxy must not rebuild a query string it has no reason to touch.
    await get('/search?q=a%20b&arr[]=1');

    expect(received).toEqual(['/search?q=a%20b&arr[]=1']);
  });

  it('forwards a bare `?` and empty-valued params unchanged', async () => {
    received.length = 0;

    await get('/probe?flag&other=');

    expect(received).toEqual(['/probe?flag&other=']);
  });

  // ── Duplicate `token` pairs ───────────────────────────────────────────────
  // `toProxyUrl` (packages/ui/src/api/serverApi.ts) appends RunHQ's own
  // `token=<session JWT>` with `&` when the previewed path already carries a
  // query. A preview of `/sse?token=APP` therefore arrives as
  // `?token=APP&token=<JWT>`. The strip decision must be made PER PAIR: judging
  // the name off the FIRST value forwarded BOTH (leaking the workspace session
  // JWT into tenant code), and judging it off the RunHQ value deleted BOTH
  // (re-breaking the application's own token — the bug this file guards).
  it('forwards only the application pair when RunHQ appended its JWT second', async () => {
    received.length = 0;

    const res = await get(`/sse?token=APP-OPAQUE&token=${RUNHQ_SESSION_JWT}`);

    // 302, not 200: every query value is now offered to `authenticate()`, so
    // RunHQ's own credential in second position is CONSUMED (and bounced out of
    // the address bar) rather than silently ignored while the cookie
    // authenticated. Either way the app's pair survives and the JWT is
    // withheld — but consuming it is the correct handling of a RunHQ
    // credential sitting in a URL.
    expect(res.status).toBe(302);
    expect(res.location).toBe('/sse?token=APP-OPAQUE');
    expect(received).toEqual([]);

    // Following the bounce reaches the origin with the app's token intact and
    // no trace of RunHQ's.
    await get('/sse?token=APP-OPAQUE');
    expect(received).toEqual(['/sse?token=APP-OPAQUE']);
    expect(received.join('|')).not.toContain(RUNHQ_SESSION_JWT);
  });

  it('forwards only the application pair when RunHQ\'s JWT comes first', async () => {
    received.length = 0;

    // RunHQ's credential first — and this time it is what authenticates the
    // request, so it is both shape-recognised AND the consumed credential.
    const res = await get(`/sse?token=${RUNHQ_SESSION_JWT}&token=APP-OPAQUE`, { cookie: '' });

    // Authenticating via the query mints a cookie and bounces to the clean URL.
    expect(res.status).toBe(302);
    expect(res.location).toBe('/sse?token=APP-OPAQUE');

    received.length = 0;
    await get('/sse?token=APP-OPAQUE');
    expect(received).toEqual(['/sse?token=APP-OPAQUE']);
  });

  // ── Which duplicate is the CREDENTIAL, not just which is stripped ────────
  // `authenticateRequest` read `url.searchParams.get('token')`, which returns
  // only the FIRST value — the same first-value-only flaw that was fixed for
  // stripping. Because `toProxyUrl` appends RunHQ's token AFTER whatever query
  // the previewed path already carried, RunHQ's own credential routinely sits
  // in SECOND position, where it was never even offered to `authenticate()`.
  it('authenticates on a credential sitting in the SECOND ?token= position', async () => {
    received.length = 0;

    // No cookie: the only thing that can authenticate this is the 2nd value.
    const res = await get(`/sse?token=APP-OPAQUE&token=${SESSION_TOKEN}`, { cookie: '' });

    expect(res.status).toBe(302);
    expect(res.location).toBe('/sse?token=APP-OPAQUE');
  });

  it('behaves identically with the two values reversed', async () => {
    const res = await get(`/sse?token=${SESSION_TOKEN}&token=APP-OPAQUE`, { cookie: '' });

    expect(res.status).toBe(302);
    expect(res.location).toBe('/sse?token=APP-OPAQUE');
  });

  // The leak the missed first-value flaw actually produced: the cookie
  // authenticates, so NO query credential is recorded as consumed, and an
  // OPAQUE workspace credential in second position matches no shape either —
  // so it sailed through to tenant code.
  it('never forwards an opaque workspace credential riding in second position', async () => {
    received.length = 0;

    const res = await get(`/sse?token=APP-OPAQUE&token=${SESSION_TOKEN}`);

    // Consuming it from the query mints the cookie and bounces to a clean URL.
    expect(res.status).toBe(302);
    expect(res.location).toBe('/sse?token=APP-OPAQUE');
    expect(res.location).not.toContain(SESSION_TOKEN);
    expect(received.join('|')).not.toContain(SESSION_TOKEN);
  });

  // ── Padding must not starve the real credential out of the window ────────
  // Bounding the number of signature verifications is necessary (a 16KB query
  // is ~2000 parameters), but a cap that simply FALLS THROOUGH is a smuggling
  // channel: pad the query and RunHQ's own credential is pushed past the
  // window, never authenticated, never marked consumed — and being opaque, it
  // matches no shape either, so it sails into tenant code.
  it('authenticates a credential in FIFTH position (padding does not starve it)', async () => {
    received.length = 0;

    const res = await get(
      `/sse?token=A1&token=A2&token=A3&token=A4&token=${SESSION_TOKEN}`,
    );

    expect(res.status).toBe(302);
    expect(res.location).toBe('/sse?token=A1&token=A2&token=A3&token=A4');
    expect(res.location).not.toContain(SESSION_TOKEN);
    expect(received.join('|')).not.toContain(SESSION_TOKEN);
  });

  it('strips the padded credential on the WebSocket upgrade too', async () => {
    wsRequestLine = '';
    await new Promise<void>((resolve) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: proxyPort,
        path: `/hmr?token=A1&token=A2&token=A3&token=A4&token=${SESSION_TOKEN}`,
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          connection: 'Upgrade',
          upgrade: 'websocket',
        },
      });
      req.on('upgrade', () => resolve());
      req.on('response', () => resolve());
      req.on('error', () => resolve());
      req.end();
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(wsRequestLine).toContain('GET /hmr?');
    expect(wsRequestLine).not.toContain(SESSION_TOKEN);
  });

  // Above the cap we cannot determine WHICH value is ours, so none of that
  // name's values may reach tenant code — fail closed rather than fall through.
  it('strips EVERY value of a name that exceeds the attempt cap', async () => {
    received.length = 0;
    const padding = Array.from({ length: 8 }, (_, i) => `token=A${i}`).join('&');

    const res = await get(`/sse?token=${SESSION_TOKEN}&${padding}`);

    // Still authenticates (the genuine credential is within the window)…
    expect(res.status).toBe(302);
    // …and every `token` pair is gone, ours and the unresolvable rest alike.
    expect(res.location).toBe('/sse');
    expect(res.location).not.toContain('token=');
  });

  it('leaves a name that is exactly AT the cap fully resolvable', async () => {
    received.length = 0;
    const padding = Array.from({ length: 7 }, (_, i) => `token=B${i}`).join('&');

    const res = await get(`/sse?${padding}&token=${SESSION_TOKEN}`);

    expect(res.status).toBe(302);
    // 8 distinct values ⇒ all were tried ⇒ only OURS is removed.
    expect(res.location).toBe(`/sse?${padding}`);
    expect(res.location).not.toContain(SESSION_TOKEN);
  });

  it('drops every __preview_token pair, whatever each one holds', async () => {
    received.length = 0;

    const res = await get('/api?__preview_token=x&a=1&__preview_token=y');

    expect(res.status).toBe(200);
    expect(received).toEqual(['/api?a=1']);
  });
});

describe('preview proxy — query strings survive forwarding (path-based route)', () => {
  // Path-based is the local-dev route: there is no machineId in the URL, so the
  // session cookie is the unsuffixed `preview_token` (see handlePathBasedPreview).
  const localCookie = `preview_token=${SESSION_TOKEN}`;

  it("forwards an application's own ?token= parameter to the origin", async () => {
    const appToken = 'b'.repeat(48);
    received.length = 0;

    const res = await get(`/preview-proxy/${originPort}/sse?token=${appToken}`, {
      host: `127.0.0.1:${proxyPort}`,
      cookie: localCookie,
    });

    expect(res.status).toBe(200);
    expect(received).toEqual([`/sse?token=${appToken}`]);
  });

  it("still strips RunHQ's own __preview_token", async () => {
    received.length = 0;

    await get(`/preview-proxy/${originPort}/api?__preview_token=secret&keep=1`, {
      host: `127.0.0.1:${proxyPort}`,
      cookie: localCookie,
    });

    expect(received).toEqual(['/api?keep=1']);
  });
});

describe('preview proxy — a RunHQ-issued credential never reaches the tenant app', () => {
  /**
   * Build a RunHQ-shaped workspace session token: EdDSA JWT carrying
   * serverId + scope, exactly what be/ServerSessionService mints. Not signed
   * with a real key — the point is that the proxy must refuse to forward
   * anything of this SHAPE, without needing to validate it.
   */
  function runhqSessionToken(serverId: string): string {
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    return [
      b64({ alg: 'EdDSA', kid: 'key1' }),
      b64({ userId: 'u9', serverId, scope: 'server:connect', serverRole: 'owner', exp: 9999999999 }),
      'c2lnbmF0dXJl',
    ].join('.');
  }

  // A public preview port authorizes anonymous visitors, which means a request
  // whose ?token= FAILED auth still gets proxied. If that token was a RunHQ
  // credential minted for a different workspace (or simply expired/rejected
  // here), forwarding it would hand tenant app code a live workspace
  // credential. It must be stripped on shape alone.
  it('strips a workspace session token that failed auth, on a public port', async () => {
    received.length = 0;
    const foreign = runhqSessionToken('ws_someone_else');

    const proxyPublic = http.createServer((req, res) => {
      void (async () => {
        const deps = makeDeps({ isPortPublic: vi.fn().mockResolvedValue(true) });
        if (await handlePreviewRequest(req, res, deps)) return;
        res.writeHead(404);
        res.end();
      })();
    });
    await new Promise<void>((r) => proxyPublic.listen(0, '127.0.0.1', r));
    const pubPort = (proxyPublic.address() as AddressInfo).port;

    await new Promise<void>((resolve, reject) => {
      const r = http.request(
        {
          hostname: '127.0.0.1',
          port: pubPort,
          path: `/page?token=${foreign}&keep=1`,
          headers: { host: `${originPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}` },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve());
        },
      );
      r.on('error', reject);
      r.end();
    });
    await new Promise<void>((r) => { proxyPublic.close(() => r()); });

    expect(received).toEqual(['/page?keep=1']);
    expect(received[0]).not.toContain(foreign);
  });

  it("still forwards an app's own opaque ?token= (not RunHQ-shaped)", async () => {
    received.length = 0;

    await get('/stream?token=' + 'f3a9'.repeat(12));

    expect(received).toEqual([`/stream?token=${'f3a9'.repeat(12)}`]);
  });
});

describe('preview proxy — post-auth token-strip redirect', () => {
  // Opening a preview link hands RunHQ's credential over in the query string;
  // the proxy sets a cookie and 302s to a clean URL so the secret leaves the
  // address bar. That redirect must take ONLY RunHQ's own parameters with it.
  it("removes RunHQ's token but keeps the application's own ?token=", async () => {
    const appToken = 'd'.repeat(48);

    const res = await get(
      `/dashboard?token=${appToken}&__preview_token=${SESSION_TOKEN}&view=grid`,
      { cookie: '' },
    );

    expect(res.status).toBe(302);
    expect(res.location).toBe(`/dashboard?token=${appToken}&view=grid`);
  });

  it('removes the gateway loop counter along with the credential', async () => {
    const res = await get(
      `/?__preview_token=${SESSION_TOKEN}&__pg_attempts=1`,
      { cookie: '' },
    );

    expect(res.status).toBe(302);
    expect(res.location).toBe('/');
  });

  it("strips a generic ?token= only when it was RunHQ's own credential", async () => {
    // Here `token` IS the RunHQ session token — it authenticated, so it is ours
    // to remove, and the app's unrelated params stay put.
    const res = await get(`/app?token=${SESSION_TOKEN}&keep=me`, { cookie: '' });

    expect(res.status).toBe(302);
    expect(res.location).toBe('/app?keep=me');
  });

  it('does not redirect when the URL carries no RunHQ credential', async () => {
    // Cookie-authenticated with the app's own ?token= in the URL: there is
    // nothing to strip, so the request must be proxied, not bounced.
    received.length = 0;
    const res = await get('/live?token=app-value');

    expect(res.status).toBe(200);
    expect(received).toEqual(['/live?token=app-value']);
  });
});

describe('preview proxy — WebSocket upgrades keep their query string', () => {
  // Vite authenticates its HMR socket with `?token=`; EventSource-style
  // consumers depend on the same thing. An opaque, non-RunHQ-shaped token
  // must ride the upgrade untouched — this was the original user-reported
  // bug (the proxy used to eat every `?token=` unconditionally) and must
  // not regress.
  it("forwards an application's own opaque ?token= on the upgrade request line", async () => {
    wsRequestLine = '';
    const hmrToken = 'c'.repeat(32);

    await new Promise<void>((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: proxyPort,
        path: `/?token=${hmrToken}`,
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          cookie: `preview_token-${MACHINE_ID}=${SESSION_TOKEN}`,
          connection: 'Upgrade',
          upgrade: 'websocket',
          origin: `https://${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
        },
      });
      req.on('upgrade', () => resolve());
      req.on('error', () => resolve()); // upstream closes the socket; fine
      req.on('response', () => resolve());
      req.end();
      setTimeout(reject, 3000).unref?.();
    });

    // Give the raw upstream a beat to record the request line.
    await new Promise((r) => setTimeout(r, 60));
    expect(wsRequestLine).toBe(`GET /?token=${hmrToken} HTTP/1.1`);
  });

  // The credential that authorized the socket must never reach tenant code
  // (`isPreviewPortAuthorized` explicitly accepts `?token=` /
  // `?__preview_token=` on an upgrade, mirroring the HTTP path's cookie
  // handoff). Unlike the HTTP path — which has `cleanPath` — the upgrade
  // previously forwarded `req.url` verbatim, so a RunHQ-shaped credential in
  // the WS query leaked straight through.
  it('strips a RunHQ-shaped ?token= from the upgrade request line before forwarding upstream', async () => {
    wsRequestLine = '';
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    // EdDSA JWT carrying serverId + scope — the exact shape
    // be/ServerSessionService mints for a workspace session token. Not
    // signed with a real key; the proxy strips on shape alone.
    const runhqToken = [
      b64({ alg: 'EdDSA', kid: 'key1' }),
      b64({ userId: 'u9', serverId: 'ws_x', scope: 'server:connect', serverRole: 'owner', exp: 9999999999 }),
      'c2lnbmF0dXJl',
    ].join('.');

    await new Promise<void>((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: proxyPort,
        path: `/?token=${runhqToken}`,
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          cookie: `preview_token-${MACHINE_ID}=${SESSION_TOKEN}`,
          connection: 'Upgrade',
          upgrade: 'websocket',
          origin: `https://${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
        },
      });
      req.on('upgrade', () => resolve());
      req.on('error', () => resolve());
      req.on('response', () => resolve());
      req.end();
      setTimeout(reject, 3000).unref?.();
    });

    await new Promise((r) => setTimeout(r, 60));
    expect(wsRequestLine).toBe('GET / HTTP/1.1');
    expect(wsRequestLine).not.toContain(runhqToken);
  });

  // Same shape check, this time via a `rhqpv1.`-prefixed preview session
  // token (services/preview/previewSessionToken) — the other RunHQ-minted
  // shape `isRunHQIssuedCredential` recognises unconditionally.
  it('strips a rhqpv1.-prefixed preview session token from the upgrade request line', async () => {
    wsRequestLine = '';
    const previewSessionToken = ['rhqpv1', Buffer.from('{"alg":"none"}').toString('base64url'), 'deadbeef'].join('.');

    await new Promise<void>((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: proxyPort,
        path: `/?token=${previewSessionToken}`,
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          cookie: `preview_token-${MACHINE_ID}=${SESSION_TOKEN}`,
          connection: 'Upgrade',
          upgrade: 'websocket',
          origin: `https://${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
        },
      });
      req.on('upgrade', () => resolve());
      req.on('error', () => resolve());
      req.on('response', () => resolve());
      req.end();
      setTimeout(reject, 3000).unref?.();
    });

    await new Promise((r) => setTimeout(r, 60));
    expect(wsRequestLine).toBe('GET / HTTP/1.1');
    expect(wsRequestLine).not.toContain(previewSessionToken);
  });
});

describe('stripAuthParams — RunHQ-issued tokens are stripped on shape alone', () => {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const sessionJwt = [
    b64({ alg: 'EdDSA', kid: 'k' }),
    b64({ userId: 'u', serverId: 'ws_x', scope: 'server:connect' }),
    'sig',
  ].join('.');

  it('strips a workspace session JWT even when it authorized nothing', () => {
    expect(stripAuthParams(`/p?token=${sessionJwt}&a=1`)).toBe('/p?a=1');
  });

  // MINTED, not hand-written: the shape is pinned to what `signPreviewToken`
  // actually emits (a real port, a 13-digit epoch-ms expiry, a non-empty jobId
  // and a 43-char base64url HMAC digest), because the loose "first two segments
  // are digits" reading also claimed `192.0.2.4` — see below.
  it('strips a genuine staff preview token (port.exp.jobId.sig)', () => {
    const staff = signPreviewToken('staff-secret', 3000, Date.now() + 60_000, 'job_abc');
    expect(stripAuthParams(`/p?token=${staff}&a=1`)).toBe('/p?a=1');
  });

  // A dotted quad is an IP address or a version string, not a credential.
  // Claiming it would strip the application's own `?token=` — the bug class
  // this branch exists to fix.
  it('forwards a dotted quad — it is not a staff token', () => {
    expect(stripAuthParams('/p?token=192.0.2.4')).toBe('/p?token=192.0.2.4');
    expect(stripAuthParams('/p?token=192.168.1.1')).toBe('/p?token=192.168.1.1');
    expect(stripAuthParams('/p?token=10.4.132.16')).toBe('/p?token=10.4.132.16');
  });

  it('forwards an opaque application token', () => {
    const appToken = randomBytes(6).toString('hex');
    expect(stripAuthParams(`/p?token=${appToken}`)).toBe(`/p?token=${appToken}`);
  });

  it('forwards a non-EdDSA JWT — that is the application\'s own', () => {
    const rs256 = [b64({ alg: 'RS256' }), b64({ sub: 'user' }), 'sig'].join('.');
    expect(stripAuthParams(`/p?token=${rs256}`)).toBe(`/p?token=${rs256}`);
  });

  it('forwards an EdDSA JWT that lacks RunHQ claims', () => {
    const other = [b64({ alg: 'EdDSA' }), b64({ sub: 'user' }), 'sig'].join('.');
    expect(stripAuthParams(`/p?token=${other}`)).toBe(`/p?token=${other}`);
  });

  it('does not choke on values that merely contain dots', () => {
    expect(stripAuthParams('/p?token=a.b.c')).toBe('/p?token=a.b.c');
    expect(stripAuthParams('/p?token=192.0.2.4.5')).toBe('/p?token=192.0.2.4.5');
    expect(stripAuthParams('/p?token=')).toBe('/p?token=');
  });

  it('strips a URL-encoded RunHQ token', () => {
    expect(stripAuthParams(`/p?token=${encodeURIComponent(sessionJwt)}&a=1`)).toBe('/p?a=1');
  });

  it('judges each `token` pair on its own value, not on the first one', () => {
    expect(stripAuthParams(`/p?token=app&token=${sessionJwt}`)).toBe('/p?token=app');
    expect(stripAuthParams(`/p?token=${sessionJwt}&token=app`)).toBe('/p?token=app');
  });

  it('drops the exact credential RunHQ consumed, even when it is opaque', () => {
    expect(
      stripAuthParams('/p?token=app&token=opaque-static', {
        name: 'token',
        value: 'opaque-static',
      }),
    ).toBe('/p?token=app');
  });

  it('drops the consumed credential under ANY parameter name', () => {
    // Opaque credential (AUTH_MODE=token's static token) echoed under a second
    // name: shape rules cannot see it, so value equality is the only thing that
    // can. The tenant does not care which key it arrived under.
    expect(
      stripAuthParams('/p?__preview_token=STATIC&token=STATIC&keep=1', {
        name: '__preview_token',
        value: 'STATIC',
      }),
    ).toBe('/p?keep=1');
  });

  it('keeps a same-named parameter whose value is NOT the consumed credential', () => {
    expect(
      stripAuthParams('/p?token=STATIC&token=app-opaque', { name: 'token', value: 'STATIC' }),
    ).toBe('/p?token=app-opaque');
  });

  it('drops an EdDSA JWT only when it carries all three RunHQ claims', () => {
    const twoClaims = [b64({ alg: 'EdDSA' }), b64({ serverId: 's', scope: 'x' }), 'sig'].join('.');
    expect(stripAuthParams(`/p?token=${twoClaims}`)).toBe(`/p?token=${twoClaims}`);
  });

  // The claim NAMES are not distinctive on their own — `serverId` is ordinary
  // in any multi-tenant app — so an EdDSA token carrying the triple under some
  // OTHER scope reads as the application's. `ServerSessionService` mints
  // `server:connect` and nothing else, it is the only EdDSA JWT the product
  // issues, and `CloudAuth` rejects every other scope, so this costs no
  // detection: a differently-scoped RunHQ EdDSA token does not exist.
  it("leaves an EdDSA JWT alone when its scope is not the workspace session scope", () => {
    const oddScope = [
      b64({ alg: 'EdDSA' }),
      b64({ userId: 'u', serverId: 's', scope: 'something:else' }),
      'sig',
    ].join('.');
    expect(stripAuthParams(`/p?token=${oddScope}&a=1`)).toBe(`/p?token=${oddScope}&a=1`);
  });

  it('drops an EdDSA JWT carrying the workspace session scope', () => {
    const ours = [
      b64({ alg: 'EdDSA' }),
      b64({ userId: 'u', serverId: 's', scope: SERVER_SESSION_SCOPE }),
      'sig',
    ].join('.');
    expect(stripAuthParams(`/p?token=${ours}&a=1`)).toBe('/p?a=1');
  });
});

describe('stripAuthParams', () => {
  it('removes only RunHQ\'s own __preview_token, never a generic `token`', () => {
    expect(stripAuthParams('/p?__preview_token=x')).toBe('/p');
    expect(stripAuthParams('/p?token=x')).toBe('/p?token=x');
    expect(stripAuthParams('/p?a=1&__preview_token=x&b=2')).toBe('/p?a=1&b=2');
  });

  it('leaves a query string untouched when there is nothing to strip', () => {
    expect(stripAuthParams('/p?q=a%20b&arr[]=1&flag')).toBe('/p?q=a%20b&arr[]=1&flag');
    expect(stripAuthParams('/p')).toBe('/p');
  });
});

/**
 * AUTH_MODE=none — self-hosted / local dev. `NoAuth.authenticate` returns
 * success for ANY string (it ignores its argument entirely), so the query
 * branch treated an application's opaque `?token=` as RunHQ's own consumed
 * credential: stripped it from the forwarded URL, minted a cookie out of it,
 * and bounced the browser to a clean URL. `/sse?token=vite-hmr-opaque` became
 * `/` — the originally reported bug, still live off the cloud path.
 */
describe('preview proxy — AUTH_MODE=none never claims the application\'s token', () => {
  let noAuthProxy: http.Server;
  let noAuthPort: number;

  beforeAll(async () => {
    const noAuth = {
      mode: 'none',
      // Exactly NoAuth: succeeds for anything, including undefined.
      authenticate: vi.fn(async () => ({
        success: true, userId: 'local', userName: 'You', isOwner: true,
      }) as AuthResult),
    } as unknown as AuthService;
    const deps = makeDeps({ auth: noAuth });
    noAuthProxy = http.createServer((req, res) => {
      void (async () => {
        if (await handlePreviewRequest(req, res, deps)) return;
        res.writeHead(404); res.end();
      })();
    });
    await new Promise<void>((r) => noAuthProxy.listen(0, '127.0.0.1', r));
    noAuthPort = (noAuthProxy.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => { noAuthProxy.close(() => r()); });
  });

  function hit(path: string): Promise<{ status: number; setCookie?: string[]; location?: string }> {
    return new Promise((resolve, reject) => {
      const r = http.request({
        hostname: '127.0.0.1', port: noAuthPort, path, method: 'GET',
        headers: { host: `${originPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}` },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve({
          status: res.statusCode || 0,
          setCookie: res.headers['set-cookie'],
          location: res.headers.location,
        }));
      });
      r.on('error', reject); r.end();
    });
  }

  it("forwards the application's ?token= instead of consuming it", async () => {
    received.length = 0;
    const res = await hit('/sse?token=vite-hmr-opaque');
    expect(res.status).toBe(200);
    expect(received).toEqual(['/sse?token=vite-hmr-opaque']);
  });

  it('mints no cookie out of an application value and does not bounce', async () => {
    const res = await hit('/sse?token=vite-hmr-opaque');
    expect(res.setCookie).toBeUndefined();
    expect(res.location).toBeUndefined();
  });

  it('still drops RunHQ\'s own __preview_token', async () => {
    received.length = 0;
    await hit('/page?__preview_token=whatever&a=1');
    expect(received).toEqual(['/page?a=1']);
  });

  it('serves an unauthenticated caller, exactly as before', async () => {
    const res = await hit('/');
    expect(res.status).toBe(200);
  });
});

// ── Identity, not just shape: a session JWT for ANOTHER workspace ─────────────
// The shape test recognises every session JWT the product mints, for every
// workspace. When the previewed application is RunHQ itself — a workspace
// previewing the RunHQ client, talking to a NESTED workspace server through
// this proxy — the client's only legitimate credential is a JWT minted for the
// nested workspace's serverId. Under an `OwnedJwtScope` that credential is the
// caller's own and must reach the origin; ours is still withheld, and with no
// scope at all (anonymous paths, boot window) shape alone decides as before.
describe('stripAuthParams — under a scope, a JWT minted for another workspace is the caller\'s own', () => {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const jwtFor = (serverId: unknown) =>
    [b64({ alg: 'EdDSA', kid: 'k' }), b64({ userId: 'u', serverId, scope: 'server:connect' }), 'sig'].join('.');
  const own = jwtFor('ws_self');
  const foreign = jwtFor('ws_nested');
  const scope = { ownServerId: 'ws_self' };

  it('forwards the foreign-workspace JWT', () => {
    expect(stripAuthParams(`/p?token=${foreign}&a=1`, null, scope)).toBe(`/p?token=${foreign}&a=1`);
  });

  it('still strips our own workspace JWT', () => {
    expect(stripAuthParams(`/p?token=${own}&a=1`, null, scope)).toBe('/p?a=1');
  });

  it('with no scope, shape alone decides — the foreign JWT is stripped as before', () => {
    expect(stripAuthParams(`/p?token=${foreign}&a=1`)).toBe('/p?a=1');
    expect(stripAuthParams(`/p?token=${foreign}&a=1`, null, null)).toBe('/p?a=1');
  });

  it('the credential RunHQ consumed is stripped by value even when it names another workspace', () => {
    expect(stripAuthParams(`/p?token=${foreign}&a=1`, { name: 'token', value: foreign }, scope)).toBe('/p?a=1');
  });

  it('a serverId that is not a string names no workspace — withheld, not forwarded on a technicality', () => {
    const odd = jwtFor(123);
    expect(stripAuthParams(`/p?token=${odd}`, null, scope)).toBe('/p');
  });

  it('a JWT that only RESEMBLES ours (foreign serverId) URL-encoded is forwarded byte-for-byte', () => {
    const enc = encodeURIComponent(foreign);
    expect(stripAuthParams(`/p?token=${enc}&a=1`, null, scope)).toBe(`/p?token=${enc}&a=1`);
  });

  it('sanitizeReferer and stripConsumedTokensFromLocation judge under the same scope', () => {
    const ref = `https://3000-m.preview.example.com/page?token=${foreign}&x=1`;
    expect(sanitizeReferer(ref, null, scope)).toBe(ref);
    expect(sanitizeReferer(`https://3000-m.preview.example.com/page?token=${own}&x=1`, null, scope))
      .toBe('https://3000-m.preview.example.com/page?x=1');
    expect(stripConsumedTokensFromLocation(`/page?token=${foreign}&x=1`, null, scope)).toBe(`/page?token=${foreign}&x=1`);
    expect(stripConsumedTokensFromLocation(`/page?token=${own}&x=1`, null, scope)).toBe('/page?x=1');
  });
});
