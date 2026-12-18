/**
 * "Something job- or member-controlled ran unisolated on this machine since it booted".
 *
 * While Isolate jobs is off, every workload runs as root. A root workload can leave the machine in a state no later
 * check can undo or even see: a process that dropped `RUNHQ_JOB_ID` (so the job census misses it), a backdoor in a
 * file root runs later, a mount, a ptrace. Turning the switch back on does not undo any of that; only a restart of the
 * machine does. So private browser jobs are offered only on a boot where nothing ran unisolated — and this records
 * when something did.
 *
 * The record is root-only (`/run/runhq-isolation`, 0700, file 0600) and stamped with the BOOT IDENTITY: the kernel's
 * boot id plus the start time of pid 1 in our pid namespace (a container restart starts a new pid 1 even on the same
 * kernel). A record of another boot is stale and ignored, so a restart clears it whatever filesystem holds it (on a
 * tmpfs /run the file is gone anyway). It is written BEFORE the launch it records, so the workload never runs on an
 * unrecorded boot, and kept in memory too: a root workload deleting the file does not untaint this process.
 *
 * The record is also the place of the boot's process BASELINE (rootCensus.ts): the root processes present when the
 * first server of this boot came up, before it launched anything.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

export const DEFAULT_TAINT_DIR = '/run/runhq-isolation';

/** The taint dir this process uses: the configured one (RUNHQ_ISOLATION_RUN_DIR), else DEFAULT_TAINT_DIR. */
export function taintDirOf(configured: string | undefined): string {
  return configured || process.env.RUNHQ_ISOLATION_RUN_DIR || DEFAULT_TAINT_DIR;
}
/** The taint record's file name in the taint dir. The boot-hooks runner (server/boot-hooks.sh) writes it too. */
export const TAINT_FILE = 'unisolated';
/** The boot's process baseline (rootCensus.ts), same dir. */
export const BASELINE_FILE = 'baseline';
const HEADER = 'runhq-taint v1';
const BASELINE_HEADER = 'runhq-baseline v1';
/** Reasons kept in memory (the first ones say what happened; the rest are more of the same). */
const MAX_REASONS = 20;

export interface TaintState {
  /** When the first unisolated launch of this boot was recorded (ms since the epoch). */
  since: number;
  /** What ran (one line each, the first few). */
  reasons: string[];
  /** The record exists but cannot be trusted (not root's, a link, unreadable): treated as tainted. */
  untrustworthy?: boolean;
}

/**
 * The boot identity: `<kernel boot id>:<start time of pid 1, in clock ticks since boot>`. Changes on every reboot of
 * the kernel and on every restart of a container (a new pid 1). `/proc/1/stat` holds the command name in parentheses
 * (which may contain spaces): the fields are counted after the LAST `)`.
 */
export function bootIdentity(read: (p: string) => string = (p) => fs.readFileSync(p, 'utf8')): string {
  const bootId = read('/proc/sys/kernel/random/boot_id').trim();
  const stat = read('/proc/1/stat');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
  // After the command: state (field 3) is index 0, so starttime (field 22) is index 19.
  const start = fields[19];
  if (!bootId || !start || !/^\d+$/.test(start)) throw new Error('cannot read the boot identity from /proc');
  return `${bootId}:${start}`;
}

export class BootTaint {
  private memo: TaintState | null = null;
  private identityCache: string | null = null;
  /** The record could not be written once (a read-only /run, no root): kept in memory only from then on, logged once. */
  private writeFailed = false;

  constructor(
    /**
     * Where the record lives: always chosen by the caller (the server passes `taintDirOf(config.isolationRunDir)`),
     * never defaulted here, so nothing builds a record of the MACHINE's boot (`/run/runhq-isolation`) by accident.
     */
    readonly dir: string,
    private readonly identity: () => string = bootIdentity,
    private readonly log: (msg: string) => void = (m) => console.warn(m),
  ) {}

  private bootId(): string {
    this.identityCache ??= this.identity();
    return this.identityCache;
  }

