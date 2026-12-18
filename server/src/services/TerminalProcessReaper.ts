/**
 * TerminalProcessReaper — reap a terminal's ENTIRE logical process subtree.
 *
 * Killing the shell (`pty.kill()` → SIGHUP) is not enough to free a closed
 * job's memory. Interactive bash relays SIGHUP to well-behaved jobs, but any
 * process the agent detached from the shell — `nohup …`, `setsid …`, a
 * double-forked daemon, or anything that ignores SIGHUP — survives. Because it
 * has reparented to init (ppid 1) and/or moved to its own session + process
 * group, neither a process-group kill of the shell nor a ppid tree-walk can
 * reach it. It lingers holding memory until the machine is recreated.
 *
 * The one invariant those survivors DO keep is their environment: every process
 * spawned inside a terminal inherits that terminal's unique `RUNHQ_TERMINAL_ID`
 * / `RUNHQ_AGENT_ID` tags (set on the PTY at spawn — see TerminalSessionManager),
 * and the environment is preserved across fork, exec, setsid, and reparenting.
 * So we find the subtree by scanning `/proc/<pid>/environ` for those tags and
 * signal every match — SIGTERM first (graceful), then SIGKILL for stragglers.
 *
 * A single scan is NOT proof of absence. The subtree is still in motion while
 * we look (a `setsid` parent forks and exits, a shell execs its payload), and a
 * process in the middle of `execve` reads back an EMPTY environ (and cmdline)
 * until the kernel has laid out its new stack — so one sweep can see none of a
 * tree that is very much alive. Reaping therefore never trusts one empty scan:
 * after the grace period it SIGKILL-sweeps repeatedly until it has observed the
 * subtree empty on `QUIET_SWEEPS` consecutive scans.
 *
 * Scoped by construction: only processes carrying THIS terminal's exact tags are
 * touched, so it can never affect another job, terminal, or the server itself
 * (the server process does not carry per-terminal tags). `/proc` reads for
 * processes owned by another uid fail with EACCES and are skipped, which also
 * means we can only ever signal our own descendants.
 *
 * Linux-only (relies on `/proc`). On macOS/Windows dev boxes the reaper is an
 * inert no-op and behaviour is unchanged (shell-only `pty.kill()`); production
 * runs on Linux where the leak matters.
 */

import * as fs from 'fs';

/** A set of `KEY=value` environment pairs that ALL must be present to match. */
export type ReapTags = Record<string, string>;

export interface TerminalProcessReaperDeps {
  /** List all live process ids. Default: numeric entries under `/proc`. */
  listPids?: () => number[];
  /**
   * Read a process's environment block as a raw NUL-separated string, or null
   * when it can't be read (process gone, or owned by another uid).
   * Default: `/proc/<pid>/environ`.
   */
  readEnviron?: (pid: number) => string | null;
  /** Send a signal to a pid. Default: `process.kill`. */
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  /** Grace period before escalating survivors to SIGKILL. Default: 2000ms. */
  graceMs?: number;
  /**
   * Interval between the SIGKILL sweeps that confirm the subtree is gone.
   * Default: 100ms.
   */
  settleMs?: number;
  /**
   * Schedule a delayed sweep. Default: `setTimeout` with the handle `unref()`'d
   * so it never blocks close() or keeps the event loop alive. Injected in tests
   * to run the escalation synchronously.
   */
  schedule?: (fn: () => void, ms: number) => void;
  /** This process's own pid — never signalled. Default: `process.pid`. */
  selfPid?: number;
}

const DEFAULT_GRACE_MS = 2000;
const DEFAULT_SETTLE_MS = 100;
/** Consecutive empty scans that count as "the subtree is gone". */
const QUIET_SWEEPS = 2;
/**
 * Upper bound on SIGKILL sweeps for one reap. Every sweep kills everything it
 * sees, so only a subtree that keeps spawning faster than we sweep can reach it.
 */
const MAX_KILL_SWEEPS = 50;

/** True when `/proc` is available (Linux). */
function procAvailable(): boolean {
  try {
    return fs.existsSync('/proc/self/environ');
  } catch {
    return false;
  }
}

function defaultListPids(): number[] {
  try {
    const out: number[] = [];
    for (const name of fs.readdirSync('/proc')) {
      if (/^\d+$/.test(name)) out.push(Number(name));
    }
    return out;
  } catch {
    return [];
  }
}

