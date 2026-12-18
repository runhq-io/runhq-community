/**
 * The OS accounts principals run as.
 *
 * One uid per principal, allocated once and kept in `os_accounts` (never recycled: a recycled uid would hand a new job
 * ownership of an old one's files). Jobs from {@link JOB_UID_BASE}, members from {@link MEMBER_UID_BASE}; the service
 * account is fixed ({@link SERVICE_UID}), tools from {@link TOOL_UID_BASE}. Each account has a private primary group
 * (gid = uid) and no supplementary group in `/etc/group`: which groups a process holds is stated by the launch itself
 * (`setpriv --groups`, principalLaunch.ts) — the shared `runhq-work` for collaborative principals (it is what makes
 * project trees writable across them: setgid dirs, umask 007), none at all for a private browser job or a tool.
 *
 * The passwd/group entries are written here too (`groupadd`/`useradd`, idempotent) — they are not cosmetic: Node's
 * `os.userInfo()` throws for a uid without one (measured). On Fly `/etc` is an
 * overlay persisted on the volume; in the dev container it is not, so every boot re-syncs every account from the table
 * ({@link PrincipalAccounts.syncAll}).
 */
import { spawnSync } from 'node:child_process';
import type { Database } from 'better-sqlite3';
import { accountNameFor, principalKey, type Principal } from './Principal.js';

export const JOB_UID_BASE = 200_000;
export const MEMBER_UID_BASE = 100_000;
export const TOOL_UID_BASE = 300_000;
/** The fixed service account (`runhq-svc`, created in the image; created here too when the image predates it). */
export const SERVICE_UID = 1002;
/** The shared work group every principal belongs to (`runhq-work`, gid 1003 in the image). */
export const WORK_GROUP_NAME = 'runhq-work';
export const WORK_GROUP_GID = 1003;

export interface OsAccount {
  principal: Principal;
  uid: number;
  gid: number;
  name: string;
}

export interface AccountCommandRunner {
  /** Run a system command; resolves to its exit status (non-zero is a failure) and stderr. */
  run(command: string, args: string[]): { status: number; stderr: string };
}

const nodeRunner: AccountCommandRunner = {
  run(command, args) {
    const res = spawnSync(command, args, { stdio: ['ignore', 'ignore', 'pipe'], timeout: 15_000 });
    return { status: res.status ?? 1, stderr: res.stderr?.toString('utf8') ?? '' };
  },
};

export interface SystemAccountReader {
  /** The gid of a named group, or null when there is none. */
  gidOfGroup(name: string): number | null;
  /** Whether a passwd entry exists for the uid. */
  hasUser(uid: number): boolean;
}

const nodeReader: SystemAccountReader = {
  gidOfGroup(name) {
    const res = spawnSync('getent', ['group', name], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 });
    if (res.status !== 0) return null;
    const gid = Number(res.stdout.toString('utf8').trim().split(':')[2]);
    return Number.isInteger(gid) ? gid : null;
  },
  hasUser(uid) {
    const res = spawnSync('getent', ['passwd', String(uid)], { stdio: 'ignore', timeout: 5_000 });
    return res.status === 0;
  },
};

export class AccountSyncError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccountSyncError';
  }
}

export class PrincipalAccounts {
  private readonly runner: AccountCommandRunner;
  private readonly reader: SystemAccountReader;
  /** uids whose passwd entry this process has confirmed, so a launch costs no `getent`. */
  private readonly synced = new Set<number>();

