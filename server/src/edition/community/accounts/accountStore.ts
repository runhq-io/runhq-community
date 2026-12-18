/**
 * Local accounts and their sessions, in the server's own SQLite database.
 *
 * Only the SQL lives here; the rules (who may sign in, invite, revoke) are
 * LocalAccounts'. Secrets are never stored: a session or invitation is kept
 * as the SHA-256 of its random token, a password as its argon2id hash.
 *
 * An account is the owner (exactly one, enforced by a partial unique index)
 * or a member. Whether a member administers the server is a server role
 * (RoleService, the administrator permission), not a column here: the roles
 * screen and the accounts screen read the same assignment.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Database } from 'better-sqlite3';
import { applyInlineMigrations, type InlineMigration } from '../../../db/inlineMigrations.js';

export const LOCAL_ACCOUNT_MIGRATIONS: readonly InlineMigration[] = [
  {
    key: 'community-accounts/0001-accounts-sessions',
    up(sqlite) {
      sqlite.exec(`
        CREATE TABLE local_accounts (
          seq INTEGER PRIMARY KEY,
          id TEXT NOT NULL UNIQUE,
          email TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          is_owner INTEGER NOT NULL DEFAULT 0 CHECK (is_owner IN (0, 1)),
          password_hash TEXT,
          invite_token_hash TEXT UNIQUE,
          invite_expires_at INTEGER,
          invite_admin INTEGER NOT NULL DEFAULT 0 CHECK (invite_admin IN (0, 1)),
          invited_by TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          password_changed_at INTEGER,
          CHECK (password_hash IS NOT NULL OR invite_token_hash IS NOT NULL)
        );
        CREATE UNIQUE INDEX local_accounts_one_owner ON local_accounts(is_owner) WHERE is_owner = 1;

        CREATE TABLE local_sessions (
          seq INTEGER PRIMARY KEY,
          id TEXT NOT NULL UNIQUE,
          token_hash TEXT NOT NULL UNIQUE,
          kind TEXT NOT NULL CHECK (kind IN ('user', 'setup')),
          account_id TEXT REFERENCES local_accounts(id) ON DELETE CASCADE,
          created_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          user_agent TEXT,
          ip TEXT,
          CHECK ((kind = 'user') = (account_id IS NOT NULL))
        );
        CREATE INDEX local_sessions_account ON local_sessions(account_id);
      `);
    },
  },
];

export interface LocalAccountRow {
  id: string;
  email: string;
  name: string;
  isOwner: boolean;
  /** Null while invited and not yet accepted. */
  passwordHash: string | null;
  /** Invited and not yet accepted. */
  pending: boolean;
  inviteExpiresAt: number | null;
  /** The invitation makes them an admin when accepted. */
  inviteAdmin: boolean;
  createdAt: number;
  passwordChangedAt: number | null;
}

export type SessionKind = 'user' | 'setup';

export interface LocalSessionRow {
  id: string;
  kind: SessionKind;
  accountId: string | null;
  createdAt: number;
  lastSeenAt: number;
  expiresAt: number;
  userAgent: string | null;
  ip: string | null;
}

interface AccountDbRow {
  id: string;
  email: string;
  name: string;
  is_owner: number;
  password_hash: string | null;
  invite_token_hash: string | null;
  invite_expires_at: number | null;
  invite_admin: number;
  created_at: number;
  password_changed_at: number | null;
}

interface SessionDbRow {
  id: string;
  kind: SessionKind;
  account_id: string | null;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
  user_agent: string | null;
  ip: string | null;
}

/** SHA-256 of a random token, hex: what is stored in place of it. */
export function tokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** 256 random bits, URL-safe. */
export function newSecretToken(): string {
  return randomBytes(32).toString('base64url');
}

const newId = (prefix: string): string => `${prefix}_${randomBytes(12).toString('base64url')}`;

/** The one spelling of an email this store keys accounts by. */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

function toAccount(row: AccountDbRow): LocalAccountRow {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    isOwner: row.is_owner === 1,
    passwordHash: row.password_hash,
    pending: row.password_hash === null,
    inviteExpiresAt: row.invite_expires_at,
    inviteAdmin: row.invite_admin === 1,
    createdAt: row.created_at,
    passwordChangedAt: row.password_changed_at,
  };
}

function toSession(row: SessionDbRow): LocalSessionRow {
  return {
    id: row.id,
    kind: row.kind,
    accountId: row.account_id,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    expiresAt: row.expires_at,
    userAgent: row.user_agent,
    ip: row.ip,
  };
}

