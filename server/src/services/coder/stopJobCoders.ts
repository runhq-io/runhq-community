/**
 * stopJobCoders — end every coder TUI running in a job's terminals, and wait
 * until it is gone.
 *
 * A coder switch (Claude Code ⇄ Codex) needs the PTY back at a shell prompt
 * before the other coder can be launched into it: the kickoff refuses to
 * write into a PTY a coder owns (`coderPtyOwnership.ts`), and the claude
 * kickoff's own `pgrep` guard sees a still-running claude as "already
 * active". So the running coder is stopped first — by signal, to the coder's
 * own processes found under the job's shells, never by typing into the PTY
 * (a keystroke lands inside the coder's conversation, and Ctrl+C in a TUI
 * cancels a turn rather than quitting).
 *
 * SIGTERM first — both CLIs exit cleanly on it (Claude flushes its transcript,
 * which is what lets the conversation be resumed later; Codex closes its
 * rollout) — then SIGKILL for whatever is still there when the grace expires,
 * so a wedged coder cannot hold the switch open forever. The promise resolves
 * only once every pid is gone, because the next launch must not race the
 * dying process for the PTY or the transcript.
 *
 * Which processes: the coder pids under each of the job's terminal shells
 * (`coderPidsUnderShell`, a session-scoped /proc walk over ONE snapshot).
 * Session-scoped is the point — a coder in some other job's terminal is not
 * this job's to stop.
 *
 * The answer is honest in both directions. `probed` is false when the
 * process table could not be read at all (a host without /proc): then
 * "nothing found" means "could not look", not "nothing running", and a
 * caller must not launch into the PTY on that basis — the launch would be
 * typed straight into whatever TUI is still there. `survivors` are pids that
 * outlived even SIGKILL (a kill the server is not permitted to send; a pid
 * still being reaped): the PTY is not free, and the caller must not pretend
 * it is.
 *
 * Every shell a coder was stopped under also has its launch record released
 * (`releaseCoderPty`): the record would otherwise keep the PTY "owned" for
 * the rest of the boot grace, and the next launch — the whole point of
 * stopping — would be skipped as if the old coder were still there.
 */
import { coderLaunchPending, coderPidsUnderShell, descendantsOf, readProcTable, releaseCoderPty, type CoderKind } from '../../workflow/coderPtyOwnership.js';

