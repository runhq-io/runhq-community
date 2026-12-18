/**
 * File modes for isolated jobs.
 *
 * Two jobs: once when the switch is first turned on, the data dir and the owner's home are closed to everyone but
 * the server (root), their dotfiles included — measured before this: `server.db` was 0644 in a 0755 dir, readable
 * by any uid. And per project, lazily at its first isolated launch, the project tree (and the worktrees root) is
 * made group-shared: group `runhq-work`, setgid directories, group-writable files, so principals with different
 * uids keep editing, committing and installing in the same checkout.
 *
 * The modes are compatible with a root server (root ignores them), so turning the switch off needs no undo.
 *
 * Injectable I/O: the decisions are unit tested; the real effect is the root integration test.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';

function withNoFollowFd(p: string, fn: (fd: number) => void): void {
  const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    fn(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * `mkdir -p dir` where every directory it creates gets exactly `mode`; ones already there are left as they are.
 *
 * `mkdirSync`'s mode is masked by the process umask: under `umask 007` (what a coder's login shell has —
 * entrypoint.sh's /etc/profile.d/runhq-umask.sh — and so a server or test run started from one) a 0755 parent
 * comes out 0750 and a principal can no longer traverse to its own socket, HOME or tree. Isolation's modes are
 * decisions, so they are set on each directory made (on the fd, never through a link), not left to the umask.
 */
export function mkdirWithMode(dir: string, mode: number): void {
  const target = path.resolve(dir);
  const first = fs.mkdirSync(target, { recursive: true, mode });
  if (first === undefined) return;
  for (let p = target; ; p = path.dirname(p)) {
    withNoFollowFd(p, (fd) => fs.fchmodSync(fd, mode));
    if (p === first || p === path.dirname(p)) break;
  }
}

export interface ModesIo {
  exists(p: string): boolean;
  lstat(p: string): { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean; mode: number; uid: number; gid: number; nlink: number } | null;
  readdir(p: string): string[];
  chmod(p: string, mode: number): void;
  chown(p: string, uid: number, gid: number): void;
  mkdir(p: string, mode: number): void;
  /** rename(2): moves a directory entry itself, never what a link in it points at. */
  rename(from: string, to: string): void;
}

export const nodeModesIo: ModesIo = {
  exists: (p) => fs.existsSync(p),
  lstat: (p) => {
    try {
      return fs.lstatSync(p);
    } catch {
      return null;
    }
  },
  readdir: (p) => fs.readdirSync(p),
  // Never through a symlink: the final component is opened O_NOFOLLOW (ELOOP on a link) and the fd is changed, so
  // a link planted in a tree we walk cannot redirect a mode or owner change onto what it points at.
  chmod: (p, mode) => {
    const st = fs.lstatSync(p);
    if (st.isFile() || st.isDirectory()) withNoFollowFd(p, (fd) => fs.fchmodSync(fd, mode));
    else if (!st.isSymbolicLink()) fs.chmodSync(p, mode); // a socket, a fifo, a device: nothing to redirect through
  },
  chown: (p, uid, gid) => {
    const st = fs.lstatSync(p);
    if (st.isFile() || st.isDirectory()) withNoFollowFd(p, (fd) => fs.fchownSync(fd, uid, gid));
    else fs.lchownSync(p, uid, gid); // a link: the link itself (never its target); a socket or fifo: open() cannot
  },
  // Parents traversable (0755), only the leaf gets `mode`: `mkdirSync({ recursive, mode })` would give every
  // intermediate directory the leaf's 0700 too, and a principal could not reach its own HOME or socket.
  mkdir: (p, mode) => {
    mkdirWithMode(path.dirname(p), 0o755);
    fs.mkdirSync(p, { mode });
    withNoFollowFd(p, (fd) => fs.fchmodSync(fd, mode)); // the mkdir mode is umask-masked
  },
  rename: (from, to) => fs.renameSync(from, to),
};

/** The data dir entries that are NOT the server's alone (principals must reach into them). */
const DATA_DIR_SHARED_ENTRIES = new Set(['home', 'bin', 'tmp', 'coder-homes', 'principals', 'boot.d']);

/**
 * Data dir entries principals must TRAVERSE to reach a directory of their own inside (a private job's tree, a
 * principal's private /tmp), and must never list or write: root's, 0711, on every activation (a later one must not
 * close them to 0700 and lock each job out of its own tree).
 */
const DATA_DIR_TRAVERSE_ONLY_ENTRIES = new Set(['private-trees', 'principal-tmp']);