export class AccountStore {
  constructor(private readonly sqlite: Database, private readonly now: () => number = Date.now) {
    applyInlineMigrations(sqlite, LOCAL_ACCOUNT_MIGRATIONS);
  }

  // ── Accounts ─────────────────────────────────────────────────────────────

  hasOwner(): boolean {
    return !!this.sqlite.prepare('SELECT 1 FROM local_accounts WHERE is_owner = 1').get();
  }

  get(id: string): LocalAccountRow | null {
    const row = this.sqlite.prepare('SELECT * FROM local_accounts WHERE id = ?').get(id) as AccountDbRow | undefined;
    return row ? toAccount(row) : null;
  }

  byEmail(email: string): LocalAccountRow | null {
    const row = this.sqlite.prepare('SELECT * FROM local_accounts WHERE email = ?').get(normalizeEmail(email)) as AccountDbRow | undefined;
    return row ? toAccount(row) : null;
  }

  list(): LocalAccountRow[] {
    return (this.sqlite.prepare('SELECT * FROM local_accounts ORDER BY is_owner DESC, created_at, seq').all() as AccountDbRow[]).map(toAccount);
  }

  /** The owner account; null when one exists already (the partial unique index decides, not a racy read). */
  createOwner(input: { email: string; name: string; passwordHash: string }): LocalAccountRow | null {
    const now = this.now();
    const id = newId('usr');
    const inserted = this.sqlite
      .prepare(`INSERT OR IGNORE INTO local_accounts (id, email, name, is_owner, password_hash, created_at, updated_at, password_changed_at)
                VALUES (?, ?, ?, 1, ?, ?, ?, ?)`)
      .run(id, normalizeEmail(input.email), input.name, input.passwordHash, now, now, now);
    return inserted.changes === 1 ? this.get(id) : null;
  }