function defaultReadEnviron(pid: number): string | null {
  try {
    return fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
  } catch {
    // ENOENT (process exited) / EACCES (another uid) — not ours to reap.
    return null;
  }
}

export class TerminalProcessReaper {
  private readonly listPids: () => number[];
  private readonly readEnviron: (pid: number) => string | null;
  private readonly killFn: (pid: number, signal: NodeJS.Signals) => void;
  private readonly graceMs: number;
  private readonly settleMs: number;
  private readonly schedule: (fn: () => void, ms: number) => void;
  private readonly selfPid: number;
  private readonly inert: boolean;

  constructor(deps: TerminalProcessReaperDeps = {}) {
    // Without /proc (macOS/Windows dev) and no injected listing there is
    // nothing to scan — reap() is inert rather than scheduling empty sweeps.
    this.inert = !deps.listPids && !procAvailable();
    this.listPids = deps.listPids ?? defaultListPids;
    this.readEnviron = deps.readEnviron ?? defaultReadEnviron;
    this.killFn = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
    this.graceMs = deps.graceMs ?? DEFAULT_GRACE_MS;
    this.settleMs = deps.settleMs ?? DEFAULT_SETTLE_MS;
    this.schedule =
      deps.schedule ??
      ((fn, ms) => {
        const timer = setTimeout(fn, ms);
        // Never let the escalation timer keep the process alive at shutdown.
        (timer as { unref?: () => void }).unref?.();
      });
    this.selfPid = deps.selfPid ?? process.pid;
  }

  /**
   * Kill every process whose environment contains ALL of `tags`. Sends SIGTERM
   * to every match visible now, then — after the grace period, whether or not
   * this first scan saw anything — SIGKILLs every match on repeated sweeps until
   * the subtree has stayed empty for `QUIET_SWEEPS` consecutive scans (see the
   * file header for why one empty scan proves nothing).
   *
   * Returns the number of processes signalled on the initial SIGTERM sweep
   * (useful for logging/tests). No-op (returns 0) when `/proc` is unavailable.
   */
  reap(tags: ReapTags): number {
    if (Object.keys(tags).length === 0) return 0; // refuse to match everything
    if (this.inert) return 0;

    const matches = this.findMatches(tags);
    for (const pid of matches) this.signal(pid, 'SIGTERM');

    this.schedule(() => this.killUntilQuiet(tags, 1, 0), this.graceMs);
    return matches.length;
  }

  /**
   * SIGKILL every match, then re-scan after `settleMs` until `QUIET_SWEEPS`
   * consecutive scans find nothing. SIGKILL is unblockable, so each sweep ends
   * whatever it sees; the re-scans catch what a sweep could not see (a process
   * mid-exec, or one forked after the scan listed `/proc`).
   */
  private killUntilQuiet(tags: ReapTags, sweep: number, quietSoFar: number): void {
    const matches = this.findMatches(tags);
    for (const pid of matches) this.signal(pid, 'SIGKILL');

    const quiet = matches.length === 0 ? quietSoFar + 1 : 0;
    if (quiet >= QUIET_SWEEPS) return;
    if (sweep >= MAX_KILL_SWEEPS) {
      console.warn(
        `[TerminalProcessReaper] ${Object.entries(tags).map(([k, v]) => `${k}=${v}`).join(' ')}: ` +
          `processes still appearing after ${sweep} SIGKILL sweeps; giving up`,
      );
      return;
    }
    this.schedule(() => this.killUntilQuiet(tags, sweep + 1, quiet), this.settleMs);
  }

  private findMatches(tags: ReapTags): number[] {
    const needles = Object.entries(tags).map(([k, v]) => `${k}=${v}`);
    const matches: number[] = [];
    for (const pid of this.listPids()) {
      if (pid === this.selfPid) continue;
      const environ = this.readEnviron(pid);
      if (!environ) continue;
      const vars = environ.split('\0');
      if (needles.every((n) => vars.includes(n))) matches.push(pid);
    }
    return matches;
  }

  private signal(pid: number, signal: NodeJS.Signals): void {
    try {
      this.killFn(pid, signal);
    } catch {
      // ESRCH: already gone. EPERM: not our process (can't happen for a
      // same-uid descendant, which is the only kind our tags can match).
    }
  }
}