export interface StopJobCodersDeps {
  /** The job's live terminal shells — the roots the coder processes are looked for under. */
  shellsOf: (jobId: string) => Array<{ sessionId: string; pid: number }>;
  /**
   * The coder pids under one shell, read from `table` — one snapshot for the
   * whole question. Default: the /proc walk. `table` is null when the process
   * table could not be read; the default answers [] for that.
   */
  coderPids?: (shellPid: number, kind: CoderKind, table: ReturnType<typeof readProcTable>) => number[];
  /** One read of the process table. Default: /proc. Null when it cannot be read. */
  readTable?: () => ReturnType<typeof readProcTable>;
  /** Forget a PTY's launch record once its coder is stopped. Default: the ownership module's. */
  release?: (sessionId: string) => void;
  /** The coder a launch was just written into this PTY for, if its process may not exist yet. Default: the ownership module's. */
  launchPending?: (sessionId: string) => CoderKind | null;
  /** Send a signal. Default: `process.kill`; an already-gone pid is not an error. */
  kill?: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => void;
  /** Is the pid still here? Default: `process.kill(pid, 0)`. */
  alive?: (pid: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface StopJobCodersResult {
  /** The coders that were running and have now been stopped, by kind. */
  stopped: CoderKind[];
  /** Pids that ignored SIGTERM through the grace and were killed. */
  forced: number[];
  /** Pids still present after SIGKILL — the PTY is NOT free. */
  survivors: number[];
  /** Whether the process table could be read at all. False = "could not look", not "nothing running". */
  probed: boolean;
  /**
   * Shells a coder launch was written into moments ago whose process never
   * appeared while we waited — the coder is still starting, or the launch
   * produced nothing. Either way the PTY is NOT free to launch into.
   */
  starting: string[];
}

/** How long a coder gets to exit on SIGTERM before it is killed. Claude needs a moment to flush its transcript. */
export const DEFAULT_STOP_GRACE_MS = 5_000;
const POLL_MS = 100;
/** How long a SIGKILLed pid gets to be reaped before it is reported as a survivor. */
const KILL_REAP_MS = 1_000;
/** How long a just-launched coder gets to fork before the stop gives up on it. */
const LAUNCH_WAIT_MS = 5_000;

const KINDS: readonly CoderKind[] = ['claude', 'codex'];

const defaultKill = (pid: number, signal: 'SIGTERM' | 'SIGKILL'): void => {
  try {
    process.kill(pid, signal);
  } catch {
    // ESRCH: already gone — which is what we wanted.
  }
};
const defaultAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function stopJobCoders(
  deps: StopJobCodersDeps,
  jobId: string,
  opts: { graceMs?: number } = {},
): Promise<StopJobCodersResult> {
  const readTable = deps.readTable ?? readProcTable;
  const coderPids = deps.coderPids ?? coderPidsUnderShell;
  const kill = deps.kill ?? defaultKill;
  const alive = deps.alive ?? defaultAlive;
  const sleep = deps.sleep ?? defaultSleep;
  const now = deps.now ?? Date.now;
  const release = deps.release ?? releaseCoderPty;
  const launchPending = deps.launchPending ?? ((sessionId) => coderLaunchPending(sessionId, now()));
  const graceMs = opts.graceMs ?? DEFAULT_STOP_GRACE_MS;

  const shells = deps.shellsOf(jobId);
  // One snapshot of the process table for every shell and kind: the tree is
  // walked from a consistent picture, not re-read per question.
  let table = readTable();
  const probed = table !== null;

  // Every coder under every shell of the job, once each (a pid can be reached
  // from one shell only, but a cmdline naming both CLIs would list it twice)
  // — and the coder's own subprocesses with it: a test run or build it left
  // going would otherwise keep the PTY after the coder is gone.
  const targets = new Map<number, CoderKind>();
  const coders = new Map<number, CoderKind>();
  const shellsWithCoders = new Set<string>();
  const collect = (snapshot: typeof table): void => {
    for (const shell of shells) {
      for (const kind of KINDS) {
        for (const pid of coderPids(shell.pid, kind, snapshot)) {
          if (!coders.has(pid)) coders.set(pid, kind);
          if (!targets.has(pid)) targets.set(pid, kind);
          if (snapshot) for (const child of descendantsOf(snapshot, pid)) if (!targets.has(child)) targets.set(child, kind);
          shellsWithCoders.add(shell.sessionId);
        }
      }
    }
  };
  collect(table);

  // A launch written into a shell moments ago may not have forked yet: "no
  // process" is not "nothing there". Wait for it — briefly — so it can be
  // stopped like any other; a shell still empty after that is reported as
  // STARTING, and its launch record is kept, so nothing launches into it.
  const starting: string[] = [];
  if (probed) {
    const pending = shells.filter((shell) => !shellsWithCoders.has(shell.sessionId) && launchPending(shell.sessionId) !== null);
    if (pending.length > 0) {
      const waitUntil = now() + LAUNCH_WAIT_MS;
      while (pending.some((shell) => !shellsWithCoders.has(shell.sessionId)) && now() < waitUntil) {
        await sleep(POLL_MS);
        table = readTable();
        collect(table);
      }
      for (const shell of pending) if (!shellsWithCoders.has(shell.sessionId)) starting.push(shell.sessionId);
    }
  }

  const stopped = [...new Set(coders.values())];
  if (targets.size === 0) return { stopped, forced: [], survivors: [], probed, starting };

  for (const pid of targets.keys()) kill(pid, 'SIGTERM');

  const deadline = now() + graceMs;
  let remaining = [...targets.keys()].filter(alive);
  while (remaining.length > 0 && now() < deadline) {
    await sleep(POLL_MS);
    remaining = remaining.filter(alive);
  }

  const forced = remaining;
  for (const pid of forced) kill(pid, 'SIGKILL');
  // SIGKILL cannot be ignored by a live process; a brief wait covers the
  // kernel reaping it. Whatever is still there after that is a pid the
  // server could not kill (not permitted) or one still being torn down, and
  // the caller is told rather than left to launch over it.
  let survivors = forced.filter(alive);
  const reapDeadline = now() + KILL_REAP_MS;
  while (survivors.length > 0 && now() < reapDeadline) {
    await sleep(POLL_MS);
    survivors = survivors.filter(alive);
  }

  // The PTYs whose coder is gone are free again — say so to the ownership
  // record, or the next launch into them is skipped for the rest of the
  // boot grace.
  if (survivors.length === 0) {
    for (const sessionId of shellsWithCoders) release(sessionId);
  }
  return { stopped, forced, survivors, probed, starting };
}
