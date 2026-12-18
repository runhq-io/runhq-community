/**
 * RunHQ's own credentials must never reach the previewed application.
 * The tenant's dev server is code we do not control (and on a public port,
 * code the visitor does not control either).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as http from 'http';
import * as net from 'net';
import type { AddressInfo } from 'net';
import { randomBytes } from 'node:crypto';
import {
  handlePreviewRequest,
  handlePreviewUpgrade,
  MAX_JWT_HEADER_SEGMENT_CHARS,
} from './preview-proxy.js';
import { signPreviewToken } from '../services/prPreview/previewToken.js';
import { signPreviewSessionToken } from '../services/preview/previewSessionToken.js';
import { SignJWT, generateKeyPair } from 'jose';
import type { PreviewProxyDeps } from './preview-proxy.js';
import type { AuthService, AuthResult } from '../auth/index.js';

const PREVIEW_DOMAIN = 'preview.example.com';
const MACHINE_ID = 'testmachine';
const SESSION = 'valid-session-token';

const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

/** A real-shaped RunHQ workspace session JWT (shape is all the proxy judges). */
const RUNHQ_JWT = [
  b64url({ alg: 'EdDSA', kid: 'k1' }),
  b64url({ userId: 'u1', serverId: 'ws_abc', scope: 'server:connect' }),
  'signature',
].join('.');

/**
 * A GENUINE staff preview token, minted by `signPreviewToken` rather than
 * hand-written. The shape predicate is pinned to what the minter actually
 * emits — a real port, a 13-digit epoch-ms expiry, a non-empty jobId and a
 * 43-character base64url HMAC-SHA256 digest — so a sketch of the shape
 * ("3000.123.job_abc.deadbeef") is no longer recognised, and only a token that
 * could really have been minted is. Detection must not regress in the name of
 * removing false positives, so every staff-token assertion below uses this.
 */
const STAFF_TOKEN = signPreviewToken('staff-secret', 3000, Date.now() + 60_000, 'job_abc');

function makeDeps(over: Partial<PreviewProxyDeps> = {}): PreviewProxyDeps {
  const ok = { success: true, userId: 'u1', userName: 'T', isOwner: true } as AuthResult;
  const bad = { success: false, error: 'no' } as AuthResult;
  return {
    auth: {
      mode: 'token',
      authenticate: vi.fn(async (t?: string) => (t === SESSION ? ok : bad)),
    } as unknown as AuthService,
    previewDomain: PREVIEW_DOMAIN,
    isPortPublic: vi.fn().mockResolvedValue(false),
    ...over,
  };
}

let origin: http.Server, originPort: number;
let proxy: http.Server, proxyPort: number;
let wsOrigin: net.Server, wsOriginPort: number;
let seen: { cookie?: string; auth?: string; referer?: string; url?: string } = {};
let wsRaw = '';

