/**
 * Which filesystem paths a member may reach through the server's file routes (`/api/files/*`, `/api/agents/:id/files*`,
 * the project search) — one decision, made on the REAL path (every symlink resolved), for every route.
 *
 * The server runs as root, so whatever these routes open, they open as root: the routes' own permission flags
 * (`manage_agent`, `interact_agent`) say who may browse at all, and this says where. Two kinds of place are refused:
 *
 *  - **Server-private** (everyone, owners included): the data directory is the server's own — its database, the
 *    remote-browser key, the git credential secret, coder homes and principals' homes, terminal env and scrollback,
 *    uploads stored by other routes… — except the trees members work in (HOME, the project folders, agents' session
 *    directories). Deny by default: a file added to the data dir later is private until a member root contains it.
 *    The database is private wherever it lives. Kernel pseudo filesystems (`/proc`, `/sys`, …) are refused outright
 *    (`/proc/<pid>/environ` is any job's tokens), and so is anything that is not a regular file or a directory
 *    (a block device is the whole disk, the database included).
 *  - **A private job's** (services/privacy/JobPrivacy.ts): its worktree, its agent session directory, its coder home and
 *    principal home are its member's alone — readable by the team only while shared, writable by nobody else.
 *
 * A directory operation that would reach into such a place (a zip, a recursive delete, a rename, a search) is refused
 * as a whole, and the zip / search walkers check every entry they open.
 *
 * **Reach** — how much of the machine a view covers beyond those two refusals:
 *
 *  - `machine` (the owner, administrators): every other path. They run the workspace.
 *  - `work` (every other member): only the team's work — each project's folder and the job worktrees, where they sit
 *    under the project roots (the trees job isolation shares with members' own accounts) —
 *    and the agents' session directories. A folder above the work may be listed, showing only the way down to it.
 *    Without this a member holding Manage Agents wrote anywhere as root: `/etc/cron.d`, the server's own code,
 *    root's `.gitconfig` (root git runs it), and read root's coder sign-ins in HOME — root for anyone whose own
 *    terminal runs as their own uid.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { JobActAttempt } from '../privacy/JobPrivacy.js';
import { HOME_PRIVATE_ENTRIES, SYSTEM_PREFIXES } from '../principals/dataDirModes.js';

export type PathAccess = 'read' | 'write';

/** How much of the machine a view covers (see the file comment): the owner's and administrators', or a member's. */
export type PathReach = 'machine' | 'work';

export interface PathRefusal {
  status: 403;
  code: 'server_private' | 'job_private' | 'not_a_file' | 'outside_work' | 'work_root';
  error: string;
}

/** A place that is one private job's. */
export interface PrivateArea {
  root: string;
  jobId: string;
}

export interface PathAuthorityDeps {
  dataDir: string;
  /** Server-private files that may live outside the data dir (the database and its journal). */
  serverFiles: () => string[];
  /** The trees inside the data dir members work in: HOME, project folders, agents' session directories. */
  memberRoots: () => string[];
  /**
   * The trees a `work`-reach view covers: the team's work (already vetted: see {@link teamWorkRoots}) and the agents'
   * session directories.
   */
  workRoots: () => string[];
  /** Every private job's places. */
  privateAreas: () => PrivateArea[];
  privacy: { canSee(userId: string | null | undefined, jobId: string): boolean; canAct(userId: string | null | undefined, jobId: string, attempt?: JobActAttempt): boolean };
}

/** statfs magic numbers of kernel pseudo filesystems: their files are the kernel's (process environments, devices). */
const PSEUDO_FS = new Set<number>([
  0x9fa0, // proc
  0x62656572, // sysfs
  0x64626720, // debugfs
  0x74726163, // tracefs
  0x73636673, // securityfs
  0x27e0eb, // cgroup
  0x63677270, // cgroup2
  0xcafe4a11, // bpf
  0x62656570, // configfs
  0x1cd1, // devpts
  0xde5e81e4, // efivarfs
  0x6165676c, // pstore
  0x19800202, // mqueue
  0x65735543, // fusectl
  0x1373, // devfs
]);

const SERVER_PRIVATE: PathRefusal = { status: 403, code: 'server_private', error: 'This file belongs to the server itself, not to anyone’s work.' };
const JOB_PRIVATE: PathRefusal = { status: 403, code: 'job_private', error: 'This belongs to a teammate’s private browser job, so only they can open it.' };
const NOT_A_FILE: PathRefusal = { status: 403, code: 'not_a_file', error: 'Only files and folders can be opened here.' };
const WORK_ROOT: PathRefusal = { status: 403, code: 'work_root', error: 'A project folder or the worktrees folder itself cannot be deleted or moved here.' };
const OUTSIDE_WORK: PathRefusal = { status: 403, code: 'outside_work', error: 'Only the team’s project folders and worktrees can be opened here.' };

