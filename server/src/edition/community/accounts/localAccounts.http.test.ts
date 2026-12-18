/**
 * Community sign-in end to end, through the real server: the owner token, the
 * owner's setup, cookie sessions and their CSRF tokens on `/auth`, `/api` and
 * the WebSocket, invitations, roles, session revocation reaching open sockets,
 * and what a browser on another origin (or a rebinding DNS name) is refused.
 *
 * Every request goes over a real socket to `startServer` composed with the
 * Community edition exactly as main.community.ts composes it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { WebSocket } from 'ws';
import { startServer, type RunHQServer } from '../../../server.js';
import { createCommunityEdition } from '../index.js';
import { OWNER_TOKEN_FILE } from './ownerToken.js';

async function freePort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

interface Answer<T = any> {
  status: number;
  json: T;
  headers: Headers;
}

/** One browser: its cookie jar, its CSRF token, its origin. */
class Browser {
  readonly cookies = new Map<string, string>();
  csrf = '';

  constructor(readonly base: string, readonly origin: string = base) {}

  cookieHeader(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  private keep(headers: Headers): void {
    for (const line of headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (attrs.some((a) => /^\s*max-age=0\s*$/i.test(a)) || value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  async request<T = any>(method: string, route: string, body?: unknown, extra: Record<string, string> = {}): Promise<Answer<T>> {
    const headers: Record<string, string> = {
      Origin: this.origin,
      'Sec-Fetch-Site': this.origin === this.base ? 'same-origin' : 'cross-site',
      ...(this.cookies.size ? { Cookie: this.cookieHeader() } : {}),
      ...(method !== 'GET' && this.csrf ? { 'X-RunHQ-CSRF': this.csrf } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...extra,
    };
    const res = await fetch(`${this.base}${route}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    this.keep(res.headers);
    const text = await res.text();
    let json: unknown = text;
    try {
      json = JSON.parse(text);
    } catch {
      // not JSON (the web app)
    }
    return { status: res.status, json: json as T, headers: res.headers };
  }

  /** `GET /auth/state`, keeping its CSRF token. */
  async state() {
    const answer = await this.request<{ setupRequired: boolean; user: { id: string; role: string; email: string } | null; csrfToken: string }>('GET', '/auth/state');
    this.csrf = answer.json.csrfToken;
    return answer.json;
  }

  /** A socket to `/ws` as this browser opens it; resolves with its first auth answer (or its refusal). */
  socket(): Promise<{ ws: WebSocket | null; auth: any; status?: number; closed: Promise<number> }> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`${this.base.replace(/^http/, 'ws')}/ws`, {
        headers: { Origin: this.origin, ...(this.cookies.size ? { Cookie: this.cookieHeader() } : {}) },
      });
      const closed = new Promise<number>((done) => ws.on('close', (code) => done(code)));
      ws.on('unexpected-response', (_req, res) => resolve({ ws: null, auth: null, status: res.statusCode, closed }));
      ws.on('message', (data) => {
        const message = JSON.parse(String(data));
        if (message.type === 'auth:result') resolve({ ws, auth: message, closed });
      });
      ws.on('error', () => undefined);
    });
  }
}

describe('Community local accounts over HTTP and WebSocket', () => {
  let server: RunHQServer;
  let base: string;
  let port: number;
  let dataDir: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of ['CLOUD_API_URL', 'SERVER_TOKEN', 'PROJECT_BASE_DIR']) savedEnv[key] = process.env[key];
    delete process.env.CLOUD_API_URL;
    delete process.env.SERVER_TOKEN;
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'community-accounts-'));
    process.env.PROJECT_BASE_DIR = path.join(dataDir, 'projects');
    const webDist = path.join(dataDir, 'web');
    fs.mkdirSync(path.join(webDist, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(webDist, 'index.html'), '<!doctype html><html><head><script>window.boot=1</script><script type="module" src="/assets/app.js"></script></head><body></body></html>');
    fs.writeFileSync(path.join(webDist, 'assets', 'app.js'), 'export {};');

    port = await freePort();
    server = await startServer(
      {
        serverId: 'ws_community_accounts',
        port,
        host: '127.0.0.1',
        authMode: 'local',
        local: { publicHostname: null, trustProxyTls: false, tls: null, webDist },
        dataDir,
        databasePath: path.join(dataDir, 'runhq.db'),
      },
      createCommunityEdition({}),
    );
    base = `http://127.0.0.1:${port}`;
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const ownerToken = () => fs.readFileSync(path.join(dataDir, OWNER_TOKEN_FILE), 'utf8').trim();
  const owner = () => new Browser(base);
  let ownerBrowser: Browser;

  it('starts with setup required, a 0600 owner token, and nothing open without a session', async () => {
    const mode = fs.statSync(path.join(dataDir, OWNER_TOKEN_FILE)).mode & 0o777;
    expect(mode).toBe(0o600);
    const anon = new Browser(base);
    const state = await anon.state();
    expect(state).toMatchObject({ setupRequired: true, user: null });
    expect(state.csrfToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await anon.request('GET', '/api/tanks')).status).toBe(401);
    // A socket without a session is never authenticated.
    const sock = await Promise.race([anon.socket(), new Promise<null>((r) => setTimeout(() => r(null), 500))]);
    expect(sock?.auth?.success ?? false).toBe(false);
    sock?.ws?.close();
  });

  it('sets the visit and session cookies HttpOnly and SameSite=Strict', async () => {
    const res = await fetch(`${base}/auth/state`, { headers: { 'Sec-Fetch-Site': 'same-origin' } });
    const cookie = res.headers.getSetCookie().find((c) => c.startsWith('runhq_visit='));
    expect(cookie).toBeDefined();
    expect(cookie).toMatch(/; HttpOnly/);
    expect(cookie).toMatch(/; SameSite=Strict/);
    expect(cookie).toMatch(/; Path=\//);
  });

  it('refuses the owner token without the CSRF token, and a wrong token', async () => {
    const b = owner();
    await b.state();
    const csrf = b.csrf;
    b.csrf = '';
    expect((await b.request('POST', '/auth/token', { token: ownerToken() })).status).toBe(403);
    b.csrf = csrf;
    const wrong = await b.request('POST', '/auth/token', { token: 'not-the-token' });
    expect(wrong.status).toBe(401);
    expect(wrong.json.error).toBe('invalid_owner_token');
  });

  it('creates the owner only through the owner token, then spends it', async () => {
    const stranger = new Browser(base);
    await stranger.state();
    const refused = await stranger.request('POST', '/auth/setup', { name: 'Mallory', email: 'm@example.test', password: 'correct horse battery' });
    expect(refused.status).toBe(403);
    expect(refused.json.error).toBe('setup_required');

    ownerBrowser = owner();
    await ownerBrowser.state();
    expect((await ownerBrowser.request('POST', '/auth/token', { token: ownerToken() })).status).toBe(200);
    await ownerBrowser.state(); // the setup session's CSRF token
    const weak = await ownerBrowser.request('POST', '/auth/setup', { name: 'Owner', email: 'owner@example.test', password: 'short' });
    expect(weak.json.error).toBe('weak_password');
    const setup = await ownerBrowser.request('POST', '/auth/setup', { name: 'Owner', email: 'Owner@Example.test', password: 'correct horse battery' });
    expect(setup.status).toBe(200);
    const state = await ownerBrowser.state();
    expect(state).toMatchObject({ setupRequired: false, user: { email: 'owner@example.test', role: 'owner', name: 'Owner' } });

    expect(fs.existsSync(path.join(dataDir, OWNER_TOKEN_FILE))).toBe(false);
    const again = new Browser(base);
    await again.state();
    expect((await again.request('POST', '/auth/token', { token: 'anything' })).json.error).toBe('owner_exists');
  });

  it('serves /api to the session cookie, and refuses cookie writes without the CSRF token', async () => {
    expect((await ownerBrowser.request('GET', '/api/tanks')).status).toBe(200);
    const csrf = ownerBrowser.csrf;
    ownerBrowser.csrf = '';
    const forged = await ownerBrowser.request('POST', '/api/tanks', { name: 'Forged' });
    expect(forged.status).toBe(403);
    expect(forged.json.code).toBe('csrf');
    ownerBrowser.csrf = 'A'.repeat(43);
    expect((await ownerBrowser.request('POST', '/api/tanks', { name: 'Forged' })).status).toBe(403);
    ownerBrowser.csrf = csrf;
    expect((await ownerBrowser.request('POST', '/api/tanks', { name: 'Real' })).status).toBe(201);
  });

  it('authenticates the app socket by its session cookie', async () => {
    const sock = await ownerBrowser.socket();
    expect(sock.auth).toMatchObject({ success: true, isOwner: true });
    sock.ws!.close();
  });

  it('refuses pages on other origins: HTTP, preflights, and sockets', async () => {
    const evil = new Browser(base, 'http://127.0.0.1:5173');
    for (const [k, v] of ownerBrowser.cookies) evil.cookies.set(k, v); // the browser would attach them: same site
    evil.csrf = ownerBrowser.csrf;
    expect((await evil.request('GET', '/api/tanks')).status).toBe(403);
    expect((await evil.request('POST', '/api/tanks', { name: 'x' })).status).toBe(403);
    expect((await evil.request('OPTIONS', '/api/tanks')).status).toBe(403);
    const sock = await evil.socket();
    expect(sock.ws).toBeNull();
    expect(sock.status).toBe(403);
    const nullOrigin = new Browser(base, 'null');
    expect((await nullOrigin.request('GET', '/auth/state')).status).toBe(403);
  });

  it('refuses a DNS-rebinding Host, and no-cors loads of the API from other sites', async () => {
    // fetch() sets Host and Sec-Fetch-Mode itself; a browser's own values are sent raw.
    const status = (route: string, headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        http
          .get({ host: '127.0.0.1', port, path: route, headers }, (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          })
          .on('error', reject);
      });
    const cookie = ownerBrowser.cookieHeader();
    expect(await status('/api/tanks', { Host: `attacker.example:${port}`, Cookie: cookie })).toBe(403);
    expect(await status('/api/tanks', { Host: `127.0.0.1.attacker.example:${port}`, Cookie: cookie })).toBe(403);
    expect(await status('/api/tanks', { Host: `localhost:${port}`, Cookie: cookie })).toBe(200);
    const fromAnotherSite = { 'Sec-Fetch-Site': 'cross-site', Cookie: cookie };
    expect(await status('/api/tanks', { ...fromAnotherSite, 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'image' })).toBe(403);
    expect(await status('/api/tanks', { ...fromAnotherSite, 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' })).toBe(403);
    // A link from elsewhere still opens the app.
    expect(await status('/invite/accept?token=x', { ...fromAnotherSite, 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' })).toBe(200);
    expect(await status('/invite/accept?token=x', { ...fromAnotherSite, 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'iframe' })).toBe(403);
  });

  it('refuses the path-based preview proxy on the app origin', async () => {
    const res = await ownerBrowser.request('GET', '/preview-proxy/3000/');
    expect(res.status).toBe(403);
  });

  it('serves the web app with its CSP, the inline script allowed by hash', async () => {
    const res = await fetch(`${base}/settings`, { headers: { 'Sec-Fetch-Site': 'none', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('window.boot=1');
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toMatch(/script-src 'self' 'wasm-unsafe-eval' 'sha256-[A-Za-z0-9+/=]+'/);
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    const asset = await fetch(`${base}/assets/app.js`);
    expect(asset.headers.get('content-type')).toContain('text/javascript');
    expect(asset.headers.get('cache-control')).toContain('immutable');
    expect((await fetch(`${base}/assets/missing.js`)).status).toBe(404);
    expect((await fetch(`${base}/..%2f..%2fetc%2fpasswd`)).status).not.toBe(200);
    // The server's own routes stay the server's.
    expect((await fetch(`${base}/api/nope`, { headers: { Cookie: ownerBrowser.cookieHeader() } })).status).toBe(404);
  });

  it('answers a wrong password and an unknown email the same way', async () => {
    const b = new Browser(base);
    await b.state();
    const wrongPassword = await b.request('POST', '/auth/login', { email: 'owner@example.test', password: 'wrong password!' });
    const unknown = await b.request('POST', '/auth/login', { email: 'nobody@example.test', password: 'wrong password!' });
    expect(wrongPassword.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(unknown.json).toEqual(wrongPassword.json);
  });

  let member: Browser;
  let memberId: string;

  it('invites a member, who accepts with their own password and gets a member session', async () => {
    const invited = await ownerBrowser.request('POST', '/auth/users', { email: 'dev@example.test', name: 'Dev', role: 'member' });
    expect(invited.status).toBe(201);
    const token = invited.json.invite.token as string;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const listed = await ownerBrowser.request('GET', '/auth/users');
    expect(listed.json.users.find((u: any) => u.email === 'dev@example.test')).toMatchObject({ pending: true, role: 'member' });

    member = new Browser(base);
    await member.state();
    // Not a member until accepted.
    expect((await member.request('POST', '/auth/login', { email: 'dev@example.test', password: 'anything long enough' })).status).toBe(401);
    expect((await member.request('POST', '/auth/invite/accept', { token, name: 'Dev', password: 'member password 1' })).status).toBe(200);
    const state = await member.state();
    expect(state.user).toMatchObject({ email: 'dev@example.test', role: 'member' });
    memberId = state.user!.id;
    // The link is spent.
    const reuse = new Browser(base);
    await reuse.state();
    expect((await reuse.request('POST', '/auth/invite/accept', { token, name: 'X', password: 'another password 1' })).json.error).toBe('invalid_invite');
  });

  it('keeps account management to the owner and admins', async () => {
    expect((await member.request('GET', '/auth/users')).status).toBe(403);
    expect((await member.request('POST', '/auth/users', { email: 'x@example.test', role: 'admin' })).status).toBe(403);
    expect((await ownerBrowser.request('PATCH', `/auth/users/${memberId}`, { role: 'admin' })).status).toBe(200);
    expect((await member.state()).user!.role).toBe('admin');
    expect((await member.request('GET', '/auth/users')).status).toBe(200);
    const ownerId = (await ownerBrowser.state()).user!.id;
    expect((await member.request('DELETE', `/auth/users/${ownerId}`)).status).toBe(403);
    expect((await member.request('PATCH', `/auth/users/${ownerId}`, { role: 'member' })).status).toBe(403);
    expect((await ownerBrowser.request('PATCH', `/auth/users/${memberId}`, { role: 'member' })).status).toBe(200);
    expect((await member.state()).user!.role).toBe('member');
  });

  it('closes an open socket the moment its session is revoked', async () => {
    const sock = await member.socket();
    expect(sock.auth.success).toBe(true);
    const sessions = await member.request('GET', '/auth/sessions');
    const current = sessions.json.sessions.find((s: any) => s.current);
    expect(current).toBeDefined();
    expect((await member.request('DELETE', `/auth/sessions/${current.id}`)).status).toBe(200);
    expect(await sock.closed).toBe(1008);
    expect((await member.request('GET', '/api/tanks')).status).toBe(401);
  });

  it('ends every other session when the password changes', async () => {
    const second = new Browser(base);
    await second.state();
    expect((await second.request('POST', '/auth/login', { email: 'owner@example.test', password: 'correct horse battery' })).status).toBe(200);
    await second.state();
    expect((await second.request('GET', '/api/tanks')).status).toBe(200);
    expect((await ownerBrowser.request('POST', '/auth/password', { currentPassword: 'correct horse battery', newPassword: 'a whole new password' })).status).toBe(200);
    expect((await second.request('GET', '/api/tanks')).status).toBe(401);
    expect((await ownerBrowser.request('GET', '/api/tanks')).status).toBe(200);
  });

  it('signs out: the cookie is cleared and the session is dead even if replayed', async () => {
    const replay = ownerBrowser.cookieHeader();
    expect((await ownerBrowser.request('POST', '/auth/logout')).status).toBe(200);
    expect(ownerBrowser.cookies.has('runhq_session')).toBe(false);
    expect((await fetch(`${base}/api/tanks`, { headers: { Cookie: replay } })).status).toBe(401);
  });

  it('throttles password guessing per account', async () => {
    const b = new Browser(base);
    await b.state();
    let last: Answer | null = null;
    for (let i = 0; i < 11; i++) last = await b.request('POST', '/auth/login', { email: 'dev@example.test', password: `guess number ${i}` });
    expect(last!.status).toBe(429);
    expect(last!.json.error).toBe('too_many_attempts');
    expect(Number(last!.headers.get('retry-after'))).toBeGreaterThan(0);
  }, 30_000);
});