beforeAll(async () => {
  origin = http.createServer((req, res) => {
    seen = {
      cookie: req.headers.cookie,
      auth: req.headers.authorization,
      referer: req.headers.referer,
      url: req.url,
    };
    res.writeHead(200); res.end('ok');
  });
  await new Promise<void>((r) => origin.listen(0, '127.0.0.1', r));
  originPort = (origin.address() as AddressInfo).port;

  wsOrigin = net.createServer((s) => {
    s.once('data', (b) => { wsRaw = b.toString('utf8'); s.end(); });
  });
  await new Promise<void>((r) => wsOrigin.listen(0, '127.0.0.1', r));
  wsOriginPort = (wsOrigin.address() as AddressInfo).port;

  proxy = http.createServer((req, res) => {
    void (async () => {
      if (await handlePreviewRequest(req, res, makeDeps())) return;
      res.writeHead(404); res.end();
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

function get(
  headers: Record<string, string>,
  path = '/asset.js',
): Promise<{ status: number; location?: string }> {
  return new Promise((resolve, reject) => {
    const r = http.request({
      hostname: '127.0.0.1', port: proxyPort, path,
      headers: { host: `${originPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`, ...headers },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode || 0, location: res.headers.location }));
    });
    r.on('error', reject); r.end();
  });
}

describe('credentials are not forwarded upstream', () => {
  it('strips the preview_token cookie but keeps the app\'s own cookies', async () => {
    await get({ cookie: `preview_token-${MACHINE_ID}=${SESSION}; app_pref=dark` });
    expect(seen.cookie).toBe('app_pref=dark');
    expect(seen.cookie).not.toContain(SESSION);
  });

  it('drops the Cookie header entirely when nothing survives', async () => {
    await get({ cookie: `preview_token-${MACHINE_ID}=${SESSION}` });
    expect(seen.cookie).toBeUndefined();
  });

  it('strips the legacy unsuffixed preview_token cookie too', async () => {
    await get({ cookie: `preview_token=${SESSION}; a=1` });
    expect(seen.cookie).toBe('a=1');
  });

  it('strips Authorization when it is what authenticated us', async () => {
    await get({ authorization: `Bearer ${SESSION}` });
    expect(seen.auth).toBeUndefined();
  });

  it("forwards Authorization when it is the application's own", async () => {
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: 'Bearer app-api-key',
    });
    expect(seen.auth).toBe('Bearer app-api-key');
  });

  it('strips the preview cookie on the WebSocket upgrade too', async () => {
    wsRaw = '';
    await new Promise<void>((resolve) => {
      const r = http.request({
        hostname: '127.0.0.1', port: proxyPort, path: '/hmr',
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          cookie: `preview_token-${MACHINE_ID}=${SESSION}; app_pref=dark`,
          connection: 'Upgrade', upgrade: 'websocket',
        },
      });
      r.on('upgrade', () => resolve());
      r.on('response', () => resolve());
      r.on('error', () => resolve());
      r.end();
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(wsRaw).not.toContain(SESSION);
    expect(wsRaw).toContain('app_pref=dark');
  });

  it('strips Authorization on the WebSocket upgrade when it is what authenticated us', async () => {
    wsRaw = '';
    await new Promise<void>((resolve) => {
      const r = http.request({
        hostname: '127.0.0.1', port: proxyPort, path: '/hmr',
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          authorization: `Bearer ${SESSION}`,
          connection: 'Upgrade', upgrade: 'websocket',
        },
      });
      r.on('upgrade', () => resolve());
      r.on('response', () => resolve());
      r.on('error', () => resolve());
      r.end();
    });
    await new Promise((r) => setTimeout(r, 60));
    // Positive assertion first: without it, an upstream socket that never
    // received anything would leave `wsRaw` empty and both `not.toContain`
    // checks below would pass vacuously.
    expect(wsRaw).toContain('GET /hmr');
    expect(wsRaw).not.toContain(SESSION);
    expect(wsRaw.toLowerCase()).not.toContain('authorization:');
  });

  // ── The consumed credential is ours under ANY parameter name ──────────────
  // The credential RunHQ just consumed is, by definition, a live RunHQ
  // credential. Handing it to tenant code under a DIFFERENT parameter name
  // violates the property exactly as much as handing it over under its own —
  // the tenant does not care which key it arrived under. Matching by value
  // alone closes that. The only false positive it can produce is an
  // application parameter byte-identical to RunHQ's credential, which means
  // the application already holds that credential, so deleting it costs
  // nothing that was not already lost.
  //
  // Reachable in practice under AUTH_MODE=token, whose static token is opaque
  // and so matches no credential SHAPE — the name-based rules cannot see it.
  it('drops an opaque consumed credential echoed under a second name (HTTP)', async () => {
    seen = {};
    const res = await get({}, `/asset.js?__preview_token=${SESSION}&token=${SESSION}&keep=1`);

    // Consuming a query credential always mints the cookie and bounces to the
    // clean URL, so the browser-visible Location is what the origin will be
    // asked for next — both pairs must already be gone from it.
    expect(res.status).toBe(302);
    expect(res.location).toBe('/asset.js?keep=1');
    expect(res.location).not.toContain(SESSION);

    // …and following it — carrying the cookie the 302 just minted, as a browser
    // would — reaches the origin with nothing left over.
    await get({ cookie: `preview_token-${MACHINE_ID}=${SESSION}` }, res.location!);
    expect(seen.url).toBe('/asset.js?keep=1');
    expect(JSON.stringify(seen)).not.toContain(SESSION);
  });

  it('drops an opaque consumed credential echoed under a second name (WebSocket)', async () => {
    wsRaw = '';
    await new Promise<void>((resolve) => {
      const r = http.request({
        hostname: '127.0.0.1', port: proxyPort,
        path: `/socket?__preview_token=${SESSION}&token=${SESSION}&keep=1`,
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          connection: 'Upgrade', upgrade: 'websocket',
        },
      });
      r.on('upgrade', () => resolve());
      r.on('response', () => resolve());
      r.on('error', () => resolve());
      r.end();
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(wsRaw).toContain('GET /socket?keep=1 HTTP/1.1');
    expect(wsRaw).not.toContain(SESSION);
  });

  it('keeps an unrelated application parameter alongside a consumed credential', async () => {
    wsRaw = '';
    await new Promise<void>((resolve) => {
      const r = http.request({
        hostname: '127.0.0.1', port: proxyPort,
        path: `/socket?token=${SESSION}&app_key=some-other-value`,
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          connection: 'Upgrade', upgrade: 'websocket',
        },
      });
      r.on('upgrade', () => resolve());
      r.on('response', () => resolve());
      r.on('error', () => resolve());
      r.end();
    });
    await new Promise((r) => setTimeout(r, 60));
    // Same NAME as the consumed pair, different VALUE ⇒ the app's, untouched.
    expect(wsRaw).toContain('GET /socket?app_key=some-other-value HTTP/1.1');
    expect(wsRaw).not.toContain(SESSION);
  });

  // ── An OPAQUE credential consumed on the upgrade ──────────────────────────
  // `isPreviewPortAuthorized` reported whether Authorization was consumed but
  // never WHICH query parameter was, so `proxyWebSocketUpgrade` stripped with
  // no consumed-param information and fell back to shape matching alone. Under
  // `AUTH_MODE=token` the workspace's static token is opaque — it matches no
  // shape — so the credential that authorized the socket rode into tenant code.
  it('strips an opaque ?token= that authorized the WebSocket upgrade', async () => {
    wsRaw = '';
    await new Promise<void>((resolve) => {
      const r = http.request({
        hostname: '127.0.0.1', port: proxyPort, path: `/socket?token=${SESSION}&keep=1`,
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          connection: 'Upgrade', upgrade: 'websocket',
        },
      });
      r.on('upgrade', () => resolve());
      r.on('response', () => resolve());
      r.on('error', () => resolve());
      r.end();
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(wsRaw).toContain('GET /socket?keep=1 HTTP/1.1');
    expect(wsRaw).not.toContain(SESSION);
  });

  it("forwards the application's own opaque ?token= on an upgrade the cookie authorized", async () => {
    wsRaw = '';
    await new Promise<void>((resolve) => {
      const r = http.request({
        hostname: '127.0.0.1', port: proxyPort, path: '/socket?token=vite-hmr-opaque',
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
          connection: 'Upgrade', upgrade: 'websocket',
        },
      });
      r.on('upgrade', () => resolve());
      r.on('response', () => resolve());
      r.on('error', () => resolve());
      r.end();
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(wsRaw).toContain('GET /socket?token=vite-hmr-opaque HTTP/1.1');
  });

  // ── Authorization that authenticated NOTHING here ─────────────────────────
  // Bearer auth is only attempted while still unauthenticated. A request that
  // authenticates by cookie never inspects its `Authorization` header, so
  // `authenticatedVia` stays 'cookie' and a full workspace session JWT rode
  // into tenant code alongside it. Ownership has to be judged by SHAPE, not
  // only by "did we consume it".
  it('strips a RunHQ-shaped Bearer even when the cookie is what authenticated us', async () => {
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: `Bearer ${RUNHQ_JWT}`,
    });
    expect(seen.auth).toBeUndefined();
  });

  it('strips a staff-preview-token Bearer the same way', async () => {
    seen = {};
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: `Bearer ${STAFF_TOKEN}`,
    });
    expect(seen.url).toBe('/asset.js');
    expect(seen.auth).toBeUndefined();
  });

  it('strips a RunHQ-shaped Bearer on the WebSocket upgrade too', async () => {
    wsRaw = '';
    await new Promise<void>((resolve) => {
      const r = http.request({
        hostname: '127.0.0.1', port: proxyPort, path: '/hmr',
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
          authorization: `Bearer ${RUNHQ_JWT}`,
          connection: 'Upgrade', upgrade: 'websocket',
        },
      });
      r.on('upgrade', () => resolve());
      r.on('response', () => resolve());
      r.on('error', () => resolve());
      r.end();
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(wsRaw).toContain('GET /hmr');
    expect(wsRaw).not.toContain(RUNHQ_JWT);
    expect(wsRaw.toLowerCase()).not.toContain('authorization:');
  });

  // ── An OPAQUE Bearer that authenticated NOTHING here ──────────────────────
  // Same class of bug as the query side: under `AUTH_MODE=token` the workspace
  // credential is an opaque static secret compared by string equality, so it
  // matches no credential SHAPE at all. A request that authenticates by cookie
  // never tests its `Authorization` header, so the bearer was neither
  // "consumed" nor shape-recognised — and the workspace-wide credential was
  // handed to tenant code. Ownership must be decided independently of which
  // channel happened to authenticate first: a bearer is RunHQ's if its shape
  // says so OR if it actually authenticates.
  it('strips an opaque Bearer that authenticates, even when the cookie is what authenticated us', async () => {
    seen = {};
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: `Bearer ${SESSION}`,
    });
    expect(seen.url).toBe('/asset.js');
    expect(seen.auth).toBeUndefined();
    expect(JSON.stringify(seen)).not.toContain(SESSION);
  });

  it('strips an opaque Bearer that authenticates on the WebSocket upgrade too', async () => {
    wsRaw = '';
    await new Promise<void>((resolve) => {
      const r = http.request({
        hostname: '127.0.0.1', port: proxyPort, path: '/hmr',
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
          authorization: `Bearer ${SESSION}`,
          connection: 'Upgrade', upgrade: 'websocket',
        },
      });
      r.on('upgrade', () => resolve());
      r.on('response', () => resolve());
      r.on('error', () => resolve());
      r.end();
    });
    await new Promise((r) => setTimeout(r, 60));
    // Positive assertion first so the negatives below cannot pass vacuously.
    expect(wsRaw).toContain('GET /hmr');
    expect(wsRaw).not.toContain(SESSION);
    expect(wsRaw.toLowerCase()).not.toContain('authorization:');
  });

  // The other half of the same rule: a bearer that neither matches a shape nor
  // authenticates is the APPLICATION'S, and must still reach it untouched —
  // that was the originally reported bug and must not regress.
  it("forwards an application Bearer that does not authenticate, on a cookie-authenticated request", async () => {
    seen = {};
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: 'Bearer app-api-key',
    });
    expect(seen.auth).toBe('Bearer app-api-key');
  });

  // ── Referer ───────────────────────────────────────────────────────────────
  // The clean-URL 302 only fires when a cookie is being set. Every other time,
  // a credential that arrived in the query string stays in the address bar —
  // and `Referrer-Policy: same-origin` (which the proxy sets) means the tenant
  // app IS same-origin, so the browser attaches the whole thing, credential
  // included, as `Referer` on every subresource request.
  it('removes a RunHQ credential from the Referer, keeping the rest intact', async () => {
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      referer: `https://${originPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}/page?a=1&token=${RUNHQ_JWT}&b=2`,
    });
    expect(seen.referer).toBe(
      `https://${originPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}/page?a=1&b=2`,
    );
  });

  it('removes __preview_token from the Referer whatever it holds', async () => {
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      referer: `https://${originPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}/p?__preview_token=expired`,
    });
    expect(seen.referer).toBe(`https://${originPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}/p`);
  });

  it("leaves a Referer carrying only application params untouched", async () => {
    const ref = `https://${originPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}/p?q=a%20b&token=app-opaque`;
    await get({ cookie: `preview_token-${MACHINE_ID}=${SESSION}`, referer: ref });
    expect(seen.referer).toBe(ref);
  });

  it('forwards an unparseable Referer unchanged rather than throwing', async () => {
    await get({ cookie: `preview_token-${MACHINE_ID}=${SESSION}`, referer: 'not a url?token=x' });
    expect(seen.referer).toBe('not a url?token=x');
  });

  it('removes a RunHQ credential from the Referer on the WebSocket upgrade too', async () => {
    wsRaw = '';
    await new Promise<void>((resolve) => {
      const r = http.request({
        hostname: '127.0.0.1', port: proxyPort, path: '/hmr',
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
          referer: `https://${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}/p?token=${RUNHQ_JWT}&keep=1`,
          connection: 'Upgrade', upgrade: 'websocket',
        },
      });
      r.on('upgrade', () => resolve());
      r.on('response', () => resolve());
      r.on('error', () => resolve());
      r.end();
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(wsRaw).toContain('GET /hmr');
    expect(wsRaw).not.toContain(RUNHQ_JWT);
    expect(wsRaw).toContain(`/p?keep=1`);
  });

  it("forwards the application's own Authorization on the WebSocket upgrade when the preview cookie is what authenticated us", async () => {
    wsRaw = '';
    await new Promise<void>((resolve) => {
      const r = http.request({
        hostname: '127.0.0.1', port: proxyPort, path: '/hmr',
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
          authorization: 'Bearer app-api-key',
          connection: 'Upgrade', upgrade: 'websocket',
        },
      });
      r.on('upgrade', () => resolve());
      r.on('response', () => resolve());
      r.on('error', () => resolve());
      r.end();
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(wsRaw).not.toContain(SESSION);
    expect(wsRaw).toContain('Bearer app-api-key');
  });
});

/**
 * REPEATED `Authorization` headers.
 *
 * Node's parser DISCARDS every `Authorization` line after the first when it
 * builds `req.headers` (it is on the "keep first" list alongside `host` and
 * `referer`), but `req.rawHeaders` preserves all of them — and the WS proxy
 * forwards `rawHeaders` verbatim. So ownership decided from the normalized
 * header judges ONE value and the loop forwards SEVERAL: an app bearer first
 * and RunHQ's opaque workspace credential second sailed straight into tenant
 * code.
 *
 * This is the same blind spot as the duplicate `?token=` strip and the
 * first-value-only query auth: reasoning about one value when the wire carries
 * many. Ownership is therefore decided PER VALUE over the raw headers.
 */
