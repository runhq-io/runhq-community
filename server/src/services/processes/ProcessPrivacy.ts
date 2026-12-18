/**
 * The machine's processes, as the process manager (GET /api/processes, POST /api/processes/:pid/kill) may show and
 * signal them. A private browser job's processes are its member's alone:
 * nobody else, an administrator included, lists them or signals them.
 *
 * A process is a private job's when
 *  - any of its uids (real, effective, saved, filesystem) is the job's own OS account (Isolate jobs: every workload of
 *    a job runs as its uid, `os_accounts`), whatever tree it re-parented to; or
 *  - it is, or descends from, the PTY of one of the job's terminals (its own pid tree, whatever uid it runs as).
 * A process whose ancestry cannot be read (it is gone, or `/proc` refuses it) is judged by what could be read: the
 * kill path re-reads the whole table at the moment it signals.
 *
 * Read from `/proc` (never `ps`: the image need not ship procps, and `ps` prints names, not uids).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

/** Clock ticks per second of `/proc/<pid>/stat` times (USER_HZ, fixed by the Linux ABI). */
const USER_HZ = 100;

export interface ProcRow {
  pid: number;
  ppid: number;
  /** Real, effective, saved and filesystem uid. */
  uids: number[];
  /** The `/proc/<pid>/stat` state letter. */
  state: string;
  /** Short name (`comm`). */
  comm: string;
  /** Full command line ('' for a kernel thread). */
  cmdline: string;
  /** user + system CPU time, in clock ticks. */
  cpuTicks: number;
  /** Start time, in clock ticks since boot. */
  startTicks: number;
  /** Resident set size, bytes. */
  rssBytes: number;
}

export interface ProcSource {
  /** Every process now (one consistent pass). */
  rows(): ProcRow[];
  /** Seconds since boot. */
  uptimeSeconds(): number;
  /** Total memory, bytes. */
  memTotalBytes(): number;
  /** The account name of a uid, when the machine has one. */
  userName(uid: number): string | null;
}

function readRow(pid: number): ProcRow | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    const comm = stat.slice(stat.indexOf('(') + 1, close);
    const f = stat.slice(close + 2).trim().split(/\s+/);
    // After the command: state [0], ppid [1], … utime [11], stime [12], … starttime [19].
    const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
    const uidLine = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)/m.exec(status);
    const rss = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
    let cmdline = '';
    try {
      cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0+$/, '').replace(/\0/g, ' ');
    } catch {
      cmdline = '';
    }
    return {
      pid,
      ppid: Number(f[1]),
      // Unreadable uids are no uid at all: never matched to anyone, so such a row is judged by its tree only.
      uids: uidLine ? uidLine.slice(1, 5).map(Number) : [],
      state: f[0] ?? '?',
      comm,
      cmdline,
      cpuTicks: Number(f[11]) + Number(f[12]),
      startTicks: Number(f[19]),
      rssBytes: rss ? Number(rss[1]) * 1024 : 0,
    };
  } catch {
    return null; // gone
  }
}

function passwdNames(): Map<number, string> {
  const out = new Map<number, string>();
  try {
    for (const line of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) {
      const [name, , uid] = line.split(':');
      if (name && uid && /^\d+$/.test(uid)) out.set(Number(uid), name);
    }
  } catch {
    // No passwd: uids are shown as numbers.
  }
  return out;
}

/** The live `/proc`. */
export function liveProcSource(): ProcSource {
  let names: Map<number, string> | null = null;
  return {
    rows() {
      let pids: number[] = [];
      try {
        pids = fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number);
      } catch {
        return [];
      }
      return pids.map(readRow).filter((r): r is ProcRow => r !== null);
    },
    uptimeSeconds() {
      return Number(fs.readFileSync('/proc/uptime', 'utf8').split(' ')[0]);
    },
    memTotalBytes() {
      const m = /^MemTotal:\s+(\d+)\s+kB/m.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
      return m ? Number(m[1]) * 1024 : 0;
    },
    userName(uid) {
      names ??= passwdNames();
      return names.get(uid) ?? null;
    },
  };
}

