/**
 * RunHQ Community's local accounts: the rules over the account store.
 *
 *   - First run: the owner token (ownerToken.ts) buys a short `setup` session,
 *     which may create the owner and nothing else.
 *   - Sign-in: email + argon2id password, rate-limited per address and per
 *     account; an unknown email costs what a known one does and is answered
 *     the same way.
 *   - Every sign-in, setup and invitation acceptance opens a NEW session (a
 *     new random token), so nothing issued before sign-in survives it.
 *   - Ending sessions (sign-out, revoke, password change, account deleted) is
 *     announced, so open sockets authenticated by them close at once.
 */
import { EventEmitter } from 'node:events';
import { AccountStore, normalizeEmail, type LocalAccountRow, type LocalSessionRow } from './accountStore.js';
import { decoyPasswordHash, hashPassword, needsRehash, passwordProblem, verifyPassword } from './passwords.js';
import { OwnerToken } from './ownerToken.js';
import { LoginThrottle } from './loginThrottle.js';
import { AccountError } from './accountError.js';

export { AccountError, type AccountErrorCode } from './accountError.js';

export const USER_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SETUP_SESSION_TTL_MS = 60 * 60 * 1000;
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** `last_seen_at` is written at most this often per session. */
const TOUCH_INTERVAL_MS = 60 * 1000;
const MAX_NAME_LENGTH = 100;
const MAX_EMAIL_LENGTH = 254;

/** Who opened a session, as the sessions list shows it. */
export interface SessionOrigin {
  userAgent: string | null;
  ip: string | null;
}

export interface OpenedSession {
  session: LocalSessionRow;
  /** The cookie's value. Never stored, never logged. */
  token: string;
}

/** A session that opens the server for a person. */
export interface SignedInSession {
  session: LocalSessionRow;
  account: LocalAccountRow;
}

export function validEmail(raw: unknown): string {
  if (typeof raw !== 'string') throw new AccountError('invalid_email', 400, 'Enter an email address.');
  const email = normalizeEmail(raw);
  // One @, something on each side, no spaces or control characters: the address is a sign-in name, never mailed to.
  if (email.length > MAX_EMAIL_LENGTH || !/^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+$/u.test(email)) {
    throw new AccountError('invalid_email', 400, 'Enter a valid email address.');
  }
  return email;
}

export function validName(raw: unknown, fallback?: string): string {
  const name = typeof raw === 'string' ? raw.trim().replace(/\p{Cc}/gu, '') : '';
  if (!name) {
    if (fallback !== undefined) return fallback;
    throw new AccountError('invalid_name', 400, 'Enter a name.');
  }
  if ([...name].length > MAX_NAME_LENGTH) throw new AccountError('invalid_name', 400, `Use at most ${MAX_NAME_LENGTH} characters for the name.`);
  return name;
}

function validPassword(raw: unknown): string {
  const problem = passwordProblem(raw);
  if (problem) throw new AccountError('weak_password', 400, problem);
  return raw as string;
}

interface LocalAccountsEvents {
  /** Sessions ended (by id). */
  'sessions-ended': [string[]];
  /** An account was created, accepted, renamed or deleted. */
  'accounts-changed': [];
}

export interface LocalAccountsOptions {
  store: AccountStore;
  ownerToken: OwnerToken;
  throttle?: LoginThrottle;
  now?: () => number;
}

export class LocalAccounts extends EventEmitter<LocalAccountsEvents> {
  readonly store: AccountStore;
  private readonly ownerToken: OwnerToken;
  private readonly throttle: LoginThrottle;
  private readonly now: () => number;

  constructor(options: LocalAccountsOptions) {
    super();
    this.store = options.store;
    this.ownerToken = options.ownerToken;
    this.now = options.now ?? Date.now;
    this.throttle = options.throttle ?? new LoginThrottle({ now: this.now });
  }

  /** No owner yet: setup comes first. */
  get setupRequired(): boolean {
    return !this.store.hasOwner();
  }

  /**
   * At boot: when there is no owner, this boot's owner token (to print as the
   * sign-in link); null once an owner exists.
   */
  issueOwnerTokenIfNeeded(): string | null {
    if (!this.setupRequired) {
      this.ownerToken.spend(); // a file left by a boot that crashed between setup and spending it
      return null;
    }
    return this.ownerToken.issue();
  }

  get ownerTokenFile(): string {
    return this.ownerToken.file;
  }

  // ── First run ────────────────────────────────────────────────────────────