  constructor(
    private readonly sqlite: Database,
    /** Where principal homes live; the passwd home of an account (`<homesDir>/<name>`). */
    private readonly homeOf: (account: Omit<OsAccount, 'name'> & { name: string }) => string,
    deps: { runner?: AccountCommandRunner; reader?: SystemAccountReader } = {},
  ) {
    this.runner = deps.runner ?? nodeRunner;
    this.reader = deps.reader ?? nodeReader;
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS os_accounts (
        principal TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        uid INTEGER NOT NULL UNIQUE,
        gid INTEGER NOT NULL,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
  }

  /** The gid of the shared work group on this host, or null when the image predates it (see `ensureWorkGroup`). */
  workGroupGid(): number | null {
    return this.reader.gidOfGroup(WORK_GROUP_NAME);
  }

  /**
   * Create the shared work group when the image did not (an older image, the dev container): `groupadd -g 1003`.
   * Returns the gid in use afterwards, or null when it cannot be had (the self-check then fails).
   */
  ensureWorkGroup(): number | null {
    const existing = this.workGroupGid();
    if (existing !== null) return existing;
    const res = this.runner.run('groupadd', ['-g', String(WORK_GROUP_GID), WORK_GROUP_NAME]);
    if (res.status !== 0) {
      console.error(`[PrincipalAccounts] could not create group ${WORK_GROUP_NAME}: ${res.stderr.trim()}`);
      return null;
    }
    return this.workGroupGid();
  }

  /** The account of a principal, allocated on first use. Its passwd entry is ensured before this returns. */
  forPrincipal(p: Principal): OsAccount {
    const key = principalKey(p);
    const row = this.sqlite.prepare('SELECT uid, gid, name FROM os_accounts WHERE principal = ?').get(key) as
      | { uid: number; gid: number; name: string }
      | undefined;
    const account: OsAccount = row ? { principal: p, ...row } : this.allocate(p);
    this.ensureEntry(account);
    return account;
  }

  /** The account a uid belongs to, if this server allocated it. */
  byUid(uid: number): OsAccount | null {
    const row = this.sqlite.prepare('SELECT principal, kind, uid, gid, name FROM os_accounts WHERE uid = ?').get(uid) as
      | { principal: string; kind: string; uid: number; gid: number; name: string }
      | undefined;
    if (!row) return null;
    return { principal: parseKey(row.principal), uid: row.uid, gid: row.gid, name: row.name };
  }

  /** Every job account this server allocated (the loopback guard protects the private ones'). */
  jobAccounts(): OsAccount[] {
    const rows = this.sqlite.prepare("SELECT principal, uid, gid, name FROM os_accounts WHERE kind = 'job'").all() as
      { principal: string; uid: number; gid: number; name: string }[];
    return rows.map((r) => ({ principal: parseKey(r.principal), uid: r.uid, gid: r.gid, name: r.name }));
  }

  /** Every account known, with its passwd entry (re)written: run at boot. */
  syncAll(): { total: number; failed: number } {
    const rows = this.sqlite.prepare('SELECT principal, uid, gid, name FROM os_accounts').all() as
      { principal: string; uid: number; gid: number; name: string }[];
    let failed = 0;
    for (const r of rows) {
      try {
        this.ensureEntry({ principal: parseKey(r.principal), uid: r.uid, gid: r.gid, name: r.name });
      } catch (err) {
        failed++;
        console.error(`[PrincipalAccounts] ${r.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { total: rows.length, failed };
  }

  private allocate(p: Principal): OsAccount {
    const tx = this.sqlite.transaction((): OsAccount => {
      let uid: number;
      if (p.kind === 'service') {
        uid = SERVICE_UID;
      } else {
        const base = p.kind === 'job' ? JOB_UID_BASE : p.kind === 'member' ? MEMBER_UID_BASE : TOOL_UID_BASE;
        const ceiling = base + 100_000;
        const max = this.sqlite
          .prepare('SELECT MAX(uid) AS m FROM os_accounts WHERE uid >= ? AND uid < ?')
          .get(base, ceiling) as { m: number | null };
        uid = (max.m ?? base - 1) + 1;
        if (uid >= ceiling) throw new AccountSyncError(`No ${p.kind} uids left (${base}–${ceiling})`);
      }
      const account: OsAccount = { principal: p, uid, gid: uid, name: accountNameFor(p, uid) };
      this.sqlite
        .prepare('INSERT INTO os_accounts (principal, kind, uid, gid, name, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(principalKey(p), p.kind, account.uid, account.gid, account.name, Date.now());
      return account;
    });
    return tx();
  }

  /**
   * The passwd and group entries of an account. `groupadd`/`useradd` are idempotent here: an entry that already
   * exists (status 9) is fine; anything else is an error, because `os.userInfo()` (Claude Code, most Node CLIs) needs
   * the entry and a launch without it must not happen. No `-G`: group membership is the launch's to state.
   */
  private ensureEntry(account: OsAccount): void {
    if (this.synced.has(account.uid)) return;
    if (this.reader.hasUser(account.uid)) {
      this.synced.add(account.uid);
      return;
    }
    const group = this.runner.run('groupadd', ['-g', String(account.gid), account.name]);
    if (group.status !== 0 && group.status !== 9) {
      throw new AccountSyncError(`groupadd ${account.name} failed: ${group.stderr.trim() || `status ${group.status}`}`);
    }
    const args = ['-M', '-u', String(account.uid), '-g', String(account.gid), '-d', this.homeOf(account), '-s', '/bin/bash'];
    const user = this.runner.run('useradd', [...args, account.name]);
    if (user.status !== 0 && user.status !== 9) {
      throw new AccountSyncError(`useradd ${account.name} failed: ${user.stderr.trim() || `status ${user.status}`}`);
    }
    if (!this.reader.hasUser(account.uid)) {
      throw new AccountSyncError(`useradd ${account.name} ran, but uid ${account.uid} still has no passwd entry`);
    }
    this.synced.add(account.uid);
  }
}

function parseKey(key: string): Principal {
  if (key === 'service') return { kind: 'service' };
  const idx = key.indexOf(':');
  const kind = key.slice(0, idx);
  const id = key.slice(idx + 1);
  if (kind === 'job' || kind === 'member' || kind === 'tool') return { kind, id };
  throw new AccountSyncError(`Unknown principal key ${key}`);
}
