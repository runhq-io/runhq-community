/**
 * Where the `claude` CLI keeps its conversation transcripts, and how to address
 * one.
 *
 * Claude Code persists every session as newline-delimited JSON at
 *
 *   <home>/.claude/projects/<slug(cwd)>/<sessionId>.jsonl
 *
 * That file is the single source of truth a conversation is resumed from —
 * `claude --resume <sessionId>` reads it whether the process that writes next is
 * a PTY (terminal tab) or our stream-json subprocess (chat tab). It is what
 * makes a conversation survive a hop between surfaces or devices.
 *
 * The slug is produced by the CLI as `cwd.replace(/[^a-zA-Z0-9]/g, '-')`
 * (verified against claude 2.1.252 with a path containing `/`, `.`, `_` and a
 * space). It is deliberately **lossy** — `/a/b.c` and `/a/b-c` slug identically
 * — so a path alone never proves a transcript belongs to a cwd. Callers verify
 * the record-level `cwd` field before trusting a transcript; see
 * `transcriptRecords.ts`.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * The working directory as the CLI will see it — the RESOLVED path. The CLI
 * names a conversation's folder after the directory the OS reports, which
 * follows symlinks: `claude` started in `/root/worktrees/x` on a workspace
 * where `/root → /app/data/home` files its transcript under
 * `-app-data-home-worktrees-x`, and stamps `/app/data/home/worktrees/x` into
 * every record as the conversation's `cwd`.
 *
 * So a directory reached by two names is ONE directory to the CLI, and it has
 * to be one to us: the transcript address (below), the session manager's
 * ownership lock and the catalog's declared-cwd check all go through here. A
 * caller that passes whichever name it holds — the job row's, the terminal's
 * spawn path, the process's `/proc` cwd — still lands on the same conversation.
 *
 * Falls back to the input when the directory does not exist yet: a path we
 * cannot resolve is still better than throwing, and the CLI would create it
 * under that name anyway. That is the one way two names can still diverge —
 * a directory deleted under a live session answers by its raw name until the
 * session is closed — and nothing is delivered to a deleted worktree.
 */
export function canonicalizeCwd(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

/**
 * The CLI's directory name for a working directory — derived, as the CLI
 * derives it, from the RESOLVED path. Lossy by design — see the module doc.
 */
export function projectSlug(cwd: string): string {
  return slugOfNamedCwd(canonicalizeCwd(cwd));
}

/**
 * The slug of a working directory exactly as the CLI named it, unresolved —
 * for a CLI that runs in a sandbox, whose name for the directory (its bind
 * path) is not what resolving that name on the host would give.
 */
export function slugOfNamedCwd(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

/** Root of the CLI's per-project transcript storage. */
export function projectsRoot(homeDir: string = os.homedir()): string {
  return path.join(homeDir, '.claude', 'projects');
}

/** Directory holding every transcript for `cwd`. */
export function transcriptDir(cwd: string, homeDir: string = os.homedir()): string {
  return path.join(projectsRoot(homeDir), projectSlug(cwd));
}

/** Absolute path of one session's transcript. */
export function transcriptPath(cwd: string, sessionId: string, homeDir: string = os.homedir()): string {
  return path.join(transcriptDir(cwd, homeDir), `${sessionId}.jsonl`);
}

/**
 * A session id is a UUID minted by the CLI (or by us via `--session-id`). We
 * only ever interpolate it into a filesystem path, so anything that is not a
 * plain UUID is rejected outright rather than sanitised — there is no valid
 * session id that needs escaping.
 */
const SESSION_ID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export function isValidSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_RE.test(value);
}

/** `foo.jsonl` → `foo`, for files whose stem is a valid session id. */
export function sessionIdFromFilename(filename: string): string | null {
  if (!filename.endsWith('.jsonl')) return null;
  const stem = filename.slice(0, -'.jsonl'.length);
  return isValidSessionId(stem) ? stem : null;
}