describe('repeated Authorization headers on the WebSocket upgrade', () => {
  /** Open an upgrade through the proxy and return the bytes upstream saw. */
  async function upgrade(
    headers: Record<string, string | string[]>,
    path = '/hmr',
  ): Promise<string> {
    wsRaw = '';
    await new Promise<void>((resolve) => {
      const r = http.request({
        hostname: '127.0.0.1', port: proxyPort, path,
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          connection: 'Upgrade', upgrade: 'websocket',
          ...headers,
        },
      });
      r.on('upgrade', () => resolve());
      r.on('response', () => resolve());
      r.on('error', () => resolve());
      r.end();
    });
    await new Promise((r) => setTimeout(r, 60));
    return wsRaw;
  }

  it('drops the opaque RunHQ bearer in a SECOND Authorization line, keeping the app\'s', async () => {
    const raw = await upgrade({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: ['Bearer app-api-key', `Bearer ${SESSION}`],
    });
    // Positive assertion first so the negatives cannot pass vacuously.
    expect(raw).toContain('GET /hmr');
    expect(raw).not.toContain(SESSION);
    expect(raw).toContain('Bearer app-api-key');
  });

  it('behaves identically when RunHQ\'s value comes FIRST', async () => {
    const raw = await upgrade({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: [`Bearer ${SESSION}`, 'Bearer app-api-key'],
    });
    expect(raw).toContain('GET /hmr');
    expect(raw).not.toContain(SESSION);
    expect(raw).toContain('Bearer app-api-key');
  });

  it('drops a RunHQ-SHAPED bearer in a second line without any verification', async () => {
    const raw = await upgrade({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: ['Bearer app-api-key', `Bearer ${RUNHQ_JWT}`],
    });
    expect(raw).toContain('GET /hmr');
    expect(raw).not.toContain(RUNHQ_JWT);
    expect(raw).toContain('Bearer app-api-key');
  });

  // THERE IS NO ATTEMPT CAP ANY MORE. Deciding ownership costs nothing — a
  // shape scan, an exact-value comparison, and (only under AUTH_MODE=token) a
  // string equality — so there is no verification budget to starve and no
  // reason to delete anyone's header for being long. Padding buys the padder
  // nothing: RunHQ's line is still found, and every application line survives.
  it('finds RunHQ\'s line behind any amount of padding, keeping the padding', async () => {
    const padding = Array.from({ length: 40 }, (_, i) => `Bearer pad-${i}`);
    const raw = await upgrade({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: [...padding, `Bearer ${SESSION}`],
    });
    expect(raw).toContain('GET /hmr');
    expect(raw).not.toContain(SESSION);
    for (const line of padding) expect(raw).toContain(line);
  });

  // …and the ordinary single-bearer case must be completely unaffected.
  it('forwards a lone application bearer untouched', async () => {
    const raw = await upgrade({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: 'Bearer app-api-key',
    });
    expect(raw).toContain('Bearer app-api-key');
    expect(raw).not.toContain(SESSION);
  });

  // Identical lines share one verdict (it is a pure function of the line), so
  // repetition changes nothing at all.
  it('forwards many identical application lines untouched', async () => {
    const raw = await upgrade({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: Array.from({ length: 9 }, () => 'Bearer app-api-key'),
    });
    expect(raw).toContain('Bearer app-api-key');
  });
});

/**
 * The HTTP path forwards `req.headers`, not `req.rawHeaders`, so Node's
 * keep-the-first normalization means only ONE Authorization value can ever
 * reach the upstream there. Pinned so a future switch to raw headers on that
 * path cannot silently reopen the leak.
 */
describe('repeated Authorization headers on the HTTP path', () => {
  it('never forwards a RunHQ value that arrived in a second line', async () => {
    seen = {};
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: ['Bearer app-api-key', `Bearer ${SESSION}`] as unknown as string,
    });
    expect(seen.auth).toBe('Bearer app-api-key');
    expect(JSON.stringify(seen)).not.toContain(SESSION);
  });

  it('forwards nothing when RunHQ\'s value is the one Node kept', async () => {
    seen = {};
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: [`Bearer ${SESSION}`, 'Bearer app-api-key'] as unknown as string,
    });
    expect(seen.auth).toBeUndefined();
    expect(JSON.stringify(seen)).not.toContain(SESSION);
  });
});

/**
 * AUTH_MODE=none — self-hosted / local dev. `NoAuth.authenticate` returns
 * success for ANY string, so "does this bearer authenticate?" answers yes for
 * the application's own API key and would strip it from every forwarded
 * request. With auth disabled there is no RunHQ credential to protect, so
 * shape is the only honest ownership test — the same reason the query branch
 * consumes nothing under it (see preview-proxy.queryString.test.ts).
 */
describe('AUTH_MODE=none never claims the application\'s Authorization header', () => {
  let noAuthProxy: http.Server;
  let noAuthProxyPort: number;

  beforeAll(async () => {
    const deps = makeDeps({
      auth: {
        mode: 'none',
        // Exactly NoAuth: succeeds for anything, including undefined.
        authenticate: vi.fn(async () => ({
          success: true, userId: 'local', userName: 'You', isOwner: true,
        }) as AuthResult),
      } as unknown as AuthService,
    });
    noAuthProxy = http.createServer((req, res) => {
      void (async () => {
        if (await handlePreviewRequest(req, res, deps)) return;
        res.writeHead(404); res.end();
      })();
    });
    await new Promise<void>((r) => noAuthProxy.listen(0, '127.0.0.1', r));
    noAuthProxyPort = (noAuthProxy.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => { noAuthProxy.close(() => r()); });
  });

  function hit(headers: Record<string, string>): Promise<number> {
    return new Promise((resolve, reject) => {
      const r = http.request({
        hostname: '127.0.0.1', port: noAuthProxyPort, path: '/asset.js',
        headers: { host: `${originPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`, ...headers },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode || 0));
      });
      r.on('error', reject); r.end();
    });
  }

  it("forwards the application's Bearer untouched", async () => {
    seen = {};
    expect(await hit({ authorization: 'Bearer app-api-key' })).toBe(200);
    expect(seen.auth).toBe('Bearer app-api-key');
  });

  it('still withholds a RunHQ-shaped Bearer', async () => {
    seen = {};
    expect(await hit({ authorization: `Bearer ${RUNHQ_JWT}` })).toBe(200);
    expect(seen.auth).toBeUndefined();
  });
});

/**
 * COMPOUND `Authorization` — several credentials coalesced into ONE field line.
 *
 * The previous fix decided ownership per raw field LINE, which is only the
 * right unit while each line holds one credential. It does not: the Fetch
 * standard's header model returns repeated values comma-separated, and the
 * Cloudflare Worker in front of these previews forwards a cloned Fetch
 * `Request` — so `Authorization: Bearer app-api-key, Bearer <RunHQ>` arrives in
 * normal operation (Node's `joinDuplicateHeaders` produces the same shape).
 *
 * Judged as one string that whole value neither authenticates nor matches a
 * RunHQ shape, so the line — RunHQ's credential included — was forwarded to
 * tenant code.
 *
 * Two later attempts to CUT the line into credentials first each shipped a new
 * parser differential (see the header of the ownership section in
 * `preview-proxy.ts`), so the line is no longer segmented at all: we scan it
 * for our own tokens and withhold the WHOLE line if any is found. RFC 7235
 * defines `Authorization` as a single credential, so a compound value is
 * already malformed and there is no well-defined "the rest of it" to hand
 * upstream.
 */
describe('compound Authorization values (comma-separated credentials)', () => {
  /** Open an upgrade through the proxy and return the bytes upstream saw. */
  async function upgrade(
    headers: Record<string, string | string[]>,
    path = '/hmr',
  ): Promise<string> {
    wsRaw = '';
    await new Promise<void>((resolve) => {
      const r = http.request({
        hostname: '127.0.0.1', port: proxyPort, path,
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          connection: 'Upgrade', upgrade: 'websocket',
          ...headers,
        },
      });
      r.on('upgrade', () => resolve());
      r.on('response', () => resolve());
      r.on('error', () => resolve());
      r.end();
    });
    await new Promise((r) => setTimeout(r, 60));
    return wsRaw;
  }

  it('withholds the whole line when RunHQ\'s opaque credential is the SECOND component (HTTP)', async () => {
    seen = {};
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: `Bearer app-api-key, Bearer ${SESSION}`,
    });
    expect(seen.url).toBe('/asset.js');
    expect(JSON.stringify(seen)).not.toContain(SESSION);
    expect(seen.auth).toBeUndefined();
  });

  it('withholds the whole line when RunHQ\'s credential is the FIRST component (HTTP)', async () => {
    seen = {};
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: `Bearer ${SESSION}, Bearer app-api-key`,
    });
    expect(seen.url).toBe('/asset.js');
    expect(JSON.stringify(seen)).not.toContain(SESSION);
    expect(seen.auth).toBeUndefined();
  });

  it('withholds a RunHQ-SHAPED component with no verification at all (HTTP)', async () => {
    seen = {};
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: `Bearer app-api-key, Bearer ${RUNHQ_JWT}`,
    });
    expect(seen.url).toBe('/asset.js');
    expect(JSON.stringify(seen)).not.toContain(RUNHQ_JWT);
    expect(seen.auth).toBeUndefined();
  });

  it('leaves a compound of purely application credentials untouched (HTTP)', async () => {
    seen = {};
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: 'Bearer app-api-key, Bearer app-other-key',
    });
    expect(seen.auth).toBe('Bearer app-api-key, Bearer app-other-key');
  });

  it('withholds the whole line when RunHQ\'s credential is the SECOND component (WebSocket)', async () => {
    const raw = await upgrade({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: `Bearer app-api-key, Bearer ${SESSION}`,
    });
    expect(raw).toContain('GET /hmr');
    expect(raw).not.toContain(SESSION);
    expect(raw.toLowerCase()).not.toContain('authorization:');
  });

  it('withholds the whole line when RunHQ\'s credential is the FIRST component (WebSocket)', async () => {
    const raw = await upgrade({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: `Bearer ${SESSION}, Bearer app-api-key`,
    });
    expect(raw).toContain('GET /hmr');
    expect(raw).not.toContain(SESSION);
    expect(raw.toLowerCase()).not.toContain('authorization:');
  });

  it('leaves a compound of purely application credentials untouched (WebSocket)', async () => {
    const raw = await upgrade({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: 'Bearer app-api-key, Bearer app-other-key',
    });
    expect(raw).toContain('GET /hmr');
    expect(raw).toContain('Bearer app-api-key, Bearer app-other-key');
  });

  // Padding INSIDE one line is no different: the scan reads the whole line, so
  // burying RunHQ's credential among any number of application ones still
  // withholds it. The application's half of that line goes with it — see the
  // all-or-nothing rule in `authorizationLineIsRunHQ`.
  it('cannot be starved by padding ONE line with many credentials (WebSocket)', async () => {
    const padded =
      Array.from({ length: 40 }, (_, i) => `Bearer pad-${i}`).join(', ') + `, Bearer ${SESSION}`;
    const raw = await upgrade({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: padded,
    });
    expect(raw).toContain('GET /hmr');
    expect(raw).not.toContain(SESSION);
    expect(raw.toLowerCase()).not.toContain('authorization:');
  });

  it('cannot be starved by padding ONE line with many credentials (HTTP)', async () => {
    seen = {};
    const padded =
      Array.from({ length: 40 }, (_, i) => `Bearer pad-${i}`).join(', ') + `, Bearer ${SESSION}`;
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: padded,
    });
    expect(seen.url).toBe('/asset.js');
    expect(JSON.stringify(seen)).not.toContain(SESSION);
    expect(seen.auth).toBeUndefined();
  });

  // Padding spread across lines AND within them is judged line by line: only
  // the line carrying ours is withheld, and the application's lines — however
  // many credentials each packs — are forwarded.
  it('withholds only the line carrying ours when padding spans several (WebSocket)', async () => {
    const appLines = [
      'Bearer pad-0, Bearer pad-1, Bearer pad-2, Bearer pad-3',
      'Bearer pad-4, Bearer pad-5, Bearer pad-6, Bearer pad-7',
    ];
    const raw = await upgrade({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: [...appLines, `Bearer ${SESSION}`],
    });
    expect(raw).toContain('GET /hmr');
    expect(raw).not.toContain(SESSION);
    for (const line of appLines) expect(raw).toContain(line);
  });

  // A compound holding nothing of ours is ordinary application traffic and
  // must survive intact however long it is.
  it('forwards a long compound of application credentials untouched (WebSocket)', async () => {
    const value = Array.from({ length: 40 }, (_, i) => `Bearer app-${i}`).join(', ');
    const raw = await upgrade({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: value,
    });
    expect(raw.toLowerCase()).toContain(`authorization: ${value.toLowerCase()}`);
  });
});