export interface ProcessPrivacyDeps {
  privacy: {
    hasPrivateJobs(): boolean;
    privateJobIds(): string[];
    canSee(userId: string | null | undefined, jobId: string): boolean;
    canStop(userId: string | null | undefined, jobId: string): boolean;
  };
  /** The job an OS uid runs for (PrincipalAccounts.byUid), when it is a job's account. */
  jobOfUid(uid: number): string | null;
  /** The pids that root a job's own process trees (its terminals' PTYs). */
  rootPidsOfJob(jobId: string): number[];
  source?: ProcSource;
}

export interface ProcessListing {
  pid: number;
  name: string;
  command: string;
  /** Lifetime CPU share, percent of one core (as `ps` reports %CPU). */
  cpu: number;
  /** Percent of the machine's memory. */
  memory: number;
  rss: number;
  user: string;
  status: string;
}

const STATES: Record<string, string> = { R: 'Running', S: 'Sleeping', Z: 'Zombie', T: 'Stopped', t: 'Stopped', D: 'Disk Sleep', I: 'Idle' };

export class ProcessPrivacy {
  private readonly source: ProcSource;

  constructor(private readonly deps: ProcessPrivacyDeps) {
    this.source = deps.source ?? liveProcSource();
  }

  /** pid → the private job it belongs to, for every process of `rows` that is one's. */
  privateOwners(rows: ProcRow[]): Map<number, string> {
    const out = new Map<number, string>();
    if (!this.deps.privacy.hasPrivateJobs()) return out;
    const privateJobs = new Set(this.deps.privacy.privateJobIds());
    // By uid: whatever tree the process sits in.
    for (const row of rows) {
      for (const uid of row.uids) {
        const job = this.deps.jobOfUid(uid);
        if (job && privateJobs.has(job)) {
          out.set(row.pid, job);
          break;
        }
      }
    }
    // By tree: each private job's terminal PTYs and everything under them.
    const children = new Map<number, number[]>();
    for (const row of rows) {
      const list = children.get(row.ppid);
      if (list) list.push(row.pid);
      else children.set(row.ppid, [row.pid]);
    }
    for (const job of privateJobs) {
      const stack = [...this.deps.rootPidsOfJob(job)];
      const seen = new Set<number>();
      while (stack.length) {
        const pid = stack.pop()!;
        if (seen.has(pid)) continue;
        seen.add(pid);
        if (!out.has(pid)) out.set(pid, job);
        for (const child of children.get(pid) ?? []) stack.push(child);
      }
    }
    return out;
  }

  /** The private job `pid` belongs to (read now), or null. */
  privateJobOfPid(pid: number): string | null {
    if (!this.deps.privacy.hasPrivateJobs()) return null;
    return this.privateOwners(this.source.rows()).get(pid) ?? null;
  }

  /**
   * May `userId` signal `pid` (the process manager's kill: stopping it, the safe direction)? A browser job's process:
   * anyone who may read the job (JobPrivacy.canStop).
   */
  mayTouch(userId: string | null | undefined, pid: number): boolean {
    const job = this.privateJobOfPid(pid);
    return !job || this.deps.privacy.canStop(userId, job);
  }

  /** Every process `userId` may see, busiest first. */
  list(userId: string | null | undefined): ProcessListing[] {
    const rows = this.source.rows();
    const owners = this.privateOwners(rows);
    const uptime = this.source.uptimeSeconds();
    const memTotal = this.source.memTotalBytes();
    const out: ProcessListing[] = [];
    for (const row of rows) {
      const job = owners.get(row.pid);
      if (job && !this.deps.privacy.canSee(userId, job)) continue;
      const elapsed = uptime - row.startTicks / USER_HZ;
      const command = row.cmdline || `[${row.comm}]`;
      const uid = row.uids[0];
      out.push({
        pid: row.pid,
        name: (row.cmdline ? path.basename(row.cmdline.split(' ')[0]!) : row.comm).replace(/[:[\]]/g, '') || row.comm,
        command,
        cpu: elapsed > 0 ? Math.round(((row.cpuTicks / USER_HZ / elapsed) * 100) * 10) / 10 : 0,
        memory: memTotal > 0 ? Math.round((row.rssBytes / memTotal) * 1000) / 10 : 0,
        rss: row.rssBytes,
        user: uid === undefined ? '?' : (this.source.userName(uid) ?? String(uid)),
        status: STATES[row.state] ?? 'Running',
      });
    }
    return out.sort((a, b) => b.cpu - a.cpu);
  }
}
