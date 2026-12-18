/**
 * The root-process census, the second check behind the boot taint (bootTaint.ts).
 *
 * With Isolate jobs on, nothing job- or member-controlled runs as root: every workload drops to its principal's uid.
 * So a uid-0 process on the machine is one of:
 *
 *   - a kernel thread;
 *   - the server or one of its ancestors (its supervisor, the container's init);
 *   - a child the server started AFTER the switch was turned on (its housekeeping — a root git on a root-only repo,
 *     `useradd` — and the root part of the launch wrapper for the instant before it drops), or anything under one;
 *   - a process that was already there when the first server of this boot came up, before it launched anything (the
 *     machine's own daemons: the tunnel, the ssh daemon, the entrypoint's loops), or anything under one of those
 *     that is neither the init nor one of the server's ancestors (orphans are re-parented to those: they must be
 *     baseline themselves).
 *
 * Anything else is UNACCOUNTED for: a workload started while the switch was off (whatever it did with `RUNHQ_JOB_ID`),
 * a daemon it left behind re-parented to init, a pm2 app it started under the server's own pm2. The census does not
 * kill it (it may be an operator's); it withholds private browser jobs until the machine is restarted.
 *
 * Every rule is about the process TREE and start times, read from `/proc` (root sees every process even under
 * hidepid); nothing trusts a process's own name, environment or command line.
 */
import * as fs from 'node:fs';

/**
 * Clock ticks per second of `/proc/<pid>/stat` start times (the kernel's USER_HZ): 100 on every Linux ABI this runs
 * on (it is fixed by the ABI, not configurable; `getconf CLK_TCK`).
 */
export const USER_HZ = 100;
/** `/proc/<pid>/stat` flags: a kernel thread. */
const PF_KTHREAD = 0x00200000;

export interface ProcInfo {
  pid: number;
  ppid: number;
  /** Any of the real, effective, saved or filesystem uid is 0. */
  root: boolean;
  /** Start time in clock ticks since boot. */
  start: number;
  kernel: boolean;
  /** The command line, for the message only (never trusted). */
  cmd: string;
}

export interface ProcTable {
  pids(): number[];
  info(pid: number): ProcInfo | null;
  /** Clock ticks since boot, now. */
  nowTicks(): number;
}

/** The live `/proc`. */
export const liveProcTable: ProcTable = {
  pids() {
    try {
      return fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number);
    } catch {
      return [];
    }
  },
  info(pid) {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const f = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
      // After the command: state [0], ppid [1], … flags [6], … starttime [19].
      const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const uids = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(status);
      let cmd = '';
      try {
        cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0+$/, '').replace(/\0/g, ' ').slice(0, 120);
      } catch {
        cmd = '';
      }
      return {
        pid,
        ppid: Number(f[1]),
        root: !uids || uids.slice(1).some((u) => u === '0'),
        start: Number(f[19]),
        kernel: (Number(f[6]) & PF_KTHREAD) !== 0,
        cmd: cmd || stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')),
      };
    } catch {
      return null; // gone
    }
  },
  nowTicks() {
    return Math.floor(Number(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0]) * USER_HZ);
  },
};

/** A process's identity across pid reuse: `pid:start`. */
export function procKey(p: Pick<ProcInfo, 'pid' | 'start'>): string {
  return `${p.pid}:${p.start}`;
}

/** Every process present now, as `pid:start` (the boot's baseline is taken from this). */
export function snapshotProcesses(table: ProcTable = liveProcTable): string[] {
  const out: string[] = [];
  for (const pid of table.pids()) {
    const p = table.info(pid);
    if (p) out.push(procKey(p));
  }
  return out;
}

export interface CensusInput {
  table?: ProcTable;
  /** The server's own pid. */
  serverPid: number;
  /** When the switch was turned on (or the server came up with it on), in clock ticks since boot. */
  epochTicks: number;
  /** The boot's baseline (`pid:start`), or null when there is none (nothing is allowed by it). */
  baseline: ReadonlySet<string> | null;
  /** Only these pids are judged (tests: the processes the test made). Default: every process. */
  candidates?: readonly number[];
}

/** The uid-0 processes no rule above accounts for. */
export function unaccountedRootProcesses(input: CensusInput): ProcInfo[] {
  const table = input.table ?? liveProcTable;
  const cache = new Map<number, ProcInfo | null>();
  const info = (pid: number): ProcInfo | null => {
    if (!cache.has(pid)) cache.set(pid, table.info(pid));
    return cache.get(pid)!;
  };
  // The server and its ancestors (only those pids: never their other children).
  const ancestors = new Set<number>();
  for (let pid = input.serverPid, hops = 0; pid > 0 && hops < 64; hops++) {
    ancestors.add(pid);
    const p = info(pid);
    if (!p) break;
    pid = p.ppid;
  }
  const verdict = new Map<number, boolean>();
  const accounted = (p: ProcInfo, depth = 0): boolean => {
    const known = verdict.get(p.pid);
    if (known !== undefined) return known;
    let ok: boolean;
    if (p.kernel || !p.root || ancestors.has(p.pid) || input.baseline?.has(procKey(p))) ok = true;
    else if (depth > 64) ok = false;
    else {
      const parent = info(p.ppid);
      if (!parent || p.ppid <= 1 || (ancestors.has(p.ppid) && p.ppid !== input.serverPid)) ok = false; // orphans/siblings must be baseline
      else if (p.ppid === input.serverPid) ok = p.start > input.epochTicks; // the server's own, since the switch went on
      // A root child of a non-root process is a setuid escalation, never accounted for; pid reuse is caught by the times.
      else ok = parent.root && parent.start <= p.start && accounted(parent, depth + 1);
    }
    verdict.set(p.pid, ok);
    return ok;
  };
  const out: ProcInfo[] = [];
  for (const pid of input.candidates ?? table.pids()) {
    if (pid === input.serverPid) continue;
    const p = info(pid);
    if (p && p.root && !p.kernel && !accounted(p)) out.push(p);
  }
  return out;
}