function within(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

/**
 * The path with every symlink resolved: the longest existing prefix is realpath'd and the rest (not created yet)
 * appended, so a file about to be written is judged where it will really land.
 */
export function canonicalPath(p: string): string {
  const abs = path.resolve(p);
  const rest: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = fs.realpathSync.native(cur);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Which of `candidates` (project folders, job worktrees, the worktrees root) are the team's work: the real path sits
 * under a project root (`allowedUnder`: the project base folder, the worktrees root), is not `/` nor a system path,
 * is not HOME or the data dir nor holds either, and is not inside one of root's own dotfile trees in HOME (its coder
 * sign-ins, `.gitconfig`, `.ssh`…). An allowlist, like the trees job isolation shares (dataDirModes.projectTreeAllowed):
 * a project folder set anywhere else is the owner's and administrators' to open, not every member's.
 */
export function teamWorkRoots(candidates: readonly (string | null | undefined)[], places: { allowedUnder: readonly string[]; homeDir: string; dataDir: string }): string[] {
  const allowedUnder = places.allowedUnder.map(canonicalOrSelf);
  const home = canonicalOrSelf(places.homeDir);
  const protectedPaths = [home, canonicalOrSelf(places.dataDir)];
  const homePrivate = HOME_PRIVATE_ENTRIES.map((name) => path.join(home, name));
  const out: string[] = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const real = canonicalOrSelf(candidate);
    if (real === path.parse(real).root) continue;
    if (SYSTEM_PREFIXES.some((prefix) => within(real, prefix))) continue;
    if (protectedPaths.some((p) => within(p, real))) continue;
    if (homePrivate.some((p) => within(real, p))) continue;
    if (!allowedUnder.some((root) => within(real, root))) continue;
    if (!out.includes(real)) out.push(real);
  }
  return out;
}

