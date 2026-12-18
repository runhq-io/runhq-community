/**
 * A point-in-time snapshot of the process tree, read from `/proc`.
 *
 * Several services need to answer "what is running under this PTY's shell?"
 * — is a coder alive in it, which `claude` process holds a terminal's
 * conversation, is the shell busy at all. Each of those used to walk `/proc`
 * on its own. One snapshot per question is the right unit: reading every
 * process's `stat` once and asking many things of the result is cheap
 * (hundreds of small files), while re-walking per session per field is not.
 *
 * Everything here is best-effort by nature — a process can exit between
 * `readdir` and `read` — so a vanished entry is skipped, never thrown on. Off
 * Linux (no `/proc`) the snapshot is simply empty.
 *
 * `procRoot` is injectable so a test can lay out a fake `/proc` on disk; the
 * parsing of `stat` is the part worth testing and it is the same either way.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

export interface ProcInfo {
  pid: number;
  ppid: number;
  /** The kernel's short name (`comm`), at most 15 characters. */
  comm: string;
  /**
   * The process start time in clock ticks since boot (`stat` field 22), as the
   * raw string. Together with the pid it identifies a process instance: a pid
   * is recycled, a pid + start time is not. The `claude` CLI records the same
   * value in its own session registry, which is how a registry entry is
   * matched to a live process rather than to whatever reused its pid.
   */
  starttime: string;
  /** NUL-split argv. Empty when unreadable (a kernel thread, a race). */
  argv: string[];
}

export interface ProcSnapshot {
  infoOf(pid: number): ProcInfo | undefined;
  childrenOf(pid: number): number[];
  /** Every process below `pid`, breadth-first — nearest descendants first. */
  descendantsOf(pid: number): ProcInfo[];
  /** The current working directory of a process, or null when unreadable. */
  cwdOf(pid: number): string | null;
  /**
   * The paths a process holds open (`/proc/<pid>/fd` targets), empty when
   * unreadable. Read on demand, never during the walk: it is one readlink per
   * descriptor, asked only of the few processes a caller cares about.
   */
  openFilesOf(pid: number): string[];
}

/** The targets of a process's open file descriptors — sockets and pipes included, as the kernel names them. */
function readOpenFiles(procRoot: string, pid: number): string[] {
  const dir = path.join(procRoot, String(pid), 'fd');
  let fds: string[];
  try {
    fds = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const fd of fds) {
    try {
      out.push(fs.readlinkSync(path.join(dir, fd)));
    } catch {
      // closed between readdir and readlink
    }
  }
  return out;
}

/** Field index of `starttime` in the space-split remainder after `comm`'s closing paren. */
const STARTTIME_INDEX_AFTER_COMM = 19;
/** Field index of `ppid` in the same remainder. */
const PPID_INDEX_AFTER_COMM = 1;

/**
 * Parse one `/proc/<pid>/stat` line. `comm` is parenthesised and may itself
 * contain spaces or `)`, so the fields are split AFTER the final `)`.
 */
export function parseProcStat(pid: number, stat: string): Omit<ProcInfo, 'argv'> | null {
  const open = stat.indexOf('(');
  const close = stat.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const comm = stat.slice(open + 1, close);
  const rest = stat.slice(close + 2).split(' ');
  const ppid = Number(rest[PPID_INDEX_AFTER_COMM]);
  const starttime = rest[STARTTIME_INDEX_AFTER_COMM];
  if (!Number.isInteger(ppid) || typeof starttime !== 'string' || starttime.length === 0) return null;
  return { pid, ppid, comm, starttime };
}

export function snapshotProcTree(procRoot: string = '/proc'): ProcSnapshot {
  const infos = new Map<number, ProcInfo>();
  const children = new Map<number, number[]>();

  let entries: string[] = [];
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    // No /proc (not Linux) — an empty tree, so every question answers "nothing".
  }

  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    let parsed: Omit<ProcInfo, 'argv'> | null;
    try {
      parsed = parseProcStat(pid, fs.readFileSync(path.join(procRoot, entry, 'stat'), 'utf8'));
    } catch {
      continue; // exited between readdir and read
    }
    if (!parsed) continue;
    let argv: string[] = [];
    try {
      const raw = fs.readFileSync(path.join(procRoot, entry, 'cmdline')).toString('utf8');
      argv = raw.split('\0').filter((part, index, all) => !(index === all.length - 1 && part === ''));
    } catch {
      // keep the tree edge even without a cmdline
    }
    infos.set(pid, { ...parsed, argv });
    const siblings = children.get(parsed.ppid);
    if (siblings) siblings.push(pid);
    else children.set(parsed.ppid, [pid]);
  }

  return {
    infoOf: (pid) => infos.get(pid),
    childrenOf: (pid) => [...(children.get(pid) ?? [])],
    descendantsOf(pid) {
      const out: ProcInfo[] = [];
      const queue = [...(children.get(pid) ?? [])];
      const seen = new Set<number>();
      while (queue.length) {
        const next = queue.shift()!;
        if (seen.has(next)) continue;
        seen.add(next);
        const info = infos.get(next);
        if (info) out.push(info);
        queue.push(...(children.get(next) ?? []));
      }
      return out;
    },
    cwdOf(pid) {
      try {
        return fs.readlinkSync(path.join(procRoot, String(pid), 'cwd'));
      } catch {
        return null;
      }
    },
    openFilesOf: (pid) => readOpenFiles(procRoot, pid),
  };
}