/** Owner dotfiles closed to other uids (directories 0700, files 0600). Everything else in HOME keeps its mode. */
export const HOME_PRIVATE_ENTRIES = [
  '.claude', '.codex', '.pm2', '.npm', '.cache', '.config', '.ssh', '.local', '.memory', '.claude-sessions', '.codex-sessions',
  '.claude.json', '.gitconfig', '.bash_history', '.npmrc', '.profile', '.bashrc',
];

/**
 * Close the data dir and the owner's home to other uids. Traverse-only (0711) on both — projects live beneath
 * `home`, the `runhq` CLI beneath `bin` — and 0700/0600 on every server-only entry.
 */
export function tightenDataDir(dataDir: string, ownerHome: string, io: ModesIo = nodeModesIo): string[] {
  const changed: string[] = [];
  const set = (p: string, mode: number): void => {
    const st = io.lstat(p);
    if (!st || st.isSymbolicLink()) return;
    if ((st.mode & 0o777) === mode) return;
    io.chmod(p, mode);
    changed.push(p);
  };
  set(dataDir, 0o711);
  for (const name of io.readdir(dataDir)) {
    if (DATA_DIR_SHARED_ENTRIES.has(name)) continue;
    const p = path.join(dataDir, name);
    const st = io.lstat(p);
    if (!st || st.isSymbolicLink()) continue;
    set(p, st.isDirectory() ? (DATA_DIR_TRAVERSE_ONLY_ENTRIES.has(name) ? 0o711 : 0o700) : 0o600);
  }
  const binDir = path.join(dataDir, 'bin');
  if (io.exists(binDir)) set(binDir, 0o755);
  if (io.exists(ownerHome)) {
    set(ownerHome, 0o711);
    for (const name of HOME_PRIVATE_ENTRIES) {
      const p = path.join(ownerHome, name);
      const st = io.lstat(p);
      if (!st || st.isSymbolicLink()) continue;
      set(p, st.isDirectory() ? 0o700 : 0o600);
    }
  }
  return changed;
}

/** Mode bits for a group-shared tree: setgid group-rwx directories, group-rw files (exec bits kept). */
export function sharedDirMode(mode: number): number {
  return (mode & 0o7777) | 0o2070;
}
export function sharedFileMode(mode: number): number {
  return (mode & 0o7777) | 0o060;
}

/**
 * Make `root` a group-shared tree for `gid`. Symlinks are left alone (lchown only re-groups the link itself).
 * Returns how many entries were touched; `maxEntries` bounds one call so a giant `node_modules` cannot stall a
 * launch — the next launch continues (the marker is only written when a walk completes).
 */
export function shareTree(root: string, gid: number, io: ModesIo = nodeModesIo, maxEntries = Number.POSITIVE_INFINITY): { touched: number; complete: boolean } {
  let touched = 0;
  const stack = [root];
  while (stack.length > 0) {
    if (touched >= maxEntries) return { touched, complete: false };
    const p = stack.pop()!;
    const st = io.lstat(p);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      if (st.gid !== gid) {
        io.chown(p, st.uid, gid);
        touched++;
      }
      continue;
    }
    const want = st.isDirectory() ? sharedDirMode(st.mode) : st.isFile() ? sharedFileMode(st.mode) : null;
    if (want === null) continue;
    let did = false;
    if (st.gid !== gid) {
      io.chown(p, st.uid, gid);
      did = true;
    }
    if ((st.mode & 0o7777) !== want) {
      io.chmod(p, want);
      did = true;
    }
    if (did) touched++;
    if (st.isDirectory()) {
      for (const name of io.readdir(p)) stack.push(path.join(p, name));
    }
  }
  return { touched, complete: true };
}

/**
 * A project tree shared for `gid`, once: group `gid` on everything, group read/write,
 * setgid on directories. Files made later inherit the group (setgid) and the mode (umask 007), so it never repeats;
 * a new worktree is a new root, shared at its first launch.
 *
 * Root walks a tree that jobs can write to (another root of the same project may already be shared, a job may have
 * a process in it): it must not be redirected by a link a job planted, nor by a directory swapped for a link while
 * the walk is under way. GNU `chgrp -R -P -h` and `chmod -R` walk with fts in physical mode, holding directory fds
 * (openat / fchownat / fchmodat): a link is changed itself or skipped, never followed, and a swapped directory is not
 * descended through. The walk is not ours to reimplement in Node, which has no openat.
 *
 * Done is recorded in `markerDir` (root's alone: a job cannot delete it to make root walk again), under a hash of
 * the tree's real path. False when the walk failed (it is tried again at the next launch).
 */
