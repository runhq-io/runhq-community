/**
 * Keeps the Claude Code CLI's private temp root owned by the uid that runs it.
 *
 * The CLI keeps its per-session state under `<tmp>/claude-<uid>` and, since
 * 2.1.x, refuses to start when that directory is owned by anyone else:
 *
 *   Temp directory /tmp/claude-0 is owned by uid 101, expected 0. Refusing to
 *   use it — another user may have pre-created it.
 *
 * That check defends a multi-user /tmp against temp-squatting. A workspace
 * container is single-tenant and everything in it runs as root, so the only way
 * the ownership drifts is an agent inside the box chowning it — which happens,
 * because the CLI puts each session's SCRATCHPAD inside that same tree. An agent
 * that needs a throwaway service in its scratchpad reaches for the obvious
 * incantation, and the `-R` sweeps up the temp root along with its own data:
 *
 *   chown -R postgres "$SCRATCH" /tmp/claude-0   # postgres is uid 101 here
 *
 * One such command bricks EVERY Claude Code launch on the machine — the job
 * terminals, the live coders, the headless PR audits — until someone chowns it
 * back by hand, with an error that points at "another user" who does not exist.
 *
 * So we restore the invariant right before we launch the CLI. This is not
 * papering over the CLI's check: the check is right, and the directory is ours
 * by definition (it is keyed by our own uid, in a container we own). Nothing
 * else in the box has a claim on it.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';

export type ClaudeTempDirStatus =
  /** No uid concept on this platform (Windows) — nothing to enforce. */
  | 'unsupported'
  /** The CLI has not created its temp root yet; it will, and it will own it. */
  | 'absent'
  /** Already owned by us. The common case, one lstat(2). */
  | 'ok'
  /** Was foreign-owned; we chowned the tree back. */
  | 'repaired'
  /** Foreign-owned and we could not fix it (not root, or a symlinked root). */
  | 'unrepairable';

export interface ClaudeTempDirDeps {
  env?: NodeJS.ProcessEnv;
  /** Absent on platforms without uids; `undefined` (not a throwing fn) there. */
  getuid?: (() => number) | undefined;
  getgid?: (() => number) | undefined;
  /** Reported owner of a path, not following symlinks. Seam for tests. */
  readOwnerUid?: (p: string) => number;
  /** chown(2) that never follows symlinks. Seam for tests. */
  chown?: (p: string, uid: number, gid: number) => void;
  /** Called once with the temp root when a repair is performed. */
  onRepair?: (dir: string) => void;
  log?: (msg: string) => void;
}

/**
 * Where the CLI keeps its temp state, resolved the way the CLI resolves it:
 * `CLAUDE_CODE_TMPDIR`, else the OS temp dir (which is `TMPDIR` when set —
 * RunHQ workspaces point that at the data volume, see server/entrypoint.sh).
 *
 * Returns null when the platform has no uid to key the directory on.
 */
export function claudeTempDirPath(deps: ClaudeTempDirDeps = {}): string | null {
  const getuid = 'getuid' in deps ? deps.getuid : process.getuid?.bind(process);
  if (!getuid) return null;
  const env = deps.env ?? process.env;
  const base = env.CLAUDE_CODE_TMPDIR || env.TMPDIR || os.tmpdir();
  return path.join(base, `claude-${getuid()}`);
}

/**
 * Recursive chown that never follows a symlink: `lchown` on the link itself,
 * and `Dirent.isDirectory()` is false for links, so a link planted in the tree
 * can never steer us onto a file outside it.
 */
function chownTree(
  target: string,
  uid: number,
  gid: number,
  chown: (p: string, uid: number, gid: number) => void,
): void {
  chown(target, uid, gid);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(target, { withFileTypes: true });
  } catch {
    return; // Not a directory, or vanished mid-walk. Either way, nothing below.
  }
  for (const entry of entries) {
    const child = path.join(target, entry.name);
    if (entry.isDirectory()) chownTree(child, uid, gid, chown);
    else chown(child, uid, gid);
  }
}

/**
 * Ensure `<tmp>/claude-<uid>` is owned by the current uid, chowning the tree
 * back if it is not. Idempotent, synchronous, and one lstat(2) when healthy —
 * cheap enough to call on every path that launches the CLI.
 *
 * Never throws: a temp dir we cannot repair is the CLI's problem to report, and
 * its message is far more useful to the user than a crash in our launcher.
 */
export function ensureClaudeTempDirOwnership(deps: ClaudeTempDirDeps = {}): ClaudeTempDirStatus {
  const getuid = 'getuid' in deps ? deps.getuid : process.getuid?.bind(process);
  const getgid = 'getgid' in deps ? deps.getgid : process.getgid?.bind(process);
  const dir = claudeTempDirPath(deps);
  if (!dir || !getuid || !getgid) return 'unsupported';

  const log = deps.log ?? ((msg: string) => console.warn(msg));
  const readOwnerUid = deps.readOwnerUid ?? ((p: string) => fs.lstatSync(p).uid);
  const chown = deps.chown ?? ((p: string, uid: number, gid: number) => fs.lchownSync(p, uid, gid));

  const uid = getuid();
  const gid = getgid();

  let owner: number;
  try {
    owner = readOwnerUid(dir);
  } catch {
    return 'absent';
  }
  if (owner === uid) return 'ok';

  // A symlinked temp root is the shape the CLI's check actually defends against
  // — chowning it would only hand the attacker the target. Leave it and let the
  // CLI refuse; a human needs to look at this one.
  try {
    if (fs.lstatSync(dir).isSymbolicLink()) {
      log(`[ClaudeTempDir] ${dir} is a symlink owned by uid ${owner} — refusing to repair it; Claude Code will not start until it is removed.`);
      return 'unrepairable';
    }
  } catch {
    return 'absent';
  }

  try {
    chownTree(dir, uid, gid, chown);
  } catch (err) {
    log(`[ClaudeTempDir] ${dir} is owned by uid ${owner} (we are ${uid}) and could not be repaired: ${err instanceof Error ? err.message : String(err)}. Claude Code will refuse to start until it is chowned back.`);
    return 'unrepairable';
  }

  log(`[ClaudeTempDir] ${dir} had been taken over by uid ${owner}; chowned it back to ${uid}:${gid}. Something in this workspace ran a recursive chown over Claude Code's temp root (its session scratchpads live there) — Claude Code refuses to start when it does not own that directory.`);
  deps.onRepair?.(dir);
  return 'repaired';
}