/**
 * Comma is HTTP's list separator, but it is ALSO the separator between the
 * auth-params of a single non-Bearer credential. `Digest` is the standard
 * example: RFC 7616 defines ONE credential whose ten-plus parameters are
 * comma-separated. The splitter that read every comma as a separator saw that
 * as ten-plus credentials, blew past the ownership cap that then existed, and
 * stripped the application's own authentication.
 *
 * That is the ORIGINAL reported bug class on this branch — the proxy eating an
 * application's own credential. The splitter that replaced it (re-join
 * anything not shaped `<scheme><whitespace>`) was quote-blind and broke on
 * `opaque="a, b, c"` in the same direction.
 *
 * Nothing splits the line any more, and with no verification to bound there is
 * no cap left to blow: a Digest credential is simply a line containing none of
 * RunHQ's tokens, so it is forwarded byte-for-byte however many parameters,
 * commas and quoted commas it carries.
 */
describe('credentials whose own syntax contains commas (Digest)', () => {
  /** A realistic RFC 7616 Digest credential: one credential, twelve params. */
  const DIGEST = [
    'Digest username="alice"',
    'realm="tenant-app"',
    'nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093"',
    'uri="/asset.js"',
    'algorithm=MD5',
    'response="6629fae49393a05397450978507c4ef1"',
    'opaque="5ccc069c403ebaf9f0171e9517f40e41"',
    'qop=auth',
    'nc=00000001',
    'cnonce="0a4f113b"',
    'userhash=false',
    'charset=UTF-8',
  ].join(', ');

  /**
   * The same credential with COMMAS INSIDE A QUOTED PARAMETER. `opaque` is
   * server-chosen opaque data echoed verbatim by the client (RFC 7616 §3.4),
   * so it may hold anything — commas included. A splitter that is not
   * quote-aware reads this as many credentials; the last splitter was exactly
   * that, and blew the ownership cap on it. Both the splitter and the cap are
   * gone, and this must now be forwarded byte-for-byte.
   */
  const DIGEST_QUOTED_COMMAS = [
    'Digest username="alice"',
    'realm="tenant-app"',
    'nonce="dcd98b7102dd2f0e8b11d0f600bfb0c093"',
    'uri="/asset.js"',
    'algorithm=MD5-sess',
    'response="6629fae49393a05397450978507c4ef1"',
    'opaque="start, one value, two value, three value, four value"',
    'qop=auth-int',
    'nc=00000002',
    'cnonce="0a4f113b"',
    'userhash=false',
    'charset=UTF-8',
    'domain="/one, /two, /three"',
  ].join(', ');

  async function upgrade(
    headers: Record<string, string | string[]>,
    path = '/hmr',
  ): Promise<string> {
    wsRaw = '';
    await new Promise<void>((resolve) => {
      const r = http.request({
        hostname: '127.0.0.1', port: proxyPort, path,
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          connection: 'Upgrade', upgrade: 'websocket',
          ...headers,
        },
      });
      r.on('upgrade', () => resolve());
      r.on('response', () => resolve());
      r.on('error', () => resolve());
      r.end();
    });
    await new Promise((r) => setTimeout(r, 60));
    return wsRaw;
  }

  it('forwards a full Digest credential untouched (HTTP)', async () => {
    seen = {};
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: DIGEST,
    });
    expect(seen.auth).toBe(DIGEST);
  });

  it('forwards a full Digest credential untouched (WebSocket)', async () => {
    const raw = await upgrade({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: DIGEST,
    });
    expect(raw).toContain('GET /hmr');
    expect(raw.toLowerCase()).toContain(`authorization: ${DIGEST.toLowerCase()}`);
  });

  it('forwards application bearers beside a Digest untouched', async () => {
    // Under the split-every-comma reading this line was nineteen credentials
    // and vanished whole.
    const value =
      Array.from({ length: 7 }, (_, i) => `Bearer app-${i}`).join(', ') + `, ${DIGEST}`;
    seen = {};
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: value,
    });
    expect(seen.auth).toBe(value);
  });

  it('separates a mixed Bearer + Digest line and keeps it when neither is ours', async () => {
    const value = `Bearer app-api-key, ${DIGEST}`;
    seen = {};
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: value,
    });
    expect(seen.auth).toBe(value);
  });

  it('still withholds the line when a RunHQ bearer sits beside a Digest (HTTP)', async () => {
    seen = {};
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: `${DIGEST}, Bearer ${SESSION}`,
    });
    expect(JSON.stringify(seen)).not.toContain(SESSION);
    expect(seen.auth).toBeUndefined();
  });

  it('still withholds the line when a RunHQ bearer sits beside a Digest (WebSocket)', async () => {
    const raw = await upgrade({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: `${DIGEST}, Bearer ${SESSION}`,
    });
    expect(raw).toContain('GET /hmr');
    expect(raw).not.toContain(SESSION);
    expect(raw.toLowerCase()).not.toContain('authorization:');
  });

  // The cap is gone, so length alone can no longer delete an application's
  // authentication. Forty application bearers beside a full Digest credential
  // hold nothing of RunHQ's and are forwarded byte-for-byte.
  it('forwards a very long application header with a Digest in it untouched', async () => {
    const value =
      Array.from({ length: 40 }, (_, i) => `Bearer pad-${i}`).join(', ') + `, ${DIGEST}`;
    seen = {};
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: value,
    });
    expect(seen.auth).toBe(value);
  });

  it('forwards a Digest with quoted commas byte-for-byte (HTTP)', async () => {
    seen = {};
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: DIGEST_QUOTED_COMMAS,
    });
    expect(seen.auth).toBe(DIGEST_QUOTED_COMMAS);
  });

  it('forwards a Digest with quoted commas byte-for-byte (WebSocket)', async () => {
    const raw = await upgrade({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: DIGEST_QUOTED_COMMAS,
    });
    expect(raw).toContain('GET /hmr');
    expect(raw).toContain(DIGEST_QUOTED_COMMAS);
  });
});

/**
 * DELIMITERS AND WHITESPACE CANNOT HIDE A RUNHQ TOKEN.
 *
 * Ownership used to be decided by first CUTTING the field line into
 * credentials, and each of the three cutters shipped a parser differential:
 * a line read as one credential hid a compound one; splitting on every comma
 * destroyed `Digest`; splitting-then-re-joining absorbed
 * `Bearer <token>` (U+00A0 NON-BREAKING SPACE) into the component before it,
 * so it was never judged and rode into tenant code — while the SAME token
 * alone was correctly dropped. A pure parser differential, and a live leak.
 *
 * Nothing is cut any more. The line is SCANNED for tokens that are ours by
 * shape (or that equal the credential which authenticated this request), so
 * what sits between the scheme and the token — one space, three spaces, a tab,
 * a non-breaking space, a comma, or nothing at all — cannot change the answer.
 */
