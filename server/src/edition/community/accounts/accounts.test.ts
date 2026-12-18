/**
 * The pieces of Community's local accounts on their own: the browser request
 * guard, password hashing, the owner token file, the login throttle, and the
 * account rules (one owner, invitations, sessions ending).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type http from 'node:http';
import { localModeRequestGuard } from './requestGuard.js';
import { hashPassword, needsRehash, verifyPassword } from './passwords.js';
import { OwnerToken, insecureSecretDirReason } from './ownerToken.js';
import { LoginThrottle } from './loginThrottle.js';
import { AccountStore } from './accountStore.js';
import { AccountError, INVITE_TTL_MS, LocalAccounts } from './LocalAccounts.js';
import { contentSecurityPolicy, inlineScripts, resolveWebFile } from './webClient.js';
import { parseCookies } from './sessionCookies.js';

function req(headers: Record<string, string | string[]>, url = '/api/x', method = 'GET'): http.IncomingMessage {
  return { headers, url, method } as unknown as http.IncomingMessage;
}

describe('localModeRequestGuard', () => {
  const guard = localModeRequestGuard({ local: { publicHostname: 'runhq.example.com' }, previewDomain: 'preview.example.com' });

  it('admits loopback names, the public hostname and preview hosts; refuses every other Host', () => {
    expect(guard(req({ host: '127.0.0.1:3001' }))).toBeNull();
    expect(guard(req({ host: 'localhost:3001' }))).toBeNull();
    expect(guard(req({ host: '[::1]:3001' }))).toBeNull();
    expect(guard(req({ host: 'runhq.example.com' }))).toBeNull();
    expect(guard(req({ host: '3000-abc.preview.example.com' }))).toBeNull();
    expect(guard(req({ host: 'attacker.example:3001' }))).not.toBeNull();
    expect(guard(req({ host: 'runhq.example.com.attacker.example' }))).not.toBeNull();
    expect(guard(req({ host: 'preview.example.com' }))).not.toBeNull();
    expect(guard(req({}))).not.toBeNull();
    expect(guard(req({ host: ['localhost', 'attacker.example'] }))).not.toBeNull();
  });

  it('admits only its own origin', () => {
    expect(guard(req({ host: 'localhost:3001', origin: 'http://localhost:3001' }))).toBeNull();
    expect(guard(req({ host: 'runhq.example.com', origin: 'https://runhq.example.com' }))).toBeNull();
    expect(guard(req({ host: 'runhq.example.com:443', origin: 'https://runhq.example.com' }))).toBeNull();
    expect(guard(req({ host: 'localhost:3001', origin: 'http://localhost:5173' }))).not.toBeNull();
    expect(guard(req({ host: 'localhost:3001', origin: 'http://127.0.0.1:3001' }))).not.toBeNull();
    expect(guard(req({ host: 'localhost:3001', origin: 'null' }))).not.toBeNull();
    expect(guard(req({ host: 'localhost:3001', origin: 'file://' }))).not.toBeNull();
    expect(guard(req({ host: 'localhost:3001', origin: 'http://3000-abc.preview.example.com' }))).not.toBeNull();
  });

  it('without an Origin, refuses what the browser marks as from elsewhere, but page loads of the app', () => {
    expect(guard(req({ host: 'localhost:3001' }))).toBeNull(); // curl, the CLI
    expect(guard(req({ host: 'localhost:3001', 'sec-fetch-site': 'same-origin' }))).toBeNull();
    expect(guard(req({ host: 'localhost:3001', 'sec-fetch-site': 'none' }))).toBeNull();
    expect(guard(req({ host: 'localhost:3001', 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'no-cors' }))).not.toBeNull();
    const nav = { host: 'localhost:3001', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    expect(guard(req(nav, '/'))).toBeNull();
    expect(guard(req(nav, '/invite/accept?token=x'))).toBeNull();
    expect(guard(req(nav, '/api/tanks'))).not.toBeNull();
    expect(guard(req(nav, '/auth/state'))).not.toBeNull();
    expect(guard(req(nav, '/', 'POST'))).not.toBeNull();
    expect(guard(req({ ...nav, upgrade: 'websocket' }, '/ws'))).not.toBeNull();
  });

  it('refuses the path-based preview proxy on the app’s own host', () => {
    expect(guard(req({ host: 'localhost:3001' }, '/preview-proxy/3000/'))).not.toBeNull();
    expect(guard(req({ host: '3000-abc.preview.example.com' }, '/preview-proxy/3000/'))).toBeNull();
  });

  it('takes as preview hosts only what the preview proxy serves as one, not any name under the domain', () => {
    expect(guard(req({ host: 'abc.preview.example.com' }))).not.toBeNull();
    expect(guard(req({ host: '3000-abc.preview.example.com.attacker.example' }))).not.toBeNull();
  });
});

describe('localModeRequestGuard under the loopback preview domain (Community’s default)', () => {
  const guard = localModeRequestGuard({ local: { publicHostname: null }, previewDomain: 'localhost' });

  it('admits <port>-<label>.localhost preview hosts, with their own origin, and the proxy under them', () => {
    expect(guard(req({ host: '5173-local.localhost:3001' }))).toBeNull();
    expect(guard(req({ host: '5173-local.localhost:3001', origin: 'http://5173-local.localhost:3001' }))).toBeNull();
    expect(guard(req({ host: '5173-local.localhost:3001' }, '/preview-proxy/5173/'))).toBeNull();
  });

  it('keeps the app hosts apart: never a preview, and the path-based proxy refused on every one', () => {
    for (const host of ['localhost:3001', '127.0.0.1:3001', '[::1]:3001', 'runhq.localhost:3001', 'local.localhost:3001', '5173.localhost:3001']) {
      expect(guard(req({ host }))).toBeNull();
      expect(guard(req({ host }, '/preview-proxy/5173/'))).not.toBeNull();
    }
  });

  it('refuses a preview page’s requests to the app, and lookalike names', () => {
    expect(guard(req({ host: 'localhost:3001', origin: 'http://5173-local.localhost:3001' }))).not.toBeNull();
    expect(guard(req({ host: '127.0.0.1:3001', origin: 'http://5173-local.localhost:3001' }))).not.toBeNull();
    expect(guard(req({ host: '5173-local.localhost:3001', origin: 'http://5174-local.localhost:3001' }))).not.toBeNull();
    expect(guard(req({ host: '5173-local.localhost.attacker.example:3001' }))).not.toBeNull();
    expect(guard(req({ host: '5173-local.notlocalhost:3001' }))).not.toBeNull();
    expect(guard(req({ host: '5173-local.localhost:3001', origin: 'http://5173-local.localhost.attacker.example:3001' }))).not.toBeNull();
  });

  it('lets the app’s preview pane frame a preview (who may frame it is the preview’s frame-ancestors), never the app', () => {
    const framed = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe' };
    expect(guard(req({ host: '5173-local.localhost:3001', ...framed }, '/?__runhq_preview_ticket=x'))).toBeNull();
    // Every path on a preview host is the project's, top-level or framed.
    expect(guard(req({ host: '5173-local.localhost:3001', ...framed }, '/api/items'))).toBeNull();
    expect(guard(req({ host: '5173-local.localhost:3001', ...framed, 'sec-fetch-dest': 'document' }, '/api/items'))).toBeNull();
    // The app itself is not framed by another site, and a frame is no way past the rules for anything else.
    expect(guard(req({ host: 'localhost:3001', ...framed }, '/'))).not.toBeNull();
    expect(guard(req({ host: '5173-local.localhost:3001', ...framed }, '/', 'POST'))).not.toBeNull();
    expect(guard(req({ host: '5173-local.localhost:3001', ...framed, upgrade: 'websocket' }, '/'))).not.toBeNull();
    expect(guard(req({ host: '5173-local.localhost:3001', ...framed, 'sec-fetch-mode': 'no-cors' }, '/'))).not.toBeNull();
    expect(guard(req({ host: '5173-local.localhost:3001', ...framed, 'sec-fetch-dest': 'image', 'sec-fetch-mode': 'no-cors' }, '/x.png'))).not.toBeNull();
  });
});

describe('passwords', () => {
  it('verifies what it hashed, and nothing else', async () => {
    const stored = await hashPassword('correct horse battery', { m: 64, t: 1, p: 1 });
    expect(stored).toMatch(/^\$argon2id\$v=19\$m=64,t=1,p=1\$/);
    expect(await verifyPassword('correct horse battery', stored)).toBe(true);
    expect(await verifyPassword('correct horse batterY', stored)).toBe(false);
    expect(await verifyPassword('correct horse battery', 'garbage')).toBe(false);
    expect(await verifyPassword('x', '$argon2id$v=19$m=99999999,t=1,p=1$AAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAA')).toBe(false);
    expect(needsRehash(stored)).toBe(true);
  });
});

describe('owner token', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-token-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('is written 0600, matches only itself, and is gone once spent', () => {
    const owner = new OwnerToken(dir);
    const token = owner.issue();
    expect(fs.statSync(owner.file).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(owner.file, 'utf8').trim()).toBe(token);
    expect(owner.matches(token)).toBe(true);
    expect(owner.matches(token.slice(1))).toBe(false);
    expect(owner.matches(undefined)).toBe(false);
    owner.spend();
    expect(owner.matches(token)).toBe(false);
    expect(fs.existsSync(owner.file)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('refuses a data dir other users can write', () => {
    fs.chmodSync(dir, 0o777);
    expect(insecureSecretDirReason(dir)).toMatch(/written by other users/);
    expect(() => new OwnerToken(dir).issue()).toThrow(/won't write the owner sign-in token/);
  });
});

describe('LoginThrottle', () => {
  it('refuses a key past its failures until they leave the window, and forgets on success', () => {
    let now = 0;
    const throttle = new LoginThrottle({ maxFailures: 3, windowMs: 1000, now: () => now });
    for (let i = 0; i < 3; i++) throttle.fail(['k']);
    expect(() => throttle.assertAllowed(['k'])).toThrow(AccountError);
    expect(() => throttle.assertAllowed(['other'])).not.toThrow();
    now = 1001;
    expect(() => throttle.assertAllowed(['k'])).not.toThrow();
    throttle.fail(['k']);
    throttle.succeed('k');
    expect(() => throttle.assertAllowed(['k'])).not.toThrow();
  });
});

describe('LocalAccounts', () => {
  let dir: string;
  let now: number;
  let accounts: LocalAccounts;
  const origin = { userAgent: 'test', ip: null };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-accounts-'));
    now = 1_000_000;
    const store = new AccountStore(new Database(':memory:'), () => now);
    accounts = new LocalAccounts({ store, ownerToken: new OwnerToken(dir), now: () => now });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  async function ownerSession() {
    const token = accounts.issueOwnerTokenIfNeeded()!;
    const setup = accounts.exchangeOwnerToken(token, origin);
    return accounts.createOwner(setup.session.id, { name: 'Owner', email: 'owner@example.test', password: 'owner password 1' }, origin);
  }

  it('makes exactly one owner; the setup session signs nobody in and ends with setup', async () => {
    const token = accounts.issueOwnerTokenIfNeeded()!;
    const setup = accounts.exchangeOwnerToken(token, origin);
    expect(accounts.signedIn(setup.token)).toBeNull();
    const opened = await accounts.createOwner(setup.session.id, { name: 'Owner', email: 'owner@example.test', password: 'owner password 1' }, origin);
    expect(accounts.signedIn(opened.token)?.account.isOwner).toBe(true);
    expect(opened.token).not.toBe(setup.token);
    expect(accounts.anySession(setup.token)).toBeNull();
    expect(accounts.issueOwnerTokenIfNeeded()).toBeNull();
    expect(() => accounts.exchangeOwnerToken(token, origin)).toThrow(/already has an owner/);
    // A second owner is impossible even straight at the store.
    expect(accounts.store.createOwner({ email: 'two@example.test', name: 'Two', passwordHash: 'x' })).toBeNull();
  });

  it('expires invitations, and an invited person cannot sign in before accepting', async () => {
    await ownerSession();
    const { token } = accounts.invite({ email: 'dev@example.test', admin: false }, 'owner');
    await expect(accounts.login({ email: 'dev@example.test', password: 'whatever whatever' }, origin)).rejects.toMatchObject({ code: 'invalid_credentials' });
    now += INVITE_TTL_MS + 1;
    await expect(accounts.acceptInvite({ token, name: 'Dev', password: 'dev password 1' }, origin)).rejects.toMatchObject({ code: 'invalid_invite' });
  });

  it('ends a removed member’s sessions and announces them; the owner cannot be removed', async () => {
    const owner = await ownerSession();
    const { token } = accounts.invite({ email: 'dev@example.test', admin: false }, 'owner');
    const dev = await accounts.acceptInvite({ token, name: 'Dev', password: 'dev password 1' }, origin);
    const ended: string[][] = [];
    accounts.on('sessions-ended', (ids) => ended.push(ids));
    accounts.remove(dev.account.id);
    expect(accounts.signedIn(dev.token)).toBeNull();
    expect(ended).toEqual([[dev.session.id]]);
    expect(() => accounts.remove(accounts.signedIn(owner.token)!.account.id)).toThrow(/can’t be removed/);
  });

  it('sessions expire', async () => {
    const owner = await ownerSession();
    now += 31 * 24 * 60 * 60 * 1000;
    expect(accounts.signedIn(owner.token)).toBeNull();
  });
});

describe('web app files', () => {
  let root: string;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'web-')));
    fs.writeFileSync(path.join(root, 'index.html'), '<script>a()</script><script src="/x.js"></script><script type="module">b()</script>');
    fs.writeFileSync(path.join(os.tmpdir(), 'outside-secret.txt'), 'secret');
    fs.symlinkSync(path.join(os.tmpdir(), 'outside-secret.txt'), path.join(root, 'link.txt'));
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(path.join(os.tmpdir(), 'outside-secret.txt'), { force: true });
  });

  it('resolves files inside the build only', () => {
    expect(resolveWebFile(root, '/index.html')).toBe(path.join(root, 'index.html'));
    expect(resolveWebFile(root, '/../outside-secret.txt')).toBeNull();
    expect(resolveWebFile(root, '/%2e%2e/outside-secret.txt')).toBeNull();
    expect(resolveWebFile(root, '/link.txt')).toBeNull();
    expect(resolveWebFile(root, '/%00')).toBeNull();
  });

  it('allows exactly the inline scripts of index.html', () => {
    expect(inlineScripts(fs.readFileSync(path.join(root, 'index.html'), 'utf8'))).toEqual(['a()', 'b()']);
    expect(contentSecurityPolicy('<script>a()</script>').match(/'sha256-/g)).toHaveLength(1);
  });
});

describe('parseCookies', () => {
  it('reads cookies, and a name sent twice as absent', () => {
    const cookies = parseCookies('a=1; runhq_session=x; b="2"; runhq_session=y');
    expect(cookies.get('a')).toBe('1');
    expect(cookies.get('b')).toBe('2');
    expect(cookies.has('runhq_session')).toBe(false);
  });
});