  /**
   * The root-only directory the records live in, made if missing. Null when something else is at that path (not a
   * directory of root's, closed to others): nothing is written there, and {@link read} says the record is untrustworthy.
   */
  private ensureDir(): string | null {
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    } catch {
      // read-only parent: lstat below says what is there
    }
    const st = lstatOrNull(this.dir);
    if (!st || !st.isDirectory() || st.isSymbolicLink() || st.uid !== (process.getuid?.() ?? 0)) return null;
    if ((st.mode & 0o077) !== 0) {
      try {
        fs.chmodSync(this.dir, 0o700);
      } catch {
        return null;
      }
    }
    return this.dir;
  }

  /**
   * Record that something job- or member-controlled is about to run unisolated. Call it BEFORE the launch. Never
   * throws: a record that cannot be written stays in memory (this process is tainted), and is logged.
   */
  record(reason: string): void {
    const line = reason.replace(/[\r\n]+/g, ' ').slice(0, 200);
    if (this.memo) {
      if (this.memo.reasons.length < MAX_REASONS && !this.memo.reasons.includes(line)) this.memo.reasons.push(line);
      // Already on disk for this boot: one lstat, rewritten only if someone removed it.
      if (this.writeFailed || lstatOrNull(path.join(this.dir, TAINT_FILE))) return;
    } else {
      this.memo = { since: Date.now(), reasons: [line] };
    }
    try {
      const dir = this.ensureDir();
      if (!dir) throw new Error(`${this.dir} is not a root-only directory`);
      const file = path.join(dir, TAINT_FILE);
      const current = this.readFile(file);
      if (current && !current.untrustworthy) return; // this boot is recorded already
      fs.rmSync(file, { force: true }); // a stale (another boot's) or broken record: unlinked, never followed
      const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
      try {
        fs.writeSync(fd, `${HEADER} ${this.bootId()}\n${this.memo.since} ${line}\n`);
        fs.fchmodSync(fd, 0o600);
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      this.writeFailed = true;
      this.log(`[isolation] could not write the unisolated-launch record (kept in memory): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Parse a taint file: this boot's record, null (none, or another boot's), or untrustworthy. */
  private readFile(file: string): TaintState | null {
    const st = lstatOrNull(file);
    if (!st) return null;
    if (!st.isFile() || st.uid !== (process.getuid?.() ?? 0) || (st.mode & 0o077) !== 0) return { since: 0, reasons: [`${file} is not a root-only file`], untrustworthy: true };
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      return { since: 0, reasons: [`${file} cannot be read: ${err instanceof Error ? err.message : String(err)}`], untrustworthy: true };
    }
    const [head, ...rest] = text.split('\n');
    if (!head.startsWith(`${HEADER} `)) return { since: 0, reasons: [`${file} is not a taint record`], untrustworthy: true };
    if (head.slice(HEADER.length + 1).trim() !== this.bootId()) return null; // another boot's: a restart cleared it
    const lines = rest.filter(Boolean);
    const since = Number(lines[0]?.split(' ')[0]) || 0;
    return { since, reasons: lines.map((l) => l.replace(/^\d+ /, '')).slice(0, MAX_REASONS) };
  }

  /**
   * This boot's taint, or null when nothing ran unisolated since the machine (or container) started. In memory OR on
   * disk; a record that cannot be trusted (another owner, a link, unreadable, or its directory is not root's) counts
   * as tainted — it fails closed.
   */
  read(): TaintState | null {
    if (this.memo) return this.memo;
    const st = lstatOrNull(this.dir);
    if (!st) return null;
    if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== (process.getuid?.() ?? 0) || (st.mode & 0o022) !== 0) {
      return { since: 0, reasons: [`${this.dir} is not a root-only directory`], untrustworthy: true };
    }
    const found = this.readFile(path.join(this.dir, TAINT_FILE));
    if (found && !found.untrustworthy) this.memo = found;
    return found;
  }

  /**
   * This boot's process baseline: `pid:start` of every process present when the first server of the boot came up,
   * before it launched anything. Written once per boot (`take` is called only when none exists for this boot);
   * returned as a set. Null when it cannot be read or written (the census then allows no baseline at all).
   */
  baseline(take: () => string[]): Set<string> | null {
    const dir = this.ensureDir();
    if (!dir) return null;
    const file = path.join(dir, BASELINE_FILE);
    const st = lstatOrNull(file);
    if (st && st.isFile() && st.uid === (process.getuid?.() ?? 0) && (st.mode & 0o077) === 0) {
      try {
        const [head, ...rest] = fs.readFileSync(file, 'utf8').split('\n');
        if (head === `${BASELINE_HEADER} ${this.bootId()}`) return new Set(rest.filter(Boolean));
      } catch {
        // rewritten below
      }
    }
    // None for this boot (or another boot's, or broken): this is the boot's first server, before it launched anything.
    // A boot already tainted gets no baseline worth trusting, but it is withheld anyway (the taint).
    const entries = take();
    try {
      fs.rmSync(file, { force: true });
      const fd = fs.openSync(file, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW, 0o600);
      try {
        fs.writeSync(fd, `${BASELINE_HEADER} ${this.bootId()}\n${entries.join('\n')}\n`);
        fs.fchmodSync(fd, 0o600);
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      this.log(`[isolation] could not write the process baseline: ${err instanceof Error ? err.message : String(err)}`);
    }
    return new Set(entries);
  }
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}