describe('RunHQ tokens are found whatever separates them', () => {
  async function upgrade(
    headers: Record<string, string | string[]>,
    path = '/hmr',
  ): Promise<string> {
    wsRaw = '';
    await new Promise<void>((resolve) => {
      const r = http.request({
        hostname: '127.0.0.1', port: proxyPort, path,
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          connection: 'Upgrade', upgrade: 'websocket',
          ...headers,
        },
      });
      r.on('upgrade', () => resolve());
      r.on('response', () => resolve());
      r.on('error', () => resolve());
      r.end();
    });
    await new Promise((r) => setTimeout(r, 60));
    return wsRaw;
  }

  /** Every separator that used to decide whether the token was even looked at. */
  const SEPARATORS: [name: string, sep: string][] = [
    ['a single space', ' '],
    ['three spaces', '   '],
    ['a tab', '\t'],
    ['a non-breaking space (U+00A0)', ' '],
    ['no whitespace at all', ''],
  ];

  for (const [name, sep] of SEPARATORS) {
    it(`withholds a shaped token separated by ${name}, after a comma (HTTP)`, async () => {
      seen = {};
      await get({
        cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
        authorization: `Bearer app-api-key, Bearer${sep}${RUNHQ_JWT}`,
      });
      expect(seen.url).toBe('/asset.js');
      expect(JSON.stringify(seen)).not.toContain(RUNHQ_JWT);
      expect(seen.auth).toBeUndefined();
    });

    it(`withholds a shaped token separated by ${name}, after a comma (WebSocket)`, async () => {
      const raw = await upgrade({
        cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
        authorization: `Bearer app-api-key, Bearer${sep}${RUNHQ_JWT}`,
      });
      expect(raw).toContain('GET /hmr');
      expect(raw).not.toContain(RUNHQ_JWT);
      expect(raw.toLowerCase()).not.toContain('authorization:');
    });

    it(`withholds the OPAQUE consuming credential separated by ${name} (HTTP)`, async () => {
      // The opaque AUTH_MODE=token secret matches no shape at all; it is caught
      // by exact value, which no delimiter can affect either.
      seen = {};
      await get({
        cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
        authorization: `Bearer app-api-key, Bearer${sep}${SESSION}`,
      });
      expect(JSON.stringify(seen)).not.toContain(SESSION);
      expect(seen.auth).toBeUndefined();
    });
  }

  it('withholds a token carrying no scheme prefix whatsoever (HTTP)', async () => {
    seen = {};
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: RUNHQ_JWT,
    });
    expect(seen.url).toBe('/asset.js');
    expect(seen.auth).toBeUndefined();
  });

  it('withholds a token carrying no scheme prefix whatsoever (WebSocket)', async () => {
    const raw = await upgrade({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: RUNHQ_JWT,
    });
    expect(raw).toContain('GET /hmr');
    expect(raw).not.toContain(RUNHQ_JWT);
  });

  it('withholds a shaped token buried inside an auth-param (HTTP)', async () => {
    // The acknowledged residual, pinned so it is a decision and not a surprise:
    // a line that CONTAINS one of our tokens is withheld wherever it sits, even
    // inside quotes. It fails in the safe direction.
    seen = {};
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: `Digest username="alice", opaque="x, ${RUNHQ_JWT}"`,
    });
    expect(JSON.stringify(seen)).not.toContain(RUNHQ_JWT);
    expect(seen.auth).toBeUndefined();
  });

  it("leaves the application's exotic whitespace alone when nothing is ours", async () => {
    seen = {};
    const value = 'Bearer app-api-key,\tBearer   app-other-key';
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: value,
    });
    expect(seen.auth).toBe(value);
  });
});

/**
 * `AUTH_MODE=token` — the workspace credential is an operator-supplied static
 * secret compared by string equality (`TokenAuth`). It matches no shape, so a
 * SECOND workspace credential — one that did not authenticate this request, so
 * the exact-value test says nothing about it — can only be recognised by
 * probing candidate words against `auth.authenticate`. That probe is a string
 * comparison, which is why it needs no budget.
 *
 * The same probe is deliberately NOT run in `AUTH_MODE=cloud` (it would be an
 * Ed25519 verification per candidate, and everything CloudAuth accepts is
 * shape-detectable anyway) nor in `AUTH_MODE=none` (NoAuth accepts anything,
 * so it would claim every application bearer).
 */
describe('AUTH_MODE=token recognises a static secret it did not consume', () => {
  const OTHER_SECRET = 'second-workspace-static-secret';
  let tokenProxy: http.Server;
  let tokenProxyPort: number;

  beforeAll(async () => {
    const deps = makeDeps({
      auth: {
        mode: 'token',
        authenticate: vi.fn(async (t?: string) =>
          (t === SESSION || t === OTHER_SECRET
            ? { success: true, userId: 'u1', userName: 'T', isOwner: true }
            : { success: false, error: 'no' }) as AuthResult,
        ),
      } as unknown as AuthService,
    });
    tokenProxy = http.createServer((req, res) => {
      void (async () => {
        if (await handlePreviewRequest(req, res, deps)) return;
        res.writeHead(404); res.end();
      })();
    });
    await new Promise<void>((r) => tokenProxy.listen(0, '127.0.0.1', r));
    tokenProxyPort = (tokenProxy.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => { tokenProxy.close(() => r()); });
  });

  function hit(headers: Record<string, string>): Promise<number> {
    return new Promise((resolve, reject) => {
      const r = http.request({
        hostname: '127.0.0.1', port: tokenProxyPort, path: '/asset.js',
        headers: { host: `${originPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`, ...headers },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode || 0));
      });
      r.on('error', reject); r.end();
    });
  }

  it('withholds a static secret that authenticated nothing on this request', async () => {
    seen = {};
    // The COOKIE authenticates; the bearer is never consumed, matches no shape,
    // and is still ours.
    expect(await hit({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: `Bearer app-api-key, Bearer ${OTHER_SECRET}`,
    })).toBe(200);
    expect(JSON.stringify(seen)).not.toContain(OTHER_SECRET);
    expect(seen.auth).toBeUndefined();
  });

  it("still forwards the application's own bearer", async () => {
    seen = {};
    expect(await hit({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: 'Bearer app-api-key, Bearer app-other-key',
    })).toBe(200);
    expect(seen.auth).toBe('Bearer app-api-key, Bearer app-other-key');
  });
});

/**
 * A DOTTED QUAD IS NOT A CREDENTIAL.
 *
 * The staff-token arm of the shape predicate used to accept any four dotted
 * segments whose first two were digits — `192.0.2.4` qualified. That was
 * survivable while the predicate judged a whole credential, but ownership is
 * now decided by scanning for token-shaped SUBSTRINGS anywhere in the header
 * line, which made `192.0.2.4` reachable from inside an application's own
 * `Authorization`: an IPv4 address in a Digest parameter, or a four-part
 * version string, would have deleted the entire header. That is the bug this
 * branch opened with, so the shape is now pinned to what `signPreviewToken`
 * actually emits (see `isStaffPreviewTokenShape`).
 *
 * Both directions are asserted here, because a tightening that removes false
 * positives by losing detection would be the worse trade. Where the two
 * genuinely conflict — the out-of-range-port case at the end of this block —
 * containment is what wins, and the test says so in its name.
 */
describe('staff-token shape: dotted quads out, genuine tokens in', () => {
  async function upgrade(
    headers: Record<string, string | string[]>,
    path = '/hmr',
  ): Promise<string> {
    wsRaw = '';
    await new Promise<void>((resolve) => {
      const r = http.request({
        hostname: '127.0.0.1', port: proxyPort, path,
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          connection: 'Upgrade', upgrade: 'websocket',
          ...headers,
        },
      });
      r.on('upgrade', () => resolve());
      r.on('response', () => resolve());
      r.on('error', () => resolve());
      r.end();
    });
    await new Promise((r) => setTimeout(r, 60));
    return wsRaw;
  }

  /** Application values that used to read as a staff preview token. */
  const DOTTED_QUADS: [name: string, value: string][] = [
    ['a bare dotted quad', 'Bearer 192.0.2.4'],
    ['an IPv4 in a Digest parameter', 'Digest username="alice", client="192.168.1.1", nc=00000001'],
    ['a four-part version string', 'Bearer app-api-key, Token build=10.4.132.16'],
  ];

  for (const [name, value] of DOTTED_QUADS) {
    it(`forwards ${name} untouched (HTTP)`, async () => {
      seen = {};
      await get({
        cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
        authorization: value,
      });
      expect(seen.auth).toBe(value);
    });

    it(`forwards ${name} untouched (WebSocket)`, async () => {
      const raw = await upgrade({
        cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
        authorization: value,
      });
      expect(raw).toContain('GET /hmr');
      expect(raw).toContain(value);
    });
  }

  /** ...while a token that really could have been minted is still ours. */
  const STAFF_PLACEMENTS: [name: string, value: string][] = [
    ['alone', `Bearer ${STAFF_TOKEN}`],
    ['with no scheme at all', STAFF_TOKEN],
    ['after an application credential', `Bearer app-api-key, Bearer ${STAFF_TOKEN}`],
    ['inside a quoted auth-param', `Digest username="alice", opaque="x, ${STAFF_TOKEN}"`],
  ];

  for (const [name, value] of STAFF_PLACEMENTS) {
    it(`withholds a genuine staff token ${name} (HTTP)`, async () => {
      seen = {};
      await get({
        cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
        authorization: value,
      });
      expect(seen.url).toBe('/asset.js');
      expect(JSON.stringify(seen)).not.toContain(STAFF_TOKEN);
      expect(seen.auth).toBeUndefined();
    });

    it(`withholds a genuine staff token ${name} (WebSocket)`, async () => {
      const raw = await upgrade({
        cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
        authorization: value,
      });
      expect(raw).toContain('GET /hmr');
      expect(raw).not.toContain(STAFF_TOKEN);
    });
  }

  // The glued form the candidate scan's digit anchor exists for: a staff token
  // opens with its port, so the anchor recovers it from `Bearer<token>`.
  it('withholds a genuine staff token glued to the scheme (HTTP)', async () => {
    seen = {};
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: `Bearer${STAFF_TOKEN}`,
    });
    expect(JSON.stringify(seen)).not.toContain(STAFF_TOKEN);
    expect(seen.auth).toBeUndefined();
  });

  // Each segment is load-bearing: break exactly one and the value stops being
  // ours. Pinned so a future loosening of any one of them is a test failure.
  it('does not claim a near-miss with a short signature', async () => {
    const [port, exp, jobId] = STAFF_TOKEN.split('.');
    const value = `Bearer ${port}.${exp}.${jobId}.deadbeef`;
    seen = {};
    await get({ cookie: `preview_token-${MACHINE_ID}=${SESSION}`, authorization: value });
    expect(seen.auth).toBe(value);
  });

  it('does not claim a near-miss with a non-timestamp expiry', async () => {
    const [port, , jobId, sig] = STAFF_TOKEN.split('.');
    const value = `Bearer ${port}.42.${jobId}.${sig}`;
    seen = {};
    await get({ cookie: `preview_token-${MACHINE_ID}=${SESSION}`, authorization: value });
    expect(seen.auth).toBe(value);
  });

  /**
   * THIS ONE GOES THE OTHER WAY, ON PURPOSE — note "claims", not "does not
   * claim". The port is the only part of the shape a regex cannot check, so an
   * out-of-range match is rejected after the fact; the scan then resumes one
   * character after that match's START, because resuming after its END let a
   * rejected outer match carry a genuine token away with it (see "a
   * structurally-matched but invalid staff token does not consume what it
   * contains" below, and `lineCarriesStaffPreviewToken`).
   *
   * The cost of that is exactly this value: `9999.<exp>.<jobId>.<43-char sig>`
   * really is a well-formed staff token, so a header built to look like ours
   * with one extra leading digit is now withheld. We take it. Over-claiming
   * loses an application header that was imitating our credential;
   * under-claiming hands a live RunHQ credential to tenant code. The other two
   * near-misses above stay negative — a short signature and a non-timestamp
   * expiry are broken at every offset, so no overlap can rescue them.
   */
  it('claims an out-of-range-port near-miss, because a valid token hides inside it', async () => {
    const [, exp, jobId, sig] = STAFF_TOKEN.split('.');
    const value = `Bearer 99999.${exp}.${jobId}.${sig}`;
    seen = {};
    await get({ cookie: `preview_token-${MACHINE_ID}=${SESSION}`, authorization: value });
    expect(seen.auth).toBeUndefined();
  });
});