  /**
   * Invite `email`: a pending account and the token of its invitation. Inviting
   * a pending email again replaces its invitation (the old link stops
   * working). Null when the email already has an account.
   */
  invite(input: { email: string; name: string; admin: boolean; invitedBy: string; ttlMs: number }): { account: LocalAccountRow; token: string } | null {
    const email = normalizeEmail(input.email);
    const token = newSecretToken();
    const now = this.now();
    const expiresAt = now + input.ttlMs;
    return this.sqlite.transaction(() => {
      const existing = this.byEmail(email);
      if (existing && !existing.pending) return null;
      if (existing) {
        this.sqlite
          .prepare('UPDATE local_accounts SET name = ?, invite_token_hash = ?, invite_expires_at = ?, invite_admin = ?, invited_by = ?, updated_at = ? WHERE id = ?')
          .run(input.name, tokenHash(token), expiresAt, input.admin ? 1 : 0, input.invitedBy, now, existing.id);
        return { account: this.get(existing.id)!, token };
      }
      const id = newId('usr');
      this.sqlite
        .prepare(`INSERT INTO local_accounts (id, email, name, invite_token_hash, invite_expires_at, invite_admin, invited_by, created_at, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, email, input.name, tokenHash(token), expiresAt, input.admin ? 1 : 0, input.invitedBy, now, now);
      return { account: this.get(id)!, token };
    })();
  }

  /** The pending account an unexpired invitation token belongs to. */
  pendingByInviteToken(token: string): LocalAccountRow | null {
    const row = this.sqlite
      .prepare('SELECT * FROM local_accounts WHERE invite_token_hash = ? AND password_hash IS NULL AND invite_expires_at > ?')
      .get(tokenHash(token), this.now()) as AccountDbRow | undefined;
    return row ? toAccount(row) : null;
  }

  /** Accept an invitation: the account gets its name and password, the token is spent. False when it was already spent. */
  acceptInvite(accountId: string, input: { name: string; passwordHash: string }): boolean {
    const now = this.now();
    const done = this.sqlite
      .prepare(`UPDATE local_accounts SET name = ?, password_hash = ?, invite_token_hash = NULL, invite_expires_at = NULL,
                  password_changed_at = ?, updated_at = ? WHERE id = ? AND password_hash IS NULL`)
      .run(input.name, input.passwordHash, now, now, accountId);
    return done.changes === 1;
  }

  setInviteAdmin(accountId: string, admin: boolean): boolean {
    return this.sqlite
      .prepare('UPDATE local_accounts SET invite_admin = ?, updated_at = ? WHERE id = ? AND password_hash IS NULL')
      .run(admin ? 1 : 0, this.now(), accountId).changes === 1;
  }

  setName(accountId: string, name: string): boolean {
    return this.sqlite.prepare('UPDATE local_accounts SET name = ?, updated_at = ? WHERE id = ?').run(name, this.now(), accountId).changes === 1;
  }

  setPasswordHash(accountId: string, passwordHash: string): boolean {
    const now = this.now();
    return this.sqlite
      .prepare('UPDATE local_accounts SET password_hash = ?, password_changed_at = ?, updated_at = ? WHERE id = ? AND password_hash IS NOT NULL')
      .run(passwordHash, now, now, accountId).changes === 1;
  }

  /** Delete an account (never the owner); its sessions go with it (ON DELETE CASCADE, and explicitly below). */
  delete(accountId: string): boolean {
    return this.sqlite.transaction(() => {
      this.sqlite.prepare('DELETE FROM local_sessions WHERE account_id = ?').run(accountId);
      return this.sqlite.prepare('DELETE FROM local_accounts WHERE id = ? AND is_owner = 0').run(accountId).changes === 1;
    })();
  }

  // ── Sessions ─────────────────────────────────────────────────────────────

  createSession(input: { kind: SessionKind; accountId: string | null; ttlMs: number; userAgent: string | null; ip: string | null }): { session: LocalSessionRow; token: string } {
    const token = newSecretToken();
    const now = this.now();
    const id = newId('ses');
    this.sqlite
      .prepare(`INSERT INTO local_sessions (id, token_hash, kind, account_id, created_at, last_seen_at, expires_at, user_agent, ip)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, tokenHash(token), input.kind, input.accountId, now, now, now + input.ttlMs, input.userAgent, input.ip);
    return { session: this.session(id)!, token };
  }

  /** The unexpired session `token` opens; null for anything else. */
  sessionByToken(token: string): LocalSessionRow | null {
    const row = this.sqlite
      .prepare('SELECT * FROM local_sessions WHERE token_hash = ? AND expires_at > ?')
      .get(tokenHash(token), this.now()) as SessionDbRow | undefined;
    return row ? toSession(row) : null;
  }

  /** A session by its public id, expired or not. */
  session(id: string): LocalSessionRow | null {
    const row = this.sqlite.prepare('SELECT * FROM local_sessions WHERE id = ?').get(id) as SessionDbRow | undefined;
    return row ? toSession(row) : null;
  }

  /** Whether the session `id` exists and has not expired. */
  sessionAlive(id: string): boolean {
    return !!this.sqlite.prepare('SELECT 1 FROM local_sessions WHERE id = ? AND expires_at > ?').get(id, this.now());
  }

  sessionsOf(accountId: string): LocalSessionRow[] {
    return (this.sqlite
      .prepare("SELECT * FROM local_sessions WHERE account_id = ? AND kind = 'user' AND expires_at > ? ORDER BY last_seen_at DESC, seq DESC")
      .all(accountId, this.now()) as SessionDbRow[]).map(toSession);
  }

  touchSession(id: string, at: number = this.now()): void {
    this.sqlite.prepare('UPDATE local_sessions SET last_seen_at = ? WHERE id = ?').run(at, id);
  }

  deleteSession(id: string): boolean {
    return this.sqlite.prepare('DELETE FROM local_sessions WHERE id = ?').run(id).changes === 1;
  }

  /** Delete `accountId`'s sessions but `exceptId`; returns the ids deleted. */
  deleteSessionsOf(accountId: string, exceptId: string | null = null): string[] {
    return this.sqlite.transaction(() => {
      const ids = (this.sqlite
        .prepare('SELECT id FROM local_sessions WHERE account_id = ? AND id IS NOT ?')
        .all(accountId, exceptId) as Array<{ id: string }>).map((r) => r.id);
      this.sqlite.prepare('DELETE FROM local_sessions WHERE account_id = ? AND id IS NOT ?').run(accountId, exceptId);
      return ids;
    })();
  }

  /** Delete every setup session (an owner now exists); returns their ids. */
  deleteSetupSessions(): string[] {
    return this.sqlite.transaction(() => {
      const ids = (this.sqlite.prepare("SELECT id FROM local_sessions WHERE kind = 'setup'").all() as Array<{ id: string }>).map((r) => r.id);
      this.sqlite.prepare("DELETE FROM local_sessions WHERE kind = 'setup'").run();
      return ids;
    })();
  }

  /** Forget expired sessions. */
  sweep(): void {
    const now = this.now();
    this.sqlite.prepare('DELETE FROM local_sessions WHERE expires_at <= ?').run(now);
  }
}
