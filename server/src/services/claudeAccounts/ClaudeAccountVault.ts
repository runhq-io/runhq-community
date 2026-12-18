/**
 * Where the pool keeps the accounts that are not live: one directory per
 * account on the data volume.
 *
 *   <dataDir>/claude-accounts/                 0700
 *     <id>/account.json                        0600  who the account is
 *     <id>/claude/                             0700  its Claude config dir
 *     .staging-<random>/claude/                      a sign-in in progress
 *
 * Each `<id>/claude` is a complete Claude config dir — the CLI signs in to it,
 * refreshes its token in it and signs out of it, every time with
 * `CLAUDE_CONFIG_DIR` pointing there. RunHQ never refreshes a token itself:
 * a refresh rotates the refresh token, and two writers of one credential is
 * how a sign-in is lost. The pool only ever COPIES a credential file whole,
 * between the live slot and a vault dir, under the CLI's own locks.
 *
 * Security: the vault sits under the data dir, which no confined (sandboxed)
 * coder can see — a sandbox binds an allow-list, and the data dir is not on
 * it. Every dir is 0700 and every file 0600, the CLI's own modes for the live
 * credential. Unconfined coders run as the workspace user and can already
 * read the live credential, so the vault widens nothing for them. Nothing
 * from here is ever sent to a client.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { ClaudeAccountIdentity } from './anthropicAccountApi.js';
import { configDirLocation, readCredentialBytes, writeCredentialBytes, type ClaudeConfigLocation } from './claudeConfig.js';
import { writeFileAtomic } from '../../utils/writeFileAtomic.js';

export interface ClaudeAccountRecord extends ClaudeAccountIdentity {
  id: string;
  /** The plan as the CLI names it (`max`, `pro`, …) — from the credential when the account was last identified. */
  subscriptionType: string | null;
  addedAt: string;
}

const ID_RE = /^acct_[0-9a-f]{16}$/;
const STAGING_PREFIX = '.staging-';

export function isClaudeAccountId(value: unknown): value is string {
  return typeof value === 'string' && ID_RE.test(value);
}

function parseRecord(id: string, raw: unknown): ClaudeAccountRecord | null {
  const r = (raw ?? {}) as Record<string, unknown>;
  const s = (k: string) => (typeof r[k] === 'string' && r[k] ? (r[k] as string) : null);
  const accountUuid = s('accountUuid');
  const organizationUuid = s('organizationUuid');
  const email = s('email');
  if (r.id !== id || !accountUuid || !organizationUuid || !email) return null;
  return {
    id,
    accountUuid,
    organizationUuid,
    email,
    displayName: s('displayName'),
    organizationName: s('organizationName'),
    organizationType: s('organizationType'),
    rateLimitTier: s('rateLimitTier'),
    subscriptionType: s('subscriptionType'),
    addedAt: s('addedAt') ?? new Date(0).toISOString(),
  };
}

export class ClaudeAccountVault {
  constructor(readonly root: string) {}

  /** Create the vault (0700) and drop sign-ins a restart abandoned half-way. */
  init(): void {
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.root, 0o700);
    for (const entry of fs.readdirSync(this.root)) {
      if (entry.startsWith(STAGING_PREFIX)) fs.rmSync(path.join(this.root, entry), { recursive: true, force: true });
    }
  }

  list(): ClaudeAccountRecord[] {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.root);
    } catch {
      return [];
    }
    const records: ClaudeAccountRecord[] = [];
    for (const id of entries) {
      if (!ID_RE.test(id)) continue;
      const record = this.get(id);
      if (record) records.push(record);
      else console.warn(`[ClaudeAccounts] ${id} has no readable account.json; ignored`);
    }
    return records.sort((a, b) => a.addedAt.localeCompare(b.addedAt) || a.email.localeCompare(b.email));
  }

  get(id: string): ClaudeAccountRecord | null {
    if (!ID_RE.test(id)) return null;
    try {
      return parseRecord(id, JSON.parse(fs.readFileSync(path.join(this.root, id, 'account.json'), 'utf8')));
    } catch {
      return null;
    }
  }

  location(id: string): ClaudeConfigLocation {
    if (!ID_RE.test(id)) throw new Error(`Not an account id: ${id}`);
    return configDirLocation(path.join(this.root, id, 'claude'));
  }

  readCredentials(id: string): Buffer | null {
    return readCredentialBytes(this.location(id));
  }

  writeCredentials(id: string, bytes: Buffer): void {
    writeCredentialBytes(this.location(id), bytes);
  }

  /**
   * Add an account. `configDir` is a staged config dir the CLI just signed in
   * to (moved into place, not copied — one credential, one place); without
   * one the account starts with an empty config dir the caller fills.
   */
  create(identity: ClaudeAccountIdentity, subscriptionType: string | null, configDir?: string): ClaudeAccountRecord {
    const id = `acct_${randomBytes(8).toString('hex')}`;
    const dir = path.join(this.root, id);
    fs.mkdirSync(dir, { mode: 0o700 });
    if (configDir) fs.renameSync(configDir, path.join(dir, 'claude'));
    else fs.mkdirSync(path.join(dir, 'claude'), { mode: 0o700 });
    fs.chmodSync(path.join(dir, 'claude'), 0o700);
    const record: ClaudeAccountRecord = { id, ...identity, subscriptionType, addedAt: new Date().toISOString() };
    this.writeRecord(record);
    return record;
  }

  /** Refresh what the vault says about who an account is (a renamed org, a plan change). */
  update(id: string, identity: ClaudeAccountIdentity, subscriptionType: string | null): ClaudeAccountRecord {
    const existing = this.get(id);
    if (!existing) throw new Error(`No account ${id}`);
    const next: ClaudeAccountRecord = { ...existing, ...identity, subscriptionType: subscriptionType ?? existing.subscriptionType };
    this.writeRecord(next);
    return next;
  }

  /** Swap an account's config dir for a freshly signed-in one (re-signing in to an account the pool already has). */
  replaceConfigDir(id: string, configDir: string): void {
    const target = this.location(id).configDir;
    const retired = `${target}.retired-${randomBytes(4).toString('hex')}`;
    if (fs.existsSync(target)) fs.renameSync(target, retired);
    fs.renameSync(configDir, target);
    fs.chmodSync(target, 0o700);
    fs.rmSync(retired, { recursive: true, force: true });
  }

  remove(id: string): void {
    if (!ID_RE.test(id)) return;
    fs.rmSync(path.join(this.root, id), { recursive: true, force: true });
  }

  /** A fresh config dir for a sign-in in progress; `discard` it unless it is adopted. */
  createStaging(): { root: string; location: ClaudeConfigLocation } {
    const root = path.join(this.root, `${STAGING_PREFIX}${randomBytes(8).toString('hex')}`);
    fs.mkdirSync(path.join(root, 'claude'), { recursive: true, mode: 0o700 });
    fs.chmodSync(root, 0o700);
    return { root, location: configDirLocation(path.join(root, 'claude')) };
  }

  discardStaging(root: string): void {
    if (path.dirname(root) !== this.root || !path.basename(root).startsWith(STAGING_PREFIX)) return;
    fs.rmSync(root, { recursive: true, force: true });
  }

  private writeRecord(record: ClaudeAccountRecord): void {
    writeFileAtomic(path.join(this.root, record.id, 'account.json'), `${JSON.stringify(record, null, 2)}\n`, 0o600);
  }
}
