/**
 * Community's default previews, through the real server: with the loopback
 * preview domain (`localhost`, what main.community.ts's config gives a server
 * on this computer), a project's port is served on its own origin,
 * `<port>-local.localhost:<server port>`, to the signed-in owner only; its
 * auth cookie is host-only; the app's hosts never serve it. A browser is
 * signed in to a preview with a single-use ticket from `POST
 * /auth/preview-ticket` (accounts/previewSignIn.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { startServer, type RunHQServer } from '../../server.js';
import { createCommunityEdition } from './index.js';
import { OWNER_TOKEN_FILE } from './accounts/ownerToken.js';
import { PREVIEW_SESSION_KEY_FILE } from './accounts/previewSignIn.js';

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

interface Raw {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** A request with the exact headers a browser would send (fetch() would set Host itself). */
function raw(port: number, route: string, headers: Record<string, string>, method = 'GET', body?: string): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: route, method, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function cookiesOf(headers: http.IncomingHttpHeaders): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of headers['set-cookie'] ?? []) {
    const pair = line.split(';')[0];
    const eq = pair.indexOf('=');
    out.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
  return out;
}

describe('Community previews on their own loopback origins by default', () => {
  let server: RunHQServer;
  let upstream: http.Server;
  let port: number;
  let upstreamPort: number;
  let dataDir: string;
  let session = '';
  const seen: http.IncomingHttpHeaders[] = [];
  const seenUrls: string[] = [];
  /** A browser on the app's origin: its cookie jar and its CSRF-carrying calls. */
  type Browser = { jar: Map<string, string>; call: (method: string, route: string, body?: unknown, extra?: Record<string, string>) => Promise<Raw> };
  let owner: Browser;
  let dev: Browser;
  const browser = (): Browser => {
    const app = { Host: `127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-origin' };
    const jar = new Map<string, string>();
    const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const absorb = (headers: http.IncomingHttpHeaders) => {
      for (const [k, v] of cookiesOf(headers)) {
        if (v === '') jar.delete(k);
        else jar.set(k, v);
      }
    };
    const call = async (method: string, route: string, body?: unknown, extra: Record<string, string> = {}) => {
      const state = await raw(port, '/auth/state', { ...app, ...(jar.size ? { Cookie: cookie() } : {}) });
      absorb(state.headers);
      const csrf = JSON.parse(state.body).csrfToken as string;
      const res = await raw(port, route, { ...app, Cookie: cookie(), 'X-RunHQ-CSRF': csrf, 'Content-Type': 'application/json', ...extra }, method, body === undefined ? undefined : JSON.stringify(body));
      absorb(res.headers);
      return res;
    };
    return { jar, call };
  };
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of ['CLOUD_API_URL', 'SERVER_TOKEN', 'PROJECT_BASE_DIR']) savedEnv[key] = process.env[key];
    delete process.env.CLOUD_API_URL;
    delete process.env.SERVER_TOKEN;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'community-preview-'));
    process.env.PROJECT_BASE_DIR = path.join(dataDir, 'projects');

    upstream = http.createServer((req, res) => {
      seen.push(req.headers);
      seenUrls.push(req.url ?? '');
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`project page ${req.url}`);
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    upstreamPort = (upstream.address() as net.AddressInfo).port;

    port = await freePort();
    server = await startServer(
      {
        serverId: 'ws_community_preview',
        port,
        host: '127.0.0.1',
        authMode: 'local',
        local: { publicHostname: null, trustProxyTls: false, tls: null, webDist: path.join(dataDir, 'web') },
        previewDomain: 'localhost',
        dataDir,
        databasePath: path.join(dataDir, 'runhq.db'),
      },
      createCommunityEdition({}),
    );

    // The owner, signed in: the session token is what a script would send as a bearer.
    owner = browser();
    const ownerToken = fs.readFileSync(path.join(dataDir, OWNER_TOKEN_FILE), 'utf8').trim();
    expect((await owner.call('POST', '/auth/token', { token: ownerToken })).status).toBe(200);
    expect((await owner.call('POST', '/auth/setup', { name: 'Owner', email: 'owner@example.test', password: 'correct horse battery' })).status).toBe(200);
    session = owner.jar.get('runhq_session') ?? '';
    expect(session).not.toBe('');

    // A member, invited by the owner, signed in from another browser.
    const invited = await owner.call('POST', '/auth/users', { email: 'dev@example.test', name: 'Dev', role: 'member' });
    expect(invited.status).toBe(201);
    dev = browser();
    const accept = await dev.call('POST', '/auth/invite/accept', { token: JSON.parse(invited.body).invite.token, name: 'Dev', password: 'dev correct horse battery' });
    expect(accept.status).toBe(200);
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    await new Promise<void>((resolve) => (upstream ? upstream.close(() => resolve()) : resolve()));
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const previewHost = () => `${upstreamPort}-local.localhost:${port}`;

  it('serves the project’s port on <port>-local.localhost to the signed-in owner', async () => {
    const res = await raw(port, '/hello', { Host: previewHost(), Authorization: `Bearer ${session}` });
    expect(res.status).toBe(200);
    expect(res.body).toBe('project page /hello');
    // RunHQ's credential never reaches the project.
    expect(seen.at(-1)?.authorization).toBeUndefined();
  });

  it('refuses it to anyone without a session', async () => {
    const res = await raw(port, '/hello', { Host: previewHost() });
    expect(res.status).not.toBe(200);
    expect(res.body).not.toContain('project page');
  });

  it('keeps the preview cookie host-only (no Domain=localhost, which browsers would refuse)', async () => {
    const res = await raw(port, `/hello?token=${session}`, { Host: previewHost() });
    const line = (res.headers['set-cookie'] ?? []).find((c) => c.startsWith('preview_token-local='));
    expect(line).toBeDefined();
    expect(line).not.toMatch(/domain=/i);
    expect(line).toMatch(/HttpOnly/);
    // The cookie alone opens the preview afterwards; the app's session cookie is not what it carries.
    const cookie = `preview_token-local=${cookiesOf(res.headers).get('preview_token-local')}`;
    const again = await raw(port, '/next', { Host: previewHost(), Cookie: cookie });
    expect(again.status).toBe(200);
    expect(again.body).toBe('project page /next');
    expect(seen.at(-1)?.cookie ?? '').not.toContain('preview_token');
  });

  it('never serves a preview on the app’s hosts, and never the server’s own port as a preview', async () => {
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `runhq.localhost:${port}`]) {
      const res = await raw(port, `/preview-proxy/${upstreamPort}/hello`, { Host: host, Authorization: `Bearer ${session}` });
      expect(res.status).toBe(403);
    }
    const own = await raw(port, '/api/tanks', { Host: `${port}-local.localhost:${port}`, Authorization: `Bearer ${session}` });
    expect(own.status).not.toBe(200);
  });

  it('tells clients the preview origin shape', async () => {
    const info = JSON.parse((await raw(port, '/info', { Host: `127.0.0.1:${port}` })).body);
    expect(info.previewDomain).toBe('localhost');
    expect(info.loopbackPreviewOrigin).toEqual({ protocol: 'http:', machineLabel: 'local', domain: 'localhost', port });
  });

  // ── Signing a browser in to a preview ─────────────────────────────────────

  /** A page load of `route` on the preview host, as a browser makes it: top-level, or in the app's preview pane. */
  const open = (route: string, how: 'page' | 'frame', cookie?: string, host = previewHost()) =>
    raw(port, route, {
      Host: host,
      'Sec-Fetch-Site': 'cross-site',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Dest': how === 'page' ? 'document' : 'iframe',
      ...(cookie ? { Cookie: cookie } : {}),
    });
  const ticketFor = async (who: Browser, previewPort = upstreamPort): Promise<string> => {
    const res = await who.call('POST', '/auth/preview-ticket', { port: previewPort });
    expect(res.status).toBe(200);
    return JSON.parse(res.body).ticket as string;
  };
  const previewCookieOf = (res: Raw) => {
    const value = cookiesOf(res.headers).get('preview_token-local');
    expect(value).toBeDefined();
    return `preview_token-local=${value}`;
  };

  it('mints a ticket only for a signed-in session, with its CSRF token, from the app itself', async () => {
    // With the session but without the CSRF token: refused (another site's form could carry the cookie, never the token).
    const noCsrf = await raw(port, '/auth/preview-ticket', {
      Host: `127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-origin', Cookie: `runhq_session=${session}`, 'Content-Type': 'application/json',
    }, 'POST', JSON.stringify({ port: upstreamPort }));
    expect(noCsrf.status).toBe(403);
    expect(JSON.parse(noCsrf.body).error).toBe('csrf');
    // Signed out: refused.
    const stranger = browser();
    expect((await stranger.call('POST', '/auth/preview-ticket', { port: upstreamPort })).status).toBe(401);
    // From a preview page (another origin): refused before any route.
    expect((await owner.call('POST', '/auth/preview-ticket', { port: upstreamPort }, { Origin: `http://${previewHost()}` })).status).toBe(403);
    // Not a preview port: refused.
    expect((await owner.call('POST', '/auth/preview-ticket', { port })).status).toBe(400);
    expect((await owner.call('POST', '/auth/preview-ticket', { port: 'x' })).status).toBe(400);
    const ok = await owner.call('POST', '/auth/preview-ticket', { port: upstreamPort });
    expect(ok.status).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(Object.keys(JSON.parse(ok.body)).sort()).toEqual(['expiresAt', 'ticket']);
  });

  it('keeps its preview key with the server’s other secrets: 0600 in the data dir', () => {
    expect(fs.statSync(path.join(dataDir, PREVIEW_SESSION_KEY_FILE)).mode & 0o777).toBe(0o600);
  });

  it('signs a browser in with a ticket, once: the preview gets its own credential, never the app’s session', async () => {
    seenUrls.length = 0;
    const ticket = await ticketFor(owner);
    const signedIn = await open(`/hello?a=1&__runhq_preview_ticket=${ticket}`, 'page');
    expect(signedIn.status).toBe(302);
    expect(signedIn.headers.location).toBe('/hello?a=1');
    const cookie = previewCookieOf(signedIn);
    expect(cookie).not.toContain(session);
    expect(cookie).toMatch(/^preview_token-local=rhqpv1\./);
    const line = (signedIn.headers['set-cookie'] ?? []).find((c) => c.startsWith('preview_token-local='))!;
    expect(line).toMatch(/HttpOnly/);
    expect(line).not.toMatch(/domain=/i);

    const page = await open('/hello?a=1', 'page', cookie);
    expect(page.status).toBe(200);
    expect(page.body).toBe('project page /hello?a=1');
    expect(page.headers['content-security-policy']).toBe(`frame-ancestors http://localhost:${port} http://127.0.0.1:${port}`);
    // Neither the ticket nor the preview cookie reaches the project.
    expect(seenUrls.join(' ')).not.toContain('__runhq_preview_ticket');
    expect(seen.at(-1)?.cookie ?? '').not.toContain('preview_token');

    // Used once: the second time it is refused, and nothing is forwarded.
    const before = seenUrls.length;
    const replay = await open(`/hello?__runhq_preview_ticket=${ticket}`, 'page');
    expect(replay.status).toBe(401);
    expect(seenUrls.length).toBe(before);
  });

  it('signs the app’s preview pane in too: a framed preview gets a partitioned, third-party cookie', async () => {
    const framed = await open(`/?__runhq_preview_ticket=${await ticketFor(owner)}`, 'frame');
    expect(framed.status).toBe(302);
    const line = (framed.headers['set-cookie'] ?? []).find((c) => c.startsWith('preview_token-local='))!;
    expect(line).toMatch(/HttpOnly/);
    expect(line).toMatch(/SameSite=None; Secure; Partitioned/);
    expect(line).not.toMatch(/domain=/i);
    const page = await open('/', 'frame', previewCookieOf(framed));
    expect(page.status).toBe(200);
  });

  it('opens only the port the ticket was made for', async () => {
    const ticket = await ticketFor(owner);
    const elsewhere = await open(`/?__runhq_preview_ticket=${ticket}`, 'page', undefined, `${upstreamPort + 1}-local.localhost:${port}`);
    expect(elsewhere.status).toBe(401);
    // Spent by the wrong host: it no longer works on the right one either.
    expect((await open(`/?__runhq_preview_ticket=${ticket}`, 'page')).status).toBe(401);
    // And the credential it buys opens its own port only.
    const cookie = previewCookieOf(await open(`/?__runhq_preview_ticket=${await ticketFor(owner)}`, 'page'));
    expect((await open('/', 'page', cookie, `${upstreamPort + 1}-local.localhost:${port}`)).status).toBe(401);
  });

  it('ends a preview credential with the session it came from, and only that one', async () => {
    const devCookie = previewCookieOf(await open(`/?__runhq_preview_ticket=${await ticketFor(dev)}`, 'page'));
    const second = browser();
    expect((await second.call('POST', '/auth/login', { email: 'owner@example.test', password: 'correct horse battery' })).status).toBe(200);
    const secondCookie = previewCookieOf(await open(`/?__runhq_preview_ticket=${await ticketFor(second)}`, 'page'));
    expect((await open('/', 'page', secondCookie)).status).toBe(200);

    // Signing that browser out ends its preview credential; another person's (and the owner's other session) stays.
    expect((await second.call('POST', '/auth/logout')).status).toBe(200);
    expect((await open('/', 'page', secondCookie)).status).toBe(401);
    expect((await open('/', 'page', devCookie)).status).toBe(200);

    // Revoking a session from the sessions list ends it too.
    const ticket = await ticketFor(dev);
    const sessions = JSON.parse((await dev.call('GET', '/auth/sessions')).body).sessions as Array<{ id: string; current: boolean }>;
    const current = sessions.find((s) => s.current)!;
    expect((await dev.call('DELETE', `/auth/sessions/${current.id}`)).status).toBe(200);
    expect((await open('/', 'page', devCookie)).status).toBe(401);
    // And an ended session's unused ticket buys nothing.
    expect((await open(`/?__runhq_preview_ticket=${ticket}`, 'page')).status).toBe(401);
  });
});