  /** Trade the owner token for a setup session. */
  exchangeOwnerToken(token: unknown, origin: SessionOrigin): OpenedSession {
    if (!this.setupRequired) throw new AccountError('owner_exists', 409, 'This server already has an owner. Sign in instead.');
    this.throttle.assertAllowed([`ip:${origin.ip ?? '?'}`]);
    if (!this.ownerToken.matches(token)) {
      this.throttle.fail([`ip:${origin.ip ?? '?'}`]);
      throw new AccountError('invalid_owner_token', 401, 'That sign-in link is not this server’s current one. Use the link the server printed when it started.');
    }
    return this.store.createSession({ kind: 'setup', accountId: null, ttlMs: SETUP_SESSION_TTL_MS, ...origin });
  }

  /** Create the owner from a setup session; the setup session ends and the owner's opens. */
  async createOwner(setupSessionId: string, input: { name: unknown; email: unknown; password: unknown }, origin: SessionOrigin): Promise<OpenedSession> {
    const setup = this.store.session(setupSessionId);
    if (!setup || setup.kind !== 'setup' || !this.store.sessionAlive(setup.id)) {
      throw new AccountError('setup_required', 403, 'Open the sign-in link the server printed first.');
    }
    const email = validEmail(input.email);
    const name = validName(input.name);
    const password = validPassword(input.password);
    const passwordHash = await hashPassword(password);
    const owner = this.store.createOwner({ email, name, passwordHash });
    if (!owner) throw new AccountError('owner_exists', 409, 'This server already has an owner. Sign in instead.');
    this.ownerToken.spend();
    const ended = this.store.deleteSetupSessions();
    this.announceEnded(ended);
    this.emit('accounts-changed');
    return this.store.createSession({ kind: 'user', accountId: owner.id, ttlMs: USER_SESSION_TTL_MS, ...origin });
  }

  // ── Sign-in ──────────────────────────────────────────────────────────────

  async login(input: { email: unknown; password: unknown }, origin: SessionOrigin): Promise<OpenedSession> {
    const email = typeof input.email === 'string' ? normalizeEmail(input.email) : '';
    const password = typeof input.password === 'string' ? input.password : '';
    const keys = [`ip:${origin.ip ?? '?'}`, `account:${email}`];
    this.throttle.assertAllowed(keys);
    const account = email ? this.store.byEmail(email) : null;
    const stored = account?.passwordHash ?? null;
    // Verify even when there is nothing to verify against: the answer and its timing are the same either way.
    const ok = password.length > 0 && password.length <= 1024 && (await verifyPassword(password, stored ?? (await decoyPasswordHash()))) && stored !== null;
    if (!ok || !account) {
      this.throttle.fail(keys);
      throw new AccountError('invalid_credentials', 401, 'That email and password don’t match an account on this server.');
    }
    this.throttle.succeed(`account:${email}`);
    if (needsRehash(stored!)) this.store.setPasswordHash(account.id, await hashPassword(password));
    return this.store.createSession({ kind: 'user', accountId: account.id, ttlMs: USER_SESSION_TTL_MS, ...origin });
  }

  /**
   * The person `token` signs in, or null. Setup sessions sign nobody in.
   * Notes the session as seen (at most once a minute).
   */
  signedIn(token: string): SignedInSession | null {
    const session = this.store.sessionByToken(token);
    if (!session || session.kind !== 'user' || !session.accountId) return null;
    const account = this.store.get(session.accountId);
    if (!account || account.pending) return null;
    const now = this.now();
    if (now - session.lastSeenAt >= TOUCH_INTERVAL_MS) this.store.touchSession(session.id, now);
    return { session, account };
  }

  /**
   * The person session `id` (a public id, not a token) signs in while it is
   * live, or null: what a preview credential derived from that session stands
   * on (previewSignIn.ts).
   */
  liveUserSession(id: string): SignedInSession | null {
    if (!this.store.sessionAlive(id)) return null;
    const session = this.store.session(id);
    if (!session || session.kind !== 'user' || !session.accountId) return null;
    const account = this.store.get(session.accountId);
    if (!account || account.pending) return null;
    return { session, account };
  }

  /** The live setup session `token` opens, or null. */
  setupSession(token: string): LocalSessionRow | null {
    const session = this.store.sessionByToken(token);
    return session?.kind === 'setup' ? session : null;
  }

  /** Any live session `token` opens (setup or user), or null: what the CSRF token binds to. */
  anySession(token: string): LocalSessionRow | null {
    return this.store.sessionByToken(token);
  }

  /** Whether session `id` has ended (or never existed). */
  sessionEnded(id: string): boolean {
    return !this.store.sessionAlive(id);
  }