/**
 * ---------------------------------------------------------------------------
 * ANCHORED SCANNING: GLUE MUST NOT HIDE A CREDENTIAL
 * ---------------------------------------------------------------------------
 *
 * The scan used to extract MAXIMAL runs of the token alphabet and test each
 * run, which made detection depend on where a run happened to start and end.
 * A single adjacent alphabet character therefore hid a live credential:
 *
 *   - `Digest opaque="eyJ<workspace JWT>"` — the stray `eyJ` and the JWT form
 *     ONE run, the run's first segment does not decode as our header, and the
 *     genuine JWT beginning at the SECOND `eyJ` was never tried;
 *   - `Digest opaque="<staff token>x"` — one trailing base64url byte makes the
 *     signature segment 44 characters, so the exact-43 test failed and no
 *     shorter candidate was ever generated.
 *
 * Both were reproduced against this proxy. Detection is now anchored — every
 * `eyJ`, every `rhqpv1.`, and every port-shaped digit run is evaluated in
 * place, with no notion of where the surrounding run begins or ends.
 */
describe('glued credentials are found by anchor, not by run boundary', () => {
  /** A genuinely signed preview session token, not a hand-written shape. */
  const PREVIEW_SESSION_TOKEN = signPreviewSessionToken('preview-secret', {
    userId: 'u1', userName: 'T', isOwner: true, expMs: Date.now() + 60_000,
  });

  /**
   * A genuinely EdDSA-signed workspace session JWT, minted exactly as
   * the RunHQ cloud API mints one — same algorithm,
   * same `kid` header, same claim triple with `scope: 'server:connect'`. Signed
   * rather than hand-assembled so the shape test cannot be pinned to a
   * spelling the real minter does not produce.
   */
  let REAL_SESSION_JWT = '';

  beforeAll(async () => {
    const { publicKey: _pub, privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
    REAL_SESSION_JWT = await new SignJWT({
      userId: 'user_abc', serverId: 'ws_abc', scope: 'server:connect',
    })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'k1' })
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
  });

  async function upgrade(headers: Record<string, string | string[]>): Promise<string> {
    wsRaw = '';
    await new Promise<void>((resolve) => {
      const r = http.request({
        hostname: '127.0.0.1', port: proxyPort, path: '/hmr',
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          connection: 'Upgrade', upgrade: 'websocket',
          ...headers,
        },
      });
      r.on('upgrade', () => resolve());
      r.on('response', () => resolve());
      r.on('error', () => resolve());
      r.end();
    });
    await new Promise((r) => setTimeout(r, 60));
    return wsRaw;
  }

  /**
   * `eyJ` is the leading glue everywhere: for the JWT it is the reviewer's
   * exact reproduction (a second, decoy header anchor), and for the other two
   * shapes it is simply an alphabet character that a maximal run would swallow.
   * `x` is the trailing glue — one base64url byte, which is all it took to push
   * a staff token's signature segment past its exact width.
   */
  const GLUE: [name: string, wrap: (t: string) => string][] = [
    ['with leading glue', (t) => `Bearer eyJ${t}`],
    ['with trailing glue', (t) => `Bearer ${t}x`],
    ['with glue on both sides', (t) => `Bearer eyJ${t}x`],
    ['inside a quoted Digest parameter', (t) => `Digest username="alice", opaque="eyJ${t}x"`],
    ['repeated twice in one line', (t) => `Bearer eyJ${t}x, Bearer eyJ${t}x`],
  ];

  const TOKENS: [name: string, get: () => string][] = [
    ['a genuine staff preview token', () => STAFF_TOKEN],
    ['a genuine preview session token', () => PREVIEW_SESSION_TOKEN],
    ['a real workspace session JWT', () => REAL_SESSION_JWT],
  ];

  for (const [tokenName, getToken] of TOKENS) {
    for (const [glueName, wrap] of GLUE) {
      it(`withholds ${tokenName} ${glueName} (HTTP)`, async () => {
        const token = getToken();
        seen = {};
        await get({
          cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
          authorization: wrap(token),
        });
        expect(seen.url).toBe('/asset.js');
        expect(JSON.stringify(seen)).not.toContain(token);
        expect(seen.auth).toBeUndefined();
      });

      it(`withholds ${tokenName} ${glueName} (WebSocket)`, async () => {
        const token = getToken();
        const raw = await upgrade({
          cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
          authorization: wrap(token),
        });
        expect(raw).toContain('GET /hmr');
        expect(raw).not.toContain(token);
      });
    }
  }
});

/**
 * SHAPE FALSE POSITIVES: a prefix is not a token, and a claim name is not ours.
 *
 * Both directions matter. Claiming too much deletes the application's own
 * `Authorization`; claiming too little hands a live RunHQ credential to tenant
 * code. These pin the two narrowings that cost nothing in detection.
 */
describe('shapes that merely resemble ours stay the application\'s', () => {
  /**
   * `signPreviewSessionToken` always emits `rhqpv1.<body>.<signature>`. A value
   * carrying the namespace prefix and nothing else is not a token we ever mint,
   * so requiring both following segments removes a false positive without
   * touching detection of a real one.
   */
  it('forwards a bearer that only borrows the rhqpv1. prefix', async () => {
    const value = 'Bearer rhqpv1.application-key';
    seen = {};
    await get({ cookie: `preview_token-${MACHINE_ID}=${SESSION}`, authorization: value });
    expect(seen.auth).toBe(value);
  });

  /**
   * `userId`, `serverId` and `scope` are generic enough for an application's
   * own EdDSA token to carry all three. The VALUE of `scope` is not generic:
   * `ServerSessionService` mints exactly one scope, `server:connect`, and it is
   * the only scope the workspace's own `CloudAuth` will accept. Requiring it
   * costs no detection and makes a collision require the literal string.
   */
  it("forwards an application EdDSA JWT whose scope is not ours", async () => {
    const appJwt = [
      b64url({ alg: 'EdDSA', kid: 'app' }),
      b64url({ userId: 'u1', serverId: 's1', scope: 'app:read' }),
      'signature',
    ].join('.');
    const value = `Bearer ${appJwt}`;
    seen = {};
    await get({ cookie: `preview_token-${MACHINE_ID}=${SESSION}`, authorization: value });
    expect(seen.auth).toBe(value);
  });
});

/**
 * A SHORT STATIC SECRET MUST NOT EAT THE APPLICATION'S HEADER.
 *
 * The exact-value arm asks `line.includes(<the credential that authenticated
 * this request>)`. Unrestricted, an `AUTH_MODE=token` workspace configured
 * with a secret as short as `token` claimed — and therefore DELETED — any
 * application header containing that substring anywhere, `Bearer
 * app-token-v2` included. Reproduced against this proxy.
 */
