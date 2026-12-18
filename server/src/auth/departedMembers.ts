/**
 * Members who left the workspace lose their sessions on this server.
 *
 * Workspace session tokens are verified offline (CloudAuth) and live up to 24 hours, so removing someone from the
 * workspace on the BE did not reach a token this server already accepts. The member directory (UserIdentityService,
 * read every few minutes) is how this server learns who is a member: anyone in the last directory it saw who is not in
 * the one just read has left, and every session of theirs issued until now is refused here — by the very mechanism a
 * "sign out of all devices" uses (WorkspaceNetworkPolicy.signedOut, its open sockets closed by NetworkSessionRegistry).
 * A session issued after that (they were invited back) is theirs again.
 *
 * Who counts as having been a member is not only the last directory read: it is also everyone this server's own
 * persisted state names as one (`knownMembers`: the member/role table, the owners of connected browsers and of private
 * jobs). So a member who joined and was removed between two reads, or was removed before this server's first read
 * ever (no saved directory yet), is revoked at the next read all the same — never taken as the baseline. The last
 * directory and who was already revoked are persisted, so a member removed while this server was stopped is noticed
 * at its first read after the restart, and nobody is revoked twice; the cutoffs themselves persist with the network
 * policy.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AccessPolicy } from './accessPolicy.js';

export interface DepartedMemberSessionsOptions {
  /** Where the last directory is kept; null keeps it in memory only. */
  filePath: string | null;
  policy: Pick<AccessPolicy, 'revokeMembers'>;
  /** Everyone this server's persisted state names as a member (read at every directory read). */
  knownMembers?: () => Iterable<string>;
  now?: () => number;
}

export class DepartedMemberSessions {
  private last: Set<string> | null;
  /** Revoked already and not back since (never revoked twice: a second cutoff would refuse a session issued between). */
  private revoked: Set<string>;
  private readonly now: () => number;

  constructor(private readonly options: DepartedMemberSessionsOptions) {
    this.now = options.now ?? Date.now;
    const saved = this.load();
    this.last = saved?.members ?? null;
    this.revoked = saved?.revoked ?? new Set();
  }

  /**
   * The member directory as it was just read — successfully (an empty one included: nobody is a member). Returns who
   * left since the last one, whose sessions are now refused.
   */
  onDirectory(members: ReadonlySet<string>): string[] {
    const known = new Set<string>([...(this.last ?? []), ...(this.options.knownMembers?.() ?? [])]);
    for (const id of members) this.revoked.delete(id); // back (invited again): a later removal revokes them anew
    const departed = [...known].filter((id) => !members.has(id) && !this.revoked.has(id));
    if (departed.length > 0) {
      this.options.policy.revokeMembers(departed, this.now());
      for (const id of departed) this.revoked.add(id);
      console.log(`[members] ${departed.length} member(s) left the workspace: their sessions on this server are signed out`);
    }
    this.last = new Set(members);
    this.persist();
    return departed;
  }

  private load(): { members: Set<string>; revoked: Set<string> } | null {
    const file = this.options.filePath;
    if (!file) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { v?: number; members?: unknown; revoked?: unknown };
      if ((parsed?.v !== 1 && parsed?.v !== 2) || !Array.isArray(parsed.members)) return null;
      const ids = (list: unknown) => new Set(Array.isArray(list) ? list.filter((m): m is string => typeof m === 'string') : []);
      return { members: ids(parsed.members), revoked: ids(parsed.revoked) };
    } catch {
      return null; // never read yet (or unreadable): knownMembers is the baseline
    }
  }

  /** Write-then-rename, so a crash mid-write leaves the previous file intact. */
  private persist(): void {
    const file = this.options.filePath;
    if (!file || !this.last) return;
    const staging = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}-${randomBytes(6).toString('hex')}`);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(staging, JSON.stringify({ v: 2, members: [...this.last], revoked: [...this.revoked] }), { mode: 0o600, flag: 'wx' });
      fs.renameSync(staging, file);
    } catch (err) {
      try { fs.rmSync(staging, { force: true }); } catch { /* best-effort */ }
      console.error(`[members] could not persist ${file}:`, err instanceof Error ? err.message : err);
    }
  }
}

/**
 * Everyone this server's own persisted state names as a member of `serverId`: role holders (`user_roles`), owners of
 * connected browsers (`remote_browsers`) and of private browser jobs (`job_privacy`). Tables absent (an older or test
 * database) contribute nothing.
 */
export function persistedMemberIds(sqlite: import('better-sqlite3').Database, serverId: string): Set<string> {
  const ids = new Set<string>();
  const read = (sql: string, ...args: unknown[]) => {
    try {
      for (const row of sqlite.prepare(sql).all(...args) as { id: string | null }[]) if (row.id) ids.add(row.id);
    } catch {
      // The table does not exist here.
    }
  };
  read('SELECT DISTINCT user_id AS id FROM user_roles WHERE server_id = ?', serverId);
  read('SELECT DISTINCT owner_user_id AS id FROM remote_browsers WHERE server_id = ?', serverId);
  read('SELECT DISTINCT user_id AS id FROM job_privacy');
  return ids;
}