  logout(sessionId: string): void {
    if (this.store.deleteSession(sessionId)) this.announceEnded([sessionId]);
  }

  /** End one of `accountId`'s sessions. */
  revokeSession(accountId: string, sessionId: string): void {
    const session = this.store.session(sessionId);
    if (!session || session.accountId !== accountId) throw new AccountError('not_found', 404, 'No such session.');
    this.logout(sessionId);
  }

  async changePassword(accountId: string, currentSessionId: string, input: { currentPassword: unknown; newPassword: unknown }): Promise<void> {
    const account = this.store.get(accountId);
    if (!account?.passwordHash) throw new AccountError('not_found', 404, 'No such account.');
    const keys = [`account:${account.email}`];
    this.throttle.assertAllowed(keys);
    const current = typeof input.currentPassword === 'string' ? input.currentPassword : '';
    if (!(await verifyPassword(current, account.passwordHash))) {
      this.throttle.fail(keys);
      throw new AccountError('invalid_credentials', 401, 'Your current password is not right.');
    }
    const next = validPassword(input.newPassword);
    this.store.setPasswordHash(accountId, await hashPassword(next));
    // Everyone holding an old session of this account (a stolen cookie among them) is out.
    this.announceEnded(this.store.deleteSessionsOf(accountId, currentSessionId));
  }

  // ── Members ──────────────────────────────────────────────────────────────

  invite(input: { email: unknown; name?: unknown; admin: boolean }, invitedBy: string): { account: LocalAccountRow; token: string } {
    const email = validEmail(input.email);
    const name = validName(input.name, email.split('@')[0]);
    const invited = this.store.invite({ email, name, admin: input.admin, invitedBy, ttlMs: INVITE_TTL_MS });
    if (!invited) throw new AccountError('email_taken', 409, 'Someone on this server already uses that email.');
    this.emit('accounts-changed');
    return invited;
  }

  /** The invitation behind `token`, if it is still open. */
  invitation(token: unknown): LocalAccountRow | null {
    if (typeof token !== 'string' || token.length === 0 || token.length > 256) return null;
    return this.store.pendingByInviteToken(token);
  }

  /** Accept an invitation: the account is theirs, and a session opens. Returns the account too (its role is granted by the caller). */
  async acceptInvite(input: { token: unknown; name: unknown; password: unknown }, origin: SessionOrigin): Promise<OpenedSession & { account: LocalAccountRow }> {
    this.throttle.assertAllowed([`ip:${origin.ip ?? '?'}`]);
    const pending = this.invitation(input.token);
    if (!pending) {
      this.throttle.fail([`ip:${origin.ip ?? '?'}`]);
      throw new AccountError('invalid_invite', 400, 'This invitation link has expired or was already used. Ask for a new one.');
    }
    const name = validName(input.name, pending.name);
    const password = validPassword(input.password);
    const passwordHash = await hashPassword(password);
    if (!this.store.acceptInvite(pending.id, { name, passwordHash })) {
      throw new AccountError('invalid_invite', 400, 'This invitation link has expired or was already used. Ask for a new one.');
    }
    this.emit('accounts-changed');
    const opened = this.store.createSession({ kind: 'user', accountId: pending.id, ttlMs: USER_SESSION_TTL_MS, ...origin });
    return { ...opened, account: this.store.get(pending.id)! };
  }

  /** Whether a pending invitation makes its person an admin when accepted. The link stays the same. */
  setInvitedRole(accountId: string, admin: boolean): void {
    if (!this.store.setInviteAdmin(accountId, admin)) throw new AccountError('not_found', 404, 'No such invitation.');
    this.emit('accounts-changed');
  }

  rename(accountId: string, name: unknown): void {
    if (!this.store.setName(accountId, validName(name))) throw new AccountError('not_found', 404, 'No such account.');
    this.emit('accounts-changed');
  }

  /** Delete a member's account (never the owner's); their sessions end. */
  remove(accountId: string): void {
    const account = this.store.get(accountId);
    if (!account) throw new AccountError('not_found', 404, 'No such account.');
    if (account.isOwner) throw new AccountError('forbidden', 403, 'The owner’s account can’t be removed.');
    const sessions = this.store.sessionsOf(accountId).map((s) => s.id);
    this.store.delete(accountId);
    this.announceEnded(sessions);
    this.emit('accounts-changed');
  }

  private announceEnded(ids: string[]): void {
    if (ids.length > 0) this.emit('sessions-ended', ids);
  }
}
