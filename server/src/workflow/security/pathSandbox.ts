import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

/**
 * Open a file and re-verify the OPENED inode — the TOCTOU-safe way to touch a
 * path in the sandbox. `resolveSafePath`/`assertRealpathWithin` check the NAME,
 * but between that check and the fs op an untrusted PTY can swap `probe` →
 * `ln -s .env probe`, redirecting a name-based read/write. Opening first pins
 * the inode; we then resolve the fd's real path (`/proc/self/fd`, Linux — the
 * confined runtime) and re-run containment + the caller's deny check on THAT,
 * immune to any post-open swap. Off procfs we fall back to the pre-open checks.
 *
 * Callers pass non-truncating flags (e.g. `O_RDWR|O_CREAT`, never `w`) so a
 * denied symlink target isn't clobbered before the re-check; truncate AFTER.
 * The returned handle is the caller's to close.
 */
export async function openVerified(
  fullPath: string,
  flags: number | string,
  rootDir: string,
  verify?: (realPath: string) => void,
): Promise<fsp.FileHandle> {
  const fh = await fsp.open(fullPath, flags as never, 0o644);
  try {
    let real: string;
    try {
      real = await fsp.realpath(`/proc/self/fd/${fh.fd}`);
    } catch {
      return fh; // no procfs (non-Linux) — pre-open checks stand
    }
    // Compare the (canonical) fd realpath against the CANONICAL root — a root
    // reached through a symlinked component would otherwise never prefix-match
    // a canonical target and falsely deny.
    let root: string;
    try {
      root = await fsp.realpath(rootDir);
    } catch {
      root = path.resolve(rootDir);
    }
    if (real !== root && !real.startsWith(root + path.sep)) {
      throw new Error('Invalid path: outside project');
    }
    verify?.(real);
    return fh;
  } catch (err) {
    await fh.close();
    throw err;
  }
}

/**
 * Symlink-safe containment. Verifies the REAL (symlink-resolved) location of
 * `absPath` — or, when it doesn't exist yet (a to-be-created file), of its
 * deepest existing ancestor — stays inside `root`. Defeats the classic
 * `ln -s /elsewhere link; read link/secret` escape that a lexical
 * resolve/startsWith clamp misses because fs.* follows symlinks. Throws when
 * the real path escapes root. `root` is expected to already exist.
 */
export function assertRealpathWithin(root: string, absPath: string): void {
  let realRoot: string;
  try { realRoot = fs.realpathSync(root); } catch { throw new Error('pathSandbox: sandbox root does not exist'); }
  let probe = absPath;
  // Walk up to the deepest existing ancestor (the target may be a new file).
  // Use lstat (does NOT follow the final path component) rather than
  // fs.existsSync (which DOES follow symlinks) to decide "exists": a
  // DANGLING in-root symlink (target outside root, not yet created) must
  // count as "existing" here so `probe` stays ON the symlink leaf and
  // `fs.realpathSync` below throws — otherwise existsSync reports the
  // dangling leaf as absent, the walk climbs past it to its in-root parent,
  // realpath(parent) resolves inside root, and the caller's subsequent
  // fs.writeFile/appendFile follows the dangling symlink and creates a file
  // OUTSIDE root (a real write-escape, unlike the read case where a
  // dangling target just ENOENTs).
  const lexists = (p: string): boolean => {
    try { fs.lstatSync(p); return true; } catch { return false; }
  };
  for (let i = 0; i < 4096 && !lexists(probe); i++) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  let realProbe: string;
  try { realProbe = fs.realpathSync(probe); } catch { throw new Error('pathSandbox: cannot resolve path'); }
  if (realProbe !== realRoot && !realProbe.startsWith(realRoot + path.sep)) {
    throw new Error('pathSandbox: path escapes sandbox via symlink');
  }
}

export function resolveSafePath(sandboxRoot: string, userPath: string): string {
  if (userPath.includes('\x00')) throw new Error('pathSandbox: null byte in path');

  const root = path.resolve(sandboxRoot);

  // Normalize absolute paths that re-include the sandbox-root prefix —
  // strip the prefix and treat as relative. This is what the agent
  // semantically meant when it emitted `/app/data/home/project/foo.json`
  // for a sandbox rooted at `/app/data/home/project`. Pre-2026-05-20 we
  // rejected loudly to "teach the agent to use relative paths", but the
  // design agent kept emitting `node.data.path` with the prefix anyway and
  // the loud reject just made the executor agent fumble through several
  // failed retries. Stripping is safe:
  // the resulting tail still has to pass the ../ traversal guard below, so
  // a path like `/<root>/../escape.txt` is still rejected as
  // "resolves outside sandbox".
  let normalized = userPath;
  if (path.isAbsolute(userPath) && (userPath === root || userPath.startsWith(root + path.sep))) {
    normalized = userPath === root ? '' : userPath.slice(root.length + 1);
  }

  // Treat leading '/' (after the prefix-strip above) as relative-to-sandbox-root.
  const stripped = normalized.startsWith('/') ? normalized.slice(1) : normalized;
  const candidate = path.resolve(root, stripped);

  // Ensure candidate is the root itself or a strict descendant of root.
  const rel = path.relative(root, candidate);
  if (rel === '') {
    assertRealpathWithin(root, root);
    return root;
  }
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`pathSandbox: path "${userPath}" resolves outside sandbox`);
  }
  // Second layer: the lexical clamp above only rejects `..`-escapes; it
  // can't see that a component of `candidate` is a symlink whose REAL target
  // lives outside `root`. fs.readFile/writeFile/glob all follow symlinks, so
  // without this check an agent could `ln -s /elsewhere link` inside its own
  // sandbox and then read/write `link/secret` to escape. This throws unless
  // the real (symlink-resolved) location of `candidate` — or its deepest
  // existing ancestor, for not-yet-created files — stays inside `root`.
  assertRealpathWithin(root, candidate);
  return candidate;
}