function canonicalOrSelf(p: string): string {
  try {
    return fs.realpathSync.native(path.resolve(p));
  } catch {
    return path.resolve(p);
  }
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function existingAncestor(p: string): string {
  let cur = p;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
  return cur;
}

/**
 * The places, resolved once (a request takes one view and asks it about every path it opens: a zip or a search asks
 * thousands of times).
 */
export class PathView {
  private readonly dataDir: string;
  private readonly serverFiles: string[];
  private readonly memberRoots: string[];
  private readonly areas: PrivateArea[];
  /** The trees a `work` view covers; null for a `machine` view. */
  private readonly workRoots: string[] | null;

  constructor(
    deps: PathAuthorityDeps,
    private readonly userId: string | null | undefined,
    private readonly privacy: PathAuthorityDeps['privacy'],
    reach: PathReach,
  ) {
    this.dataDir = canonicalOrSelf(deps.dataDir);
    this.serverFiles = deps.serverFiles().map(canonicalOrSelf);
    this.memberRoots = deps.memberRoots().map(canonicalOrSelf).filter((r) => within(r, this.dataDir) && r !== this.dataDir);
    this.areas = deps.privateAreas().map((a) => ({ root: canonicalOrSelf(a.root), jobId: a.jobId }));
    this.workRoots = reach === 'machine' ? null : deps.workRoots().map(canonicalOrSelf);
  }

  /** A `machine` view: nothing but the server-private and private-job refusals limits it. */
  get wholeMachine(): boolean {
    return this.workRoots === null;
  }

  /**
   * Whether a listing shows the entry at this REAL path: everything to a `machine` view; to a `work` view what lies in
   * the work or on the way down to it (a folder above it lists only the way there).
   */
  shows(real: string): boolean {
    if (!this.workRoots) return true;
    return this.workRoots.some((r) => within(real, r) || within(r, real));
  }

  /**
   * Null when the caller may `access` the path; the refusal otherwise. Judged on the real path; a path that does not
   * exist yet is judged where it would be created.
   */
  check(p: string, access: PathAccess): PathRefusal | null {
    return this.checkReal(canonicalPath(p), access);
  }

  /**
   * Like {@link check}, for an operation on a whole tree (zip, recursive delete, rename): also refused when anything
   * the caller may not reach lies beneath it (the data dir under `/`, a private worktree under HOME).
   */
  checkTree(p: string, access: PathAccess): PathRefusal | null {
    const real = canonicalPath(p);
    const own = this.checkReal(real, access);
    if (own) return own;
    if (real !== this.dataDir && within(this.dataDir, real)) return SERVER_PRIVATE;
    if (this.serverFiles.some((f) => within(f, real))) return SERVER_PRIVATE;
    if (this.areas.some((a) => within(a.root, real) && !this.allowed(a.jobId, access))) return JOB_PRIVATE;
    if (this.workRoots) {
      // A folder above the work holds more than the work.
      if (!this.workRoots.some((r) => within(real, r))) return OUTSIDE_WORK;
      // A whole project folder, every worktree at once: what a member's own account cannot remove either.
      if (access === 'write' && this.workRoots.includes(real)) return WORK_ROOT;
    }
    return null;
  }

  /**
   * Re-checks a file the caller already OPENED, by what the descriptor really points at (`/proc/self/fd`): a symlink
   * swapped in between the check and the open cannot redirect the read or write.
   */
  checkOpened(fd: number, access: PathAccess): PathRefusal | null {
    let real: string;
    try {
      real = fs.readlinkSync(`/proc/self/fd/${fd}`);
    } catch {
      return null; // no procfs (not Linux): the pre-open check stands
    }
    return this.checkReal(real, access);
  }

  private checkReal(real: string, access: PathAccess): PathRefusal | null {
    // Kernel pseudo filesystems, wherever they are mounted.
    try {
      const type = fs.statfsSync(existingAncestor(real)).type;
      if (PSEUDO_FS.has(Number(type))) return SERVER_PRIVATE;
    } catch {
      // statfs unavailable: the checks below still apply
    }
    // Only files and folders: a device is the disk under every other rule; a socket or fifo is a process.
    try {
      const st = fs.statSync(real);
      if (!st.isFile() && !st.isDirectory()) return NOT_A_FILE;
    } catch {
      // not there yet (a write, a mkdir)
    }
    if (this.serverFiles.includes(real)) return SERVER_PRIVATE;
    if (within(real, this.dataDir) && !this.memberRoots.some((r) => within(real, r))) return SERVER_PRIVATE;
    for (const area of this.areas) {
      if (within(real, area.root) && !this.allowed(area.jobId, access)) return JOB_PRIVATE;
    }
    if (this.workRoots && !this.workRoots.some((r) => within(real, r))) {
      // On the way down to the work: a folder that may be listed (filtered by `shows`), nothing else.
      const above = access === 'read' && this.workRoots.some((r) => within(r, real));
      if (!above || !isDirectory(real)) return OUTSIDE_WORK;
    }
    return null;
  }

  private allowed(jobId: string, access: PathAccess): boolean {
    return access === 'read' ? this.privacy.canSee(this.userId, jobId) : this.privacy.canAct(this.userId, jobId, 'act');
  }
}

export class PathAuthority {
  constructor(private readonly deps: PathAuthorityDeps) {}

  /**
   * The places as `userId` may reach them, resolved now. `reach` is the caller's to decide from the asker's role:
   * `machine` for the owner and administrators only.
   */
  for(userId: string | null | undefined, reach: PathReach): PathView {
    return new PathView(this.deps, userId, this.deps.privacy, reach);
  }
}

/**
 * The authority as the server wires it: HOME, the project base folder, every project's folder and the agents'
 * session directories are where members work; a private job's places are its worktree, its agent session directory
 * and its coder home. A `work` view covers the project folders, the worktrees root and the jobs' worktrees that sit
 * under the project roots (teamWorkRoots), and the session directories.
 */
export function createPathAuthority(deps: {
  dataDir: string;
  databasePath?: string | null;
  homeDir: string;
  projectBaseDir: () => string;
  projectFolders: () => (string | null | undefined)[];
  /** Where job worktrees are made (WorktreeManager.worktreeRootDir). */
  worktreeRoot: () => string;
  /** The live jobs' worktrees (a job may work in a tree outside the worktrees root). */
  jobWorktrees: () => (string | null | undefined)[];
  privateJobs: () => { jobId: string; channelId: string | null; worktreePath: string | null }[];
  privacy: PathAuthorityDeps['privacy'];
}): PathAuthority {
  const sessions = path.resolve(deps.dataDir, 'sessions');
  const coderHomes = path.resolve(deps.dataDir, 'coder-homes');
  return new PathAuthority({
    dataDir: deps.dataDir,
    serverFiles: () => (deps.databasePath && deps.databasePath !== ':memory:'
      ? [deps.databasePath, `${deps.databasePath}-wal`, `${deps.databasePath}-shm`, `${deps.databasePath}-journal`]
      : []),
    memberRoots: () => [deps.homeDir, deps.projectBaseDir(), sessions, ...deps.projectFolders().filter((f): f is string => !!f)],
    workRoots: () => {
      const worktreeRoot = deps.worktreeRoot();
      const team = teamWorkRoots([...deps.projectFolders(), worktreeRoot, ...deps.jobWorktrees()], {
        allowedUnder: [deps.projectBaseDir(), worktreeRoot],
        homeDir: deps.homeDir,
        dataDir: deps.dataDir,
      });
      return [...team, sessions];
    },
    privateAreas: () => deps.privateJobs().flatMap((j) => [
      ...(j.worktreePath ? [{ root: j.worktreePath, jobId: j.jobId }] : []),
      ...(j.channelId ? [{ root: path.join(sessions, j.channelId), jobId: j.jobId }, { root: path.join(coderHomes, j.channelId), jobId: j.jobId }] : []),
    ]),
    privacy: deps.privacy,
  });
}
