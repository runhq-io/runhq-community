/**
 * Preview sign-in tickets at the preview proxy (`answerPreviewTicket`), through
 * a real listener and a real upstream: a ticket is answered by the proxy and
 * never forwarded; it buys a host-only HttpOnly cookie holding a port-bound
 * preview session token (never the app's session), with the attributes of the
 * context it was opened in; and without a redeemer (the cloud) nothing changes
 * but that the parameter, RunHQ's own, is withheld from the project.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { authenticateRequest, handlePreviewRequest, stripAuthParams, type PreviewProxyDeps } from './preview-proxy.js';
import type { AuthResult, AuthService } from '../auth/index.js';
import {
  signPreviewSessionToken,
  verifyPreviewSessionToken,
  type PreviewSessionClaims,
} from '../services/preview/previewSessionToken.js';

const KEY = 'preview-ticket-test-key';
const TICKET = 'a-valid-ticket-for-the-upstream-port-0123456';

interface Seen {
  url: string;
  headers: http.IncomingHttpHeaders;
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

function request(port: number, path: string, headers: Record<string, string>, method = 'GET'): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

const noSession: AuthService = {
  mode: 'local',
  networkRefusal: () => null,
  authenticate: vi.fn(async () => ({ success: false, error: 'no', reason: 'invalid' }) as AuthResult),
} as unknown as AuthService;

describe('preview sign-in tickets at the preview proxy', () => {
  const seen: Seen[] = [];
  let upstream: http.Server;
  let upstreamPort: number;
  let proxy: http.Server;
  let proxyPort: number;
  let deps: PreviewProxyDeps;
  const redeemed: Array<{ ticket: string; port: number; host: string }> = [];
  let spent = new Set<string>();

  const claims = (port: number): PreviewSessionClaims => ({
    userId: 'u1', userName: 'Ada', isOwner: true, expMs: Date.now() + 3_600_000, sessionId: 'sess_1', issuedAtMs: 1, port,
  });

  beforeAll(async () => {
    upstream = http.createServer((req, res) => {
      seen.push({ url: req.url ?? '', headers: req.headers });
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Security-Policy': "frame-ancestors *", 'X-Frame-Options': 'DENY' });
      res.end(`project ${req.url}`);
    });
    upstreamPort = await listen(upstream);
    proxy = http.createServer((req, res) => {
      void handlePreviewRequest(req, res, deps).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });
    proxyPort = await listen(proxy);
  });
  afterAll(async () => {
    await new Promise<void>((r) => upstream.close(() => r()));
    await new Promise<void>((r) => proxy.close(() => r()));
  });

  const host = (port = upstreamPort) => `${port}-local.localhost:${proxyPort}`;

  const loopbackDeps = (): PreviewProxyDeps => ({
    auth: noSession,
    serverId: 'ws_test',
    previewDomain: 'localhost',
    verifyPreviewSessionToken: (t) => verifyPreviewSessionToken(KEY, t, Date.now()),
    mintPreviewSessionToken: (c) => signPreviewSessionToken(KEY, c),
    redeemPreviewTicket: (ticket, target) => {
      redeemed.push({ ticket, ...target });
      if (spent.has(ticket)) return null;
      spent.add(ticket);
      return ticket === TICKET && target.port === upstreamPort && target.host === host() ? claims(upstreamPort) : null;
    },
    frameAncestors: () => `http://localhost:${proxyPort} http://127.0.0.1:${proxyPort}`,
  });

  afterEach(() => {
    seen.length = 0;
    redeemed.length = 0;
    spent = new Set();
  });

  const cookieLine = (headers: http.IncomingHttpHeaders) =>
    (headers['set-cookie'] ?? []).find((c) => c.startsWith('preview_token-local='));

  it('trades a ticket opened as a page for a first-party, host-only, HttpOnly cookie, and never forwards it', async () => {
    deps = loopbackDeps();
    const res = await request(proxyPort, `/app?x=1&__runhq_preview_ticket=${TICKET}&y=2`, {
      Host: host(), 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'cross-site',
    });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/app?x=1&y=2');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(redeemed).toEqual([{ ticket: TICKET, port: upstreamPort, host: host() }]);
    const line = cookieLine(res.headers)!;
    expect(line).toMatch(/; HttpOnly/);
    expect(line).toMatch(/; Path=\//);
    expect(line).not.toMatch(/Domain=/i);
    expect(line).not.toMatch(/Secure|SameSite|Partitioned/);
    // A preview session token bound to this port and session: never the app's session.
    const value = line.split(';')[0].slice('preview_token-local='.length);
    expect(verifyPreviewSessionToken(KEY, value, Date.now())).toMatchObject({ userId: 'u1', sessionId: 'sess_1', port: upstreamPort });
    expect(seen).toHaveLength(0);

    // The cookie alone opens the preview; neither it nor the ticket reaches the project.
    const next = await request(proxyPort, '/app?x=1&y=2', { Host: host(), Cookie: `preview_token-local=${value}; app=1` });
    expect(next.status).toBe(200);
    expect(next.body).toBe('project /app?x=1&y=2');
    expect(seen.at(-1)?.headers.cookie).toBe('app=1');
  });

  it('in a frame (the app’s preview pane), sets the cookie a third-party frame keeps: SameSite=None; Secure; Partitioned', async () => {
    deps = loopbackDeps();
    const res = await request(proxyPort, `/?__runhq_preview_ticket=${TICKET}`, {
      Host: host(), 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'cross-site',
    });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe('/');
    const line = cookieLine(res.headers)!;
    expect(line).toMatch(/; HttpOnly/);
    expect(line).toMatch(/SameSite=None; Secure; Partitioned/);
    expect(line).not.toMatch(/Domain=/i);
  });

  it('answers a spent, wrong or extra ticket with a refusal, spends them all, and forwards nothing', async () => {
    deps = loopbackDeps();
    const nav = { Host: host(), 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate' };
    expect((await request(proxyPort, `/?__runhq_preview_ticket=${TICKET}`, nav)).status).toBe(302);
    const again = await request(proxyPort, `/?__runhq_preview_ticket=${TICKET}`, nav);
    expect(again.status).toBe(401);
    expect(cookieLine(again.headers)).toBeUndefined();
    expect(again.body).toContain('expired or was already used');

    spent = new Set();
    // Two tickets: both spent, neither signs in.
    const two = await request(proxyPort, `/?__runhq_preview_ticket=other&__runhq_preview_ticket=${TICKET}`, nav);
    expect(two.status).toBe(401);
    expect(redeemed.slice(-2).map((r) => r.ticket)).toEqual(['other', TICKET]);
    expect(spent.has(TICKET)).toBe(true);

    // On another port's host: refused, and spent.
    spent = new Set();
    expect((await request(proxyPort, `/?__runhq_preview_ticket=${TICKET}`, { ...nav, Host: host(upstreamPort + 1) })).status).toBe(401);
    expect(spent.has(TICKET)).toBe(true);

    // Anything but a page load: refused, and spent.
    spent = new Set();
    expect((await request(proxyPort, `/?__runhq_preview_ticket=${TICKET}`, nav, 'POST')).status).toBe(401);
    expect(spent.has(TICKET)).toBe(true);

    // An encoded name is the same parameter.
    spent = new Set();
    expect((await request(proxyPort, `/?%5F%5Frunhq_preview_ticket=${TICKET}`, nav)).status).toBe(302);
    expect(seen).toHaveLength(0);
  });

  it('does not open another port with a port-bound credential', async () => {
    deps = loopbackDeps();
    const bound = signPreviewSessionToken(KEY, claims(upstreamPort + 1));
    const res = await request(proxyPort, '/', { Host: host(), Cookie: `preview_token-local=${bound}` });
    expect(res.status).toBe(401);
    expect(seen).toHaveLength(0);
    const own = signPreviewSessionToken(KEY, claims(upstreamPort));
    expect((await request(proxyPort, '/', { Host: host(), Cookie: `preview_token-local=${own}` })).status).toBe(200);
  });

  it('lets only the app frame a preview: every answer carries frame-ancestors, the project’s own framing headers never do', async () => {
    deps = loopbackDeps();
    const own = signPreviewSessionToken(KEY, claims(upstreamPort));
    const ok = await request(proxyPort, '/', { Host: host(), Cookie: `preview_token-local=${own}` });
    expect(ok.headers['content-security-policy']).toBe(`frame-ancestors http://localhost:${proxyPort} http://127.0.0.1:${proxyPort}`);
    expect(ok.headers['x-frame-options']).toBeUndefined();
    const refused = await request(proxyPort, '/', { Host: host() });
    expect(refused.status).toBe(401);
    expect(refused.headers['content-security-policy']).toBe(`frame-ancestors http://localhost:${proxyPort} http://127.0.0.1:${proxyPort}`);
  });

  it('the cloud (no redeemer, no frame-ancestors): no ticket is answered, no CSP is added, and the parameter never reaches the project', async () => {
    const cloudAuth = {
      mode: 'cloud',
      networkRefusal: () => null,
      authenticate: vi.fn(async (t?: string) =>
        (t === 'session-jwt' ? { success: true, userId: 'u1', userName: 'Ada' } : { success: false, error: 'no' }) as AuthResult),
    } as unknown as AuthService;
    deps = { auth: cloudAuth, serverId: 'ws_cloud', previewDomain: 'localhost' };
    const res = await request(proxyPort, `/page?__runhq_preview_ticket=${TICKET}&a=1`, { Host: host(), Authorization: 'Bearer session-jwt' });
    expect(res.status).toBe(200);
    expect(res.headers['content-security-policy']).toBeUndefined();
    expect(seen.at(-1)?.url).toBe('/page?a=1');
    expect(stripAuthParams(`/p?__runhq_preview_ticket=x&q=1`)).toBe('/p?q=1');
  });
});

describe('a preview credential minted from a local session names that session', () => {
  it('carries the session id from the query-token path, so it ends with the session', async () => {
    const auth = {
      mode: 'local',
      networkRefusal: () => null,
      authenticate: vi.fn(async () => ({
        success: true, userId: 'u1', userName: 'Ada', isOwner: true, credential: { userId: 'u1', issuedAtMs: 5, sessionId: 'sess_9' },
      }) as AuthResult),
    } as unknown as AuthService;
    const req = { headers: { host: '3000-local.localhost:3001' }, url: '/?token=local-session-token', method: 'GET', rawHeaders: [] } as unknown as http.IncomingMessage;
    const res = await authenticateRequest(req, {}, auth, true, null, 'local', {
      mintPreviewToken: (c) => signPreviewSessionToken(KEY, c),
      verifyPreviewToken: (t) => verifyPreviewSessionToken(KEY, t, Date.now()),
      cookieScope: 'local',
    });
    const value = res.setCookieHeader![0].split(';')[0].slice('preview_token-local='.length);
    expect(verifyPreviewSessionToken(KEY, value, Date.now())).toMatchObject({ userId: 'u1', sessionId: 'sess_9', issuedAtMs: 5 });
  });
});