export function ensureSharedTree(root: string, gid: number, markerDir: string, run: (cmd: string, args: string[]) => void = runTool): boolean {
  const marker = path.join(markerDir, createHash('sha256').update(root).digest('hex'));
  if (fs.existsSync(marker)) return true;
  try {
    run('chgrp', ['-R', '-P', '-h', '--', String(gid), root]);
    // g+s on a file is harmless here (its group is runhq-work, which every principal already has); `X` keeps
    // non-executables non-executable.
    run('chmod', ['-R', 'g+rwXs', '--', root]);
  } catch {
    return false;
  }
  fs.mkdirSync(markerDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(marker, `${root}\n`, { mode: 0o600 });
  return true;
}

function runTool(cmd: string, args: string[]): void {
  execFileSync(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'], timeout: 15 * 60_000 });
}

/** Prefixes no project may live under, whatever the configured roots say: a second, explicit refusal. */
export const SYSTEM_PREFIXES = ['/etc', '/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/var', '/run', '/proc', '/sys', '/dev', '/boot', '/opt', '/app/server', '/app/packages', '/app/admin'];

export interface ProjectTreeRoots {
  /** Real paths (symlinks resolved) a project tree must sit STRICTLY under. */
  allowedUnder: readonly string[];
  /** Real paths a project tree may never be, contain, or sit under: the owner's HOME, the data dir. */
  protectedPaths: readonly string[];
}

const under = (p: string, root: string): boolean => p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/**
 * Whether a REAL path (already `realpathSync`'d by the caller) may be made group-shared for isolated jobs: an
 * allowlist, never a denylist. Strictly under a configured root (never a root itself), never the owner's HOME or the
 * data dir nor an ancestor or descendant of either, and never `/` or a system prefix even if a root were misconfigured
 * to admit one — a group-writable `/etc` is root for every job.
 */
export function projectTreeAllowed(real: string, roots: ProjectTreeRoots): { ok: true } | { ok: false; reason: string } {
  if (real === '/') return { ok: false, reason: 'the root of the filesystem' };
  if (!path.isAbsolute(real) || real !== path.normalize(real) || real.endsWith(path.sep)) return { ok: false, reason: `${real} is not an absolute, normalised path` };
  for (const prefix of SYSTEM_PREFIXES) {
    if (real === prefix || under(real, prefix)) return { ok: false, reason: `${real} is a system path` };
  }
  for (const protectedPath of roots.protectedPaths) {
    if (real === protectedPath) return { ok: false, reason: `${real} is the home or data directory itself` };
    if (under(protectedPath, real)) return { ok: false, reason: `${real} contains the home or data directory` };
  }
  // Strictly under a root: a root itself (the projects base, the worktrees root) is never shared — even where one
  // root lies inside another.
  if (roots.allowedUnder.includes(real)) return { ok: false, reason: `${real} is a project root itself, not a project` };
  if (!roots.allowedUnder.some((root) => under(real, root))) {
    return { ok: false, reason: `${real} is not inside a project root (${roots.allowedUnder.join(', ')})` };
  }
  return { ok: true };
}

/** Where {@link ensureOwnedDir} sets aside a directory it will not adopt: beside it, root's alone. */
export const QUARANTINE_DIR = '.runhq-quarantine';

/**
 * A directory a principal owns alone (its HOME, its tmp, its socket dir, a private tree): 0700, the principal's.
 *
 * Root NEVER adopts a directory that already exists with any other owner — root included. A
 * root-owned directory at that path was not necessarily made by the server: a job that ran as root while
 * Isolate jobs was off could have pre-planted it, with a hardlink to `remote-browser.key` inside, and re-owning it
 * (by path, by walk) would hand that inode to the principal. Such a directory is moved aside, whole, into a root-only
 * quarantine beside it (`rename(2)`: nothing in it is opened, followed or re-owned), and a fresh empty one is made.
 * Only a directory this call creates (`mkdir`, which fails on anything already there) is ever handed over.
 *
 * The parent must be root's and writable by nobody else, or a principal could swap the entry between our checks.
 */
export function ensureOwnedDir(dir: string, uid: number, gid: number, io: ModesIo = nodeModesIo): void {
  const st = io.lstat(dir);
  if (st && st.isDirectory() && !st.isSymbolicLink() && st.uid === uid && st.gid === gid) {
    if ((st.mode & 0o777) !== 0o700) io.chmod(dir, 0o700);
    return;
  }
  if (st) quarantine(dir, io);
  assertRootParent(dir, io);
  io.mkdir(dir, 0o700); // EEXIST if anything was re-planted meanwhile: refused, never adopted
  const fresh = io.lstat(dir);
  if (!fresh || !fresh.isDirectory() || fresh.isSymbolicLink() || fresh.uid !== 0) throw new Error(`${dir} is not the directory just made`);
  chownTree(dir, uid, gid, io);
  io.chmod(dir, 0o700);
}

/** Move `dir` (whatever it is) into the root-only quarantine beside it. */
function quarantine(dir: string, io: ModesIo): void {
  assertRootParent(dir, io);
  const q = path.join(path.dirname(dir), QUARANTINE_DIR);
  const qs = io.lstat(q);
  if (!qs) {
    io.mkdir(q, 0o700);
  } else if (!qs.isDirectory() || qs.isSymbolicLink() || qs.uid !== 0 || (qs.mode & 0o077) !== 0) {
    throw new Error(`${q} is not a root-only directory; refusing to set ${dir} aside there`);
  }
  const to = path.join(q, `${path.basename(dir)}.${Date.now()}.${randomBytes(4).toString('hex')}`);
  io.rename(dir, to);
}

/** The parent of a directory root hands over must be root's and closed to writes by anyone else (sticky or not). */
function assertRootParent(dir: string, io: ModesIo): void {
  const parent = path.dirname(dir);
  if (!io.exists(parent)) io.mkdir(parent, 0o755);
  const ps = io.lstat(parent);
  if (!ps || !ps.isDirectory() || ps.isSymbolicLink() || ps.uid !== 0 || (ps.mode & 0o022) !== 0) {
    throw new Error(`${parent} is not a root-owned directory closed to others; refusing to hand ${dir} to a principal there`);
  }
}

/**
 * Recursive chown that never follows a symlink (lchown on the link itself), and NEVER re-owns a regular file with
 * more than one link — whatever `fs.protected_hardlinks` says: the knob only stops links made while it is on, and a
 * link made before (while the switch was off, or the knob was) is a second name for one of root's files — a secret,
 * the database — that this walk would hand to the principal.
 */
export function chownTree(root: string, uid: number, gid: number, io: ModesIo = nodeModesIo): void {
  const stack = [root];
  while (stack.length > 0) {
    const p = stack.pop()!;
    const st = io.lstat(p);
    if (!st) continue;
    if (st.isFile() && st.nlink > 1) {
      throw new Error(`${p} has ${st.nlink} hard links; refusing to re-own it (it could be a second name for one of root's files).`);
    }
    if (st.uid !== uid || st.gid !== gid) io.chown(p, uid, gid);
    if (st.isDirectory() && !st.isSymbolicLink()) {
      for (const name of io.readdir(p)) stack.push(path.join(p, name));
    }
  }
}

/** The kernel refuses a hardlink to a file the caller does not own (`fs.protected_hardlinks=1`). Off ⟹ no guard. */
export function protectedHardlinks(): boolean {
  try {
    return fs.readFileSync('/proc/sys/fs/protected_hardlinks', 'utf8').trim() === '1';
  } catch {
    return false;
  }
}

/**
 * The paths a principal must traverse to reach the coder CLIs installed under the owner's HOME (`~/.claude/bin`,
 * `~/.local/bin`, `~/.npm-global/{bin,lib}`): `o+x` on each ancestor below HOME, `o+rx` on the directory itself
 * (and everything in it: the binaries, npm's package trees). Credentials next to them keep their 0600.
 */
export function exposeToolDirs(ownerHome: string, dirs: readonly string[], io: ModesIo = nodeModesIo): void {
  const home = path.resolve(ownerHome);
  for (const dir of dirs) {
    const resolved = path.resolve(dir);
    let real = resolved;
    try {
      real = fs.realpathSync(resolved);
    } catch {
      continue;
    }
    for (const candidate of new Set([resolved, real])) {
      if (!candidate.startsWith(home + path.sep)) continue;
      let cur = candidate;
      while (cur !== home && cur.length > home.length) {
        const st = io.lstat(cur);
        if (st && st.isDirectory() && !st.isSymbolicLink() && (st.mode & 0o001) === 0) io.chmod(cur, (st.mode & 0o7777) | 0o011);
        cur = path.dirname(cur);
      }
      openTree(candidate, io);
    }
  }
}

function openTree(root: string, io: ModesIo): void {
  const stack = [root];
  while (stack.length > 0) {
    const p = stack.pop()!;
    const st = io.lstat(p);
    if (!st || st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      if ((st.mode & 0o005) !== 0o005) io.chmod(p, (st.mode & 0o7777) | 0o055);
      for (const name of io.readdir(p)) stack.push(path.join(p, name));
    } else if (st.isFile() && (st.mode & 0o004) === 0) {
      io.chmod(p, (st.mode & 0o7777) | 0o044);
    }
  }
}
