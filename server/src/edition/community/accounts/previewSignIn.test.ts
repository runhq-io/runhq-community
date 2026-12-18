/**
 * Preview sign-in tickets on their own (previewSignIn.ts): single use, a
 * minute, one preview host and port, and worth nothing once the session that
 * asked for them has ended. The preview proxy and the route are covered
 * through the real server in ../previewOrigin.http.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { AccountStore } from './accountStore.js';
import { LocalAccounts, type OpenedSession, type SignedInSession } from './LocalAccounts.js';
import { OwnerToken } from './ownerToken.js';
import { LocalPreviewSignIn, PREVIEW_CREDENTIAL_TTL_MS, PREVIEW_TICKET_TTL_MS, PreviewTickets } from './previewSignIn.js';

const SERVER_PORT = 3001;
const origin = (port: number) => `http://${port}-local.localhost:${SERVER_PORT}`;
const host = (port: number) => `${port}-local.localhost:${SERVER_PORT}`;

describe('LocalPreviewSignIn', () => {
  let dir: string;
  let now: number;
  let accounts: LocalAccounts;
  let signIn: LocalPreviewSignIn;
  let owner: OpenedSession;
  let dev: OpenedSession;
  const from = { userAgent: 'test', ip: null };
  const me = (opened: OpenedSession): SignedInSession => accounts.signedIn(opened.token)!;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'preview-sign-in-'));
    now = 1_000_000;
    const store = new AccountStore(new Database(':memory:'), () => now);
    accounts = new LocalAccounts({ store, ownerToken: new OwnerToken(dir), now: () => now });
    signIn = new LocalPreviewSignIn({
      accounts,
      key: Buffer.alloc(32, 7),
      previewOrigin: origin,
      appOrigins: () => [`http://localhost:${SERVER_PORT}`, `http://127.0.0.1:${SERVER_PORT}`],
      ownPort: () => SERVER_PORT,
      now: () => now,
    });
    const setup = accounts.exchangeOwnerToken(accounts.issueOwnerTokenIfNeeded()!, from);
    owner = await accounts.createOwner(setup.session.id, { name: 'Owner', email: 'owner@example.test', password: 'owner password 1' }, from);
    const invited = accounts.invite({ email: 'dev@example.test', admin: false }, owner.session.accountId!);
    dev = await accounts.acceptInvite({ token: invited.token, name: 'Dev', password: 'dev password 1' }, from);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('signs the browser in as the session that asked, for that one port, and works once', () => {
    const { ticket, expiresAt } = signIn.issue(me(owner), 5173);
    expect(ticket).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(expiresAt).toBe(now + PREVIEW_TICKET_TTL_MS);
    const claims = signIn.redeemTicket(ticket, { port: 5173, host: host(5173) });
    expect(claims).toEqual({
      userId: owner.session.accountId,
      userName: 'Owner',
      isOwner: true,
      expMs: now + PREVIEW_CREDENTIAL_TTL_MS,
      issuedAtMs: owner.session.createdAt,
      sessionId: owner.session.id,
      port: 5173,
    });
    expect(signIn.redeemTicket(ticket, { port: 5173, host: host(5173) })).toBeNull();
  });

  it('takes the Host the way browsers send it, whatever its case', () => {
    const { ticket } = signIn.issue(me(owner), 5173);
    expect(signIn.redeemTicket(ticket, { port: 5173, host: '5173-LOCAL.localhost:3001' })?.port).toBe(5173);
  });

  it('expires after a minute', () => {
    const { ticket } = signIn.issue(me(owner), 5173);
    now += PREVIEW_TICKET_TTL_MS;
    expect(signIn.redeemTicket(ticket, { port: 5173, host: host(5173) })).toBeNull();
  });

  it('is spent by a wrong port or host: it opens only the preview it was made for', () => {
    const wrongPort = signIn.issue(me(owner), 5173).ticket;
    expect(signIn.redeemTicket(wrongPort, { port: 5174, host: host(5173) })).toBeNull();
    expect(signIn.redeemTicket(wrongPort, { port: 5173, host: host(5173) })).toBeNull();
    const wrongHost = signIn.issue(me(owner), 5173).ticket;
    expect(signIn.redeemTicket(wrongHost, { port: 5173, host: '5173-other.localhost:3001' })).toBeNull();
    expect(signIn.redeemTicket(wrongHost, { port: 5173, host: host(5173) })).toBeNull();
  });

  it('is worth nothing once its session has ended, and never another person’s', () => {
    const ownerTicket = signIn.issue(me(owner), 5173).ticket;
    const devTicket = signIn.issue(me(dev), 5173).ticket;
    accounts.revokeSession(owner.session.accountId!, owner.session.id);
    expect(signIn.redeemTicket(ownerTicket, { port: 5173, host: host(5173) })).toBeNull();
    // Another person's ticket signs in as them, untouched by the owner's sign-out.
    const claims = signIn.redeemTicket(devTicket, { port: 5173, host: host(5173) });
    expect(claims?.userId).toBe(dev.session.accountId);
    expect(claims?.isOwner).toBe(false);
    expect(claims?.sessionId).toBe(dev.session.id);
  });

  it('is worth nothing once its account is removed', () => {
    const { ticket } = signIn.issue(me(dev), 5173);
    accounts.remove(dev.session.accountId!);
    expect(signIn.redeemTicket(ticket, { port: 5173, host: host(5173) })).toBeNull();
  });

  it('never outlives the session it came from', () => {
    now = owner.session.expiresAt - 60_000;
    const { ticket } = signIn.issue(me(owner), 5173);
    expect(signIn.redeemTicket(ticket, { port: 5173, host: host(5173) })?.expMs).toBe(owner.session.expiresAt);
  });

  it('is made only for a preview port, and only where this server has preview addresses of its own', () => {
    for (const port of [0, 65536, 5173.5, '5173', null, SERVER_PORT]) {
      expect(() => signIn.issue(me(owner), port)).toThrow(expect.objectContaining({ code: 'invalid_port' }));
    }
    const none = new LocalPreviewSignIn({
      accounts,
      key: Buffer.alloc(32, 7),
      previewOrigin: () => null,
      appOrigins: () => [],
      ownPort: () => SERVER_PORT,
    });
    expect(() => none.issue(me(owner), 5173)).toThrow(expect.objectContaining({ code: 'previews_unavailable', status: 409 }));
  });

  it('lets only the app frame a preview', () => {
    expect(signIn.frameAncestors()).toBe('http://localhost:3001 http://127.0.0.1:3001');
  });
});

describe('PreviewTickets', () => {
  it('keeps only hashes, and a bounded number of waiting tickets (the oldest goes first)', () => {
    let now = 0;
    const tickets = new PreviewTickets(() => now);
    const grant = { sessionId: 's', accountId: 'a', port: 5173, host: host(5173) };
    const first = tickets.issue(grant).ticket;
    expect(JSON.stringify([...(tickets as unknown as { pending: Map<string, unknown> }).pending])).not.toContain(first);
    for (let i = 0; i < 1100; i++) tickets.issue(grant);
    expect(tickets.size).toBe(1024);
    expect(tickets.take(first)).toBeNull();
    // Expired ones are dropped as new ones are made.
    now += PREVIEW_TICKET_TTL_MS;
    tickets.issue(grant);
    expect(tickets.size).toBe(1);
  });

  it('refuses what cannot be one of its tickets without looking it up', () => {
    const tickets = new PreviewTickets();
    expect(tickets.take('')).toBeNull();
    expect(tickets.take('x'.repeat(129))).toBeNull();
  });
});