/**
 * The process tree below the given roots ONLY — read via each process's
 * `/proc/<pid>/task/<pid>/children` (Linux ≥ 3.5), so a probe over N shells
 * touches the shells and their descendants rather than every process on the
 * machine. On the dogfood box that is 162 of 314 processes and 16 ms vs 47 ms,
 * every 2 s, for as long as the server lives. Same interface as
 * {@link snapshotProcTree}; a root that has exited is simply absent, and a
 * kernel without children files falls back to the full tree.
 *
 * `onRead` is a test hook that sees every file the walk opens.
 */
export function snapshotProcSubtrees(roots: number[], procRoot: string = '/proc', onRead?: (file: string) => void): ProcSnapshot {
  const infos = new Map<number, ProcInfo>();
  const children = new Map<number, number[]>();
  const read = (file: string): string => { onRead?.(file); return fs.readFileSync(file, 'utf8'); };

  const readInfo = (pid: number): ProcInfo | null => {
    let parsed: Omit<ProcInfo, 'argv'> | null;
    try {
      parsed = parseProcStat(pid, read(path.join(procRoot, String(pid), 'stat')));
    } catch {
      return null; // exited between the parent's children list and this read
    }
    if (!parsed) return null;
    let argv: string[] = [];
    try {
      const raw = read(path.join(procRoot, String(pid), 'cmdline'));
      argv = raw.split('\0').filter((part, index, all) => !(index === all.length - 1 && part === ''));
    } catch {
      // keep the tree edge even without a cmdline
    }
    return { ...parsed, argv };
  };

  /** Direct children per the kernel's own list; null when this kernel has no such file. */
  const childrenListOf = (pid: number): number[] | null => {
    try {
      return read(path.join(procRoot, String(pid), 'task', String(pid), 'children')).trim().split(/\s+/).filter(Boolean).map(Number);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // The process itself is gone (ESRCH/ENOENT on the pid dir) vs. the
      // kernel not offering children files at all: the caller distinguishes
      // by whether the pid's stat was readable.
      return code === 'ENOENT' && !fs.existsSync(path.join(procRoot, String(pid), 'stat')) ? [] : null;
    }
  };

  const queue = [...roots];
  const seen = new Set<number>();
  while (queue.length) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const info = readInfo(pid);
    if (!info) continue;
    const kids = childrenListOf(pid);
    if (kids === null) return snapshotProcTree(procRoot); // no CONFIG_PROC_CHILDREN → whole tree, as before
    infos.set(pid, info);
    children.set(pid, kids);
    queue.push(...kids);
  }

  return {
    infoOf: (pid) => infos.get(pid),
    childrenOf: (pid) => [...(children.get(pid) ?? [])],
    descendantsOf(pid) {
      const out: ProcInfo[] = [];
      const queue = [...(children.get(pid) ?? [])];
      const seen = new Set<number>();
      while (queue.length) {
        const next = queue.shift()!;
        if (seen.has(next)) continue;
        seen.add(next);
        const info = infos.get(next);
        if (info) out.push(info);
        queue.push(...(children.get(next) ?? []));
      }
      return out;
    },
    cwdOf(pid) {
      try {
        return fs.readlinkSync(path.join(procRoot, String(pid), 'cwd'));
      } catch {
        return null;
      }
    },
    openFilesOf: (pid) => readOpenFiles(procRoot, pid),
  };
}

/** Whether a process with this pid and start time is still alive. */
export function processAlive(pid: number, starttime: string, procRoot: string = '/proc'): boolean {
  try {
    const parsed = parseProcStat(pid, fs.readFileSync(path.join(procRoot, String(pid), 'stat'), 'utf8'));
    return parsed?.starttime === starttime;
  } catch {
    return false;
  }
}