describe('AUTH_MODE=token with a short static secret', () => {
  const SHORT_SECRET = 'token';
  const LONG_SECRET = `workspace-static-secret-${randomBytes(12).toString('hex')}`;
  let shortProxy: http.Server;
  let shortProxyPort: number;

  beforeAll(async () => {
    const deps = makeDeps({
      auth: {
        mode: 'token',
        authenticate: vi.fn(async (t?: string) =>
          (t === SHORT_SECRET
            ? { success: true, userId: 'u1', userName: 'T', isOwner: true }
            : { success: false, error: 'no' }) as AuthResult,
        ),
      } as unknown as AuthService,
    });
    shortProxy = http.createServer((req, res) => {
      void (async () => {
        if (await handlePreviewRequest(req, res, deps)) return;
        res.writeHead(404); res.end();
      })();
    });
    await new Promise<void>((r) => shortProxy.listen(0, '127.0.0.1', r));
    shortProxyPort = (shortProxy.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => { shortProxy.close(() => r()); });
  });

  function hit(headers: Record<string, string>): Promise<number> {
    return new Promise((resolve, reject) => {
      const r = http.request({
        hostname: '127.0.0.1', port: shortProxyPort, path: '/asset.js',
        headers: { host: `${originPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`, ...headers },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode || 0));
      });
      r.on('error', reject); r.end();
    });
  }

  it("forwards an application header that merely contains the short secret", async () => {
    const value = 'Bearer app-token-v2';
    seen = {};
    expect(await hit({
      cookie: `preview_token-${MACHINE_ID}=${SHORT_SECRET}`,
      authorization: value,
    })).toBe(200);
    expect(seen.auth).toBe(value);
  });

  it('still withholds the short secret when it stands as its own credential', async () => {
    seen = {};
    expect(await hit({
      cookie: `preview_token-${MACHINE_ID}=${SHORT_SECRET}`,
      authorization: `Bearer ${SHORT_SECRET}`,
    })).toBe(200);
    expect(seen.auth).toBeUndefined();
  });

  it('still withholds a genuine LONG opaque secret glued to its scheme', async () => {
    const longProxyDeps = makeDeps({
      auth: {
        mode: 'token',
        authenticate: vi.fn(async (t?: string) =>
          (t === LONG_SECRET
            ? { success: true, userId: 'u1', userName: 'T', isOwner: true }
            : { success: false, error: 'no' }) as AuthResult,
        ),
      } as unknown as AuthService,
    });
    const srv = http.createServer((req, res) => {
      void (async () => {
        if (await handlePreviewRequest(req, res, longProxyDeps)) return;
        res.writeHead(404); res.end();
      })();
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as AddressInfo).port;
    seen = {};
    await new Promise<void>((resolve, reject) => {
      const r = http.request({
        hostname: '127.0.0.1', port, path: '/asset.js',
        headers: {
          host: `${originPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          // Glued to the scheme, so the whitespace/comma word probe cannot see
          // it. Only the alphabet-blind exact-value match can, which is exactly
          // the detection the length floor must not cost.
          cookie: `preview_token-${MACHINE_ID}=${LONG_SECRET}`,
          authorization: `Bearer${LONG_SECRET}`,
        },
      }, (res) => { res.resume(); res.on('end', () => resolve()); });
      r.on('error', reject); r.end();
    });
    await new Promise<void>((r) => { srv.close(() => r()); });
    expect(JSON.stringify(seen)).not.toContain(LONG_SECRET);
    expect(seen.auth).toBeUndefined();
  });
});

/**
 * ---------------------------------------------------------------------------
 * A WIDTH CEILING MAY BOUND COST. IT MAY NEVER CAUSE A MISS.
 * ---------------------------------------------------------------------------
 *
 * The scan used to cap EVERY token segment at 1024 characters, on the stated
 * grounds that no credential we mint comes close. That was wrong about our own
 * minter: a workspace session JWT's payload carries `userName` and `userEmail`
 * (minted by the RunHQ cloud API), both free text copied from
 * the user's profile. A display name of ordinary length in a non-Latin script
 * JSON-escapes to six bytes per character, and the payload sails past 1024 —
 * at which point the token was NOT detected and the whole `Authorization` line
 * went to tenant code. Ordinary traffic, not an adversarial construction.
 *
 * So the payload/body/jobId ceilings are gone. What remains is the JWT
 * PROTECTED HEADER ceiling, which is admissible for a reason the payload can
 * never satisfy: a protected header is `{"alg":"EdDSA","kid":"<thumbprint>"}`
 * and carries no user-supplied data at all.
 */
describe('segment width never decides detection', () => {
  /**
   * A workspace session JWT minted exactly as `ServerSessionService` mints one,
   * but for a user whose display name and address are long — which is all it
   * takes to blow a 1024-character payload ceiling.
   */
  let LONG_CLAIM_JWT = '';
  let LONG_CLAIM_PAYLOAD_CHARS = 0;
  let REAL_JWT_HEADER_CHARS = 0;

  beforeAll(async () => {
    const { privateKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
    LONG_CLAIM_JWT = await new SignJWT({
      userId: 'user_01HQZ0000000000000000000',
      serverId: 'ws_0000000000000000000',
      scope: 'server:connect',
      serverRole: 'owner',
      // A long display name in a non-Latin script (three UTF-8 bytes per
      // character) and a long address. Neither field has ANY upper bound in
      // the product: both are `text` columns in the cloud's database, copied
      // into the JWT verbatim by `generateServerSessionToken`.
      userName: '長い表示名'.repeat(45),
      userEmail: `${'ながいなまえ'.repeat(10)}@example.com`,
    })
      .setProtectedHeader({ alg: 'EdDSA', kid: 'x'.repeat(43) })
      .setIssuedAt()
      .setExpirationTime('1h')
      .setJti('00000000-0000-4000-8000-000000000000')
      .sign(privateKey);

    const [header, payload] = LONG_CLAIM_JWT.split('.');
    REAL_JWT_HEADER_CHARS = header.length;
    LONG_CLAIM_PAYLOAD_CHARS = payload.length;
  });

  async function upgrade(headers: Record<string, string | string[]>): Promise<string> {
    wsRaw = '';
    await new Promise<void>((resolve) => {
      const r = http.request({
        hostname: '127.0.0.1', port: proxyPort, path: '/hmr',
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          connection: 'Upgrade', upgrade: 'websocket',
          ...headers,
        },
      });
      r.on('upgrade', () => resolve());
      r.on('response', () => resolve());
      r.on('error', () => resolve());
      r.end();
    });
    await new Promise((r) => setTimeout(r, 60));
    return wsRaw;
  }

  // The premise of the whole block: this really is a token the product mints,
  // and it really is wider than the ceiling that used to gate detection.
  it('the minter can emit a payload wider than the ceiling that used to gate it', () => {
    expect(LONG_CLAIM_PAYLOAD_CHARS).toBeGreaterThan(1024);
  });

  const PLACEMENTS: [name: string, wrap: (t: string) => string][] = [
    ['alone', (t) => `Bearer ${t}`],
    ['glued to the scheme', (t) => `Bearer${t}`],
    ['with a decoy anchor in front and a byte behind', (t) => `Bearer eyJ${t}x`],
    ['inside a quoted Digest parameter', (t) => `Digest username="alice", opaque="eyJ${t}x"`],
  ];

  for (const [name, wrap] of PLACEMENTS) {
    it(`withholds a long-claim session JWT ${name} (HTTP)`, async () => {
      seen = {};
      await get({
        cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
        authorization: wrap(LONG_CLAIM_JWT),
      });
      expect(seen.url).toBe('/asset.js');
      expect(JSON.stringify(seen)).not.toContain(LONG_CLAIM_JWT);
      expect(seen.auth).toBeUndefined();
    });

    it(`withholds a long-claim session JWT ${name} (WebSocket)`, async () => {
      const raw = await upgrade({
        cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
        authorization: wrap(LONG_CLAIM_JWT),
      });
      expect(raw).toContain('GET /hmr');
      expect(raw).not.toContain(LONG_CLAIM_JWT);
    });
  }

  /**
   * The one ceiling that stayed. A protected header is minted entirely by us —
   * `alg` plus a 43-character RFC 7638 thumbprint — so its width is a fact, not
   * an estimate. Pinned here so that if the header ever grows a user-influenced
   * field, this fails before the scan silently starts missing tokens.
   */
  it('the minted protected header is far below the retained header ceiling', () => {
    expect(REAL_JWT_HEADER_CHARS).toBeLessThan(MAX_JWT_HEADER_SEGMENT_CHARS / 2);
  });

  /**
   * …and exceeding that ceiling still cannot hide a token, because the ceiling
   * only ever discards anchors that are NOT a token's true start. Here the
   * first `eyJ` opens a base64url run far wider than the ceiling; the genuine
   * token's own `eyJ`, deeper in the same run, is evaluated separately and its
   * header is the real 90 characters.
   */
  it('a base64url run far beyond the header ceiling still yields the token inside it', async () => {
    const overCeiling = `eyJ${'A'.repeat(MAX_JWT_HEADER_SEGMENT_CHARS * 2)}`;
    seen = {};
    await get({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: `Digest opaque="${overCeiling}${LONG_CLAIM_JWT}"`,
    });
    expect(seen.url).toBe('/asset.js');
    expect(seen.auth).toBeUndefined();
  });
});

/**
 * ---------------------------------------------------------------------------
 * CONTAINMENT WINS OVER PRECISION: A REJECTED MATCH MUST NOT EAT A REAL TOKEN
 * ---------------------------------------------------------------------------
 *
 * The staff-token arm matches structurally, then range-checks the port, which
 * a regex cannot express. When that check failed, the scan used to resume
 * AFTER the rejected match — so one leading digit in front of a genuine token
 * (`9` + `5173.<exp>.<job>.<sig>`) produced an out-of-range `95173.…`, the
 * rejection consumed the real token with it, and the entire `Authorization`
 * line was forwarded to tenant code. Deterministic, and reproducible with a
 * single character.
 *
 * The scan now resumes one character AFTER THE START of a rejected match, so
 * anything contained in it is still evaluated.
 *
 * THE TRADE, STATED PLAINLY. This is why the sibling test below is named
 * "claims" rather than "does not claim": an application value deliberately
 * shaped like `99999.<13-digit epoch>.<b64>.<43 b64 chars>` now loses its
 * header, because `9999.…` inside it is a well-formed staff token. That is the
 * direction we choose. Over-claiming costs a hand-crafted application header
 * that was built to imitate our credential; under-claiming hands a live RunHQ
 * credential to code we do not control. This is a containment scanner, so
 * containment wins.
 */
describe('a structurally-matched but invalid staff token does not consume what it contains', () => {
  async function upgrade(headers: Record<string, string | string[]>): Promise<string> {
    wsRaw = '';
    await new Promise<void>((resolve) => {
      const r = http.request({
        hostname: '127.0.0.1', port: proxyPort, path: '/hmr',
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          connection: 'Upgrade', upgrade: 'websocket',
          ...headers,
        },
      });
      r.on('upgrade', () => resolve());
      r.on('response', () => resolve());
      r.on('error', () => resolve());
      r.end();
    });
    await new Promise((r) => setTimeout(r, 60));
    return wsRaw;
  }

  /**
   * One digit in front. `9` + `3000.…` reads as port 93000, which is not a TCP
   * port; the genuine token starts one character later.
   */
  it('withholds a genuine staff token behind one out-of-range digit (HTTP)', async () => {
    const value = `Bearer 9${STAFF_TOKEN}`;
    seen = {};
    await get({ cookie: `preview_token-${MACHINE_ID}=${SESSION}`, authorization: value });
    expect(seen.url).toBe('/asset.js');
    expect(JSON.stringify(seen)).not.toContain(STAFF_TOKEN);
    expect(seen.auth).toBeUndefined();
  });

  it('withholds a genuine staff token behind one out-of-range digit (WebSocket)', async () => {
    const raw = await upgrade({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: `Bearer 9${STAFF_TOKEN}`,
    });
    expect(raw).toContain('GET /hmr');
    expect(raw).not.toContain(STAFF_TOKEN);
  });

  /**
   * The wider version: an invalid OUTER signature segment swallows the genuine
   * token whole. `99999.<exp>.x.` is followed by 39 filler bytes plus the
   * token's own `3000` port segment — exactly 43 base64url characters — so the
   * structural match ends INSIDE the real credential and, on the old resume
   * policy, the scan restarted past it.
   */
  it('withholds a genuine staff token swallowed by an invalid outer match (HTTP)', async () => {
    const [, exp] = STAFF_TOKEN.split('.');
    const value = `Bearer 99999.${exp}.x.${'f'.repeat(39)}${STAFF_TOKEN}`;
    seen = {};
    await get({ cookie: `preview_token-${MACHINE_ID}=${SESSION}`, authorization: value });
    expect(seen.url).toBe('/asset.js');
    expect(JSON.stringify(seen)).not.toContain(STAFF_TOKEN);
    expect(seen.auth).toBeUndefined();
  });

  it('withholds a genuine staff token swallowed by an invalid outer match (WebSocket)', async () => {
    const [, exp] = STAFF_TOKEN.split('.');
    const raw = await upgrade({
      cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      authorization: `Bearer 99999.${exp}.x.${'f'.repeat(39)}${STAFF_TOKEN}`,
    });
    expect(raw).toContain('GET /hmr');
    expect(raw).not.toContain(STAFF_TOKEN);
  });

  /**
   * The false positives the overlap CANNOT reach are still forwarded — nothing
   * about resuming inside a rejected match loosens the shape itself. A dotted
   * quad has no 13-digit expiry and no 43-character signature at any offset.
   */
  it('still forwards an IPv4 and a version string untouched', async () => {
    for (const value of [
      'Digest username="alice", client="192.168.1.1", nc=00000001',
      'Bearer app-api-key, Token build=10.4.132.16',
    ]) {
      seen = {};
      await get({ cookie: `preview_token-${MACHINE_ID}=${SESSION}`, authorization: value });
      expect(seen.auth).toBe(value);
    }
  });
});

// ── RunHQ previewing RunHQ: another workspace's session JWT is the member's ──
// A workspace previewing the RunHQ client talks to a NESTED workspace server
// (`http://localhost:<port>`, rewritten onto this proxy by the preview service
// worker). That client authenticates with a session JWT minted for the NESTED
// workspace's serverId — recognisably RunHQ-shaped, but not this proxy's own.
// Withholding it "by shape" delivered every upgrade tokenless and every
// request bearer-less, and the nested workspace answered `401 Token required`.
describe('a member\'s session JWT for ANOTHER workspace reaches the origin', () => {
  const OWN_SERVER_ID = 'ws_abc'; // what RUNHQ_JWT above is minted for
  const FOREIGN_JWT = [
    b64url({ alg: 'EdDSA', kid: 'k1' }),
    b64url({ userId: 'u1', serverId: 'ws_nested', scope: 'server:connect' }),
    'signature',
  ].join('.');

  let scopedProxy: http.Server, scopedPort: number;
  let deps: PreviewProxyDeps;

  function scopedDeps(over: Partial<PreviewProxyDeps> = {}): PreviewProxyDeps {
    const base = makeDeps(over);
    return {
      ...base,
      auth: Object.assign(base.auth, { knownServerId: () => OWN_SERVER_ID }),
      ...over,
    };
  }

  beforeAll(async () => {
    deps = scopedDeps();
    scopedProxy = http.createServer((req, res) => {
      void (async () => {
        if (await handlePreviewRequest(req, res, deps)) return;
        res.writeHead(404); res.end();
      })();
    });
    scopedProxy.on('upgrade', (req, socket, head) => {
      handlePreviewUpgrade(req, socket, head, deps);
    });
    await new Promise<void>((r) => scopedProxy.listen(0, '127.0.0.1', r));
    scopedPort = (scopedProxy.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => { scopedProxy.close(() => r()); });
  });

  function scopedGet(headers: Record<string, string>, path = '/asset.js'): Promise<number> {
    return new Promise((resolve, reject) => {
      const r = http.request({
        hostname: '127.0.0.1', port: scopedPort, path,
        headers: { host: `${originPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`, ...headers },
      }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode || 0)); });
      r.on('error', reject); r.end();
    });
  }

  function scopedUpgrade(headers: Record<string, string>, path: string): Promise<void> {
    wsRaw = '';
    return new Promise<void>((resolve) => {
      const r = http.request({
        hostname: '127.0.0.1', port: scopedPort, path,
        headers: {
          host: `${wsOriginPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
          connection: 'Upgrade', upgrade: 'websocket',
          ...headers,
        },
      });
      r.on('upgrade', () => resolve());
      r.on('response', () => resolve());
      r.on('error', () => resolve());
      r.end();
    }).then(() => new Promise((r) => setTimeout(r, 60)));
  }

  const member = { cookie: `preview_token-${MACHINE_ID}=${SESSION}` };

  it('forwards the foreign JWT in Authorization for a member', async () => {
    await scopedGet({ ...member, authorization: `Bearer ${FOREIGN_JWT}` });
    expect(seen.auth).toBe(`Bearer ${FOREIGN_JWT}`);
  });

  it('forwards the foreign JWT in ?token= for a member', async () => {
    await scopedGet(member, `/api/init?token=${FOREIGN_JWT}`);
    expect(seen.url).toBe(`/api/init?token=${FOREIGN_JWT}`);
  });

  it('still withholds OUR workspace JWT from a member, in both channels', async () => {
    await scopedGet({ ...member, authorization: `Bearer ${RUNHQ_JWT}` }, `/api/init?token=${RUNHQ_JWT}`);
    expect(seen.auth).toBeUndefined();
    expect(seen.url).toBe('/api/init');
  });

  it('forwards the foreign JWT on the WebSocket upgrade — query AND Authorization', async () => {
    await scopedUpgrade({ ...member, authorization: `Bearer ${FOREIGN_JWT}` }, `/ws?token=${FOREIGN_JWT}&userName=p2`);
    expect(wsRaw).toContain(`GET /ws?token=${FOREIGN_JWT}&userName=p2 HTTP/1.1`);
    expect(wsRaw).toContain(`authorization: Bearer ${FOREIGN_JWT}`);
    expect(wsRaw).not.toContain(SESSION);
  });

  it('still withholds OUR workspace JWT on the upgrade', async () => {
    await scopedUpgrade({ ...member, authorization: `Bearer ${RUNHQ_JWT}` }, `/ws?token=${RUNHQ_JWT}&userName=p2`);
    expect(wsRaw).toContain('GET /ws?userName=p2 HTTP/1.1');
    expect(wsRaw.toLowerCase()).not.toContain('authorization:');
  });

  it('an anonymous visitor on a public port gets no scope: the foreign JWT is withheld as before', async () => {
    deps = scopedDeps({ isPortPublic: vi.fn().mockResolvedValue(true) });
    try {
      await scopedGet({ authorization: `Bearer ${FOREIGN_JWT}` }, `/api/init?token=${FOREIGN_JWT}`);
      expect(seen.auth).toBeUndefined();
      expect(seen.url).toBe('/api/init');
      await scopedUpgrade({ authorization: `Bearer ${FOREIGN_JWT}` }, `/ws?token=${FOREIGN_JWT}`);
      expect(wsRaw).toContain('GET /ws HTTP/1.1');
      expect(wsRaw.toLowerCase()).not.toContain('authorization:');
    } finally {
      deps = scopedDeps();
    }
  });

  it('a workspace that does not yet know its serverId withholds by shape, even for a member', async () => {
    deps = scopedDeps();
    (deps.auth as AuthService).knownServerId = () => null;
    try {
      await scopedGet({ ...member, authorization: `Bearer ${FOREIGN_JWT}` }, `/api/init?token=${FOREIGN_JWT}`);
      expect(seen.auth).toBeUndefined();
      expect(seen.url).toBe('/api/init');
    } finally {
      deps = scopedDeps();
    }
  });
});
