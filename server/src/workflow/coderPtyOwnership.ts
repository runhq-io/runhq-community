/**
 * coderPtyOwnership.ts — "does a coder own this PTY?", answered without a race.
 *
 * A PTY whose foreground is a coder's TUI has no shell prompt: everything written to it
 * lands INSIDE the coder's conversation as if the user had typed it — a command, the line
 * that sources a staged secret file, anything. So every writer has to ask first.
 *
 * Asking `/proc` alone is FAIL-OPEN, and the window is real. Launching a coder is
 * fire-and-forget: the executor writes `codex …` into the PTY and returns immediately,
 * and bash then needs a moment to fork the process. A node that runs in that gap probes,
 * sees no coder, concludes the shell is free, and writes — and its bytes land in the TUI
 * that comes up milliseconds later. (Worse: `injectEnv` writes the PATH of a file holding
 * secret VALUES. The shell never sources it, so the file is still there, and the coder can
 * read it and repeat the value into its rollout.) A `/proc` read error fails the same way.
 *
 * So ownership is RECORDED, not inferred: `markCoderLaunched` is called the instant a
 * launch command is written, and from that moment the PTY counts as coder-owned. The
 * process probe then takes over as the source of truth once it can see the coder — and is
 * what eventually releases the PTY when the coder exits. Between the write and the coder
 * appearing, the BOOT_GRACE window holds the door shut.
 *
 * In-process state, deliberately: PTYs are children of this process, so a restart kills
 * every coder and every session. Nothing to persist.
 */
import * as fs from 'node:fs';

export type CoderKind = 'claude' | 'codex';

/**
 * How long after a launch command is written we keep treating the PTY as coder-owned
 * without having seen the process yet. Generous on purpose: the cost of being wrong in
 * this direction is a skipped command (visible as `skipped: 'coder_owns_pty'`), while the
 * cost of being wrong the other way is a secret in a coder's conversation. A launch that
 * never produces a coder (a typo'd command, a missing binary) releases the PTY when this
 * expires.
 */
const BOOT_GRACE_MS = 20_000;

/** sessionId → the coder launched into it, and when. */
const launched = new Map<string, { kind: CoderKind; at: number }>();

/** Record that a coder launch command has just been written into this PTY. */
export function markCoderLaunched(sessionId: string, kind: CoderKind, now: number = Date.now()): void {
  // Reap dead records so the map cannot grow across a long-lived server. An entry older
  // than the grace window is already dead weight: once the coder is alive the /proc probe
  // answers first and the entry is never read, and once the grace expires the entry can
  // only ever resolve to "release" — so dropping it here is exactly what the next read
  // would do. Bounds the map to launches within the last BOOT_GRACE_MS. O(n) on a launch,
  // and n is the number of coders launched in a 20s window — tiny.
  if (launched.size > 0) {
    for (const [id, rec] of launched) {
      if (now - rec.at >= BOOT_GRACE_MS) launched.delete(id);
    }
  }
  launched.set(sessionId, { kind, at: now });
}

/**
 * Forget a launch record: the coder that was launched into this PTY has been
 * STOPPED by the server itself (a coder switch signals it and waits for it to
 * be gone). Without this the record would keep answering "coder-owned" for the
 * rest of the boot grace after the process is dead — and the next launch into
 * that PTY would be skipped as if the old coder were still there.
 */
export function releaseCoderPty(sessionId: string): void {
  launched.delete(sessionId);
}

/**
 * The coder a launch command was written into this PTY for, within the boot
 * grace — i.e. a coder that may not have a process yet. Null once the grace
 * has passed or nothing was launched. A stopper that finds no coder process
 * under a shell asks this before declaring the PTY free: "no process" during
 * the grace means "not forked yet", not "nothing there".
 */
export function coderLaunchPending(sessionId: string, now: number = Date.now()): CoderKind | null {
  const rec = launched.get(sessionId);
  if (!rec) return null;
  return now - rec.at < BOOT_GRACE_MS ? rec.kind : null;
}

export interface CoderPtyOwnershipDeps {
  /** Walks the PTY's own process tree. Absent → we can only rely on the launch record. */
  isCoderAlive?: (sessionId: string, kind: CoderKind) => boolean;
  now?: () => number;
}

/**
 * Which coder owns this PTY, or null if it is at a shell prompt.
 *
 * `created` — a PTY we just made cannot have anything in it, so it is not even asked.
 */
export function coderOwningPty(
  deps: CoderPtyOwnershipDeps,
  sessionId: string,
  created: boolean,
): CoderKind | null {
  if (created) {
    // A brand-new PTY starts clean. Drop any record left by a session that reused the id.
    launched.delete(sessionId);
    return null;
  }

  // The process tree is the truth whenever it can see the coder.
  if (deps.isCoderAlive) {
    for (const kind of ['codex', 'claude'] as const) {
      if (deps.isCoderAlive(sessionId, kind)) return kind;
    }
  }

  // It cannot yet (the coder is still forking), or `/proc` was unreadable. If a launch was
  // written into this PTY moments ago, the coder is on its way — the shell is NOT free. We
  // report the kind we LAUNCHED, so a caller that names it in a message names the right one.
  const rec = launched.get(sessionId);
  if (rec === undefined) return null;
  const now = (deps.now ?? Date.now)();
  if (now - rec.at < BOOT_GRACE_MS) return rec.kind;

  // The grace expired with no coder ever seen: that launch produced nothing. Release it.
  launched.delete(sessionId);
  return null;
}

/** Test seam — the module-level map would otherwise leak between cases. */
export function __resetCoderPtyOwnership(): void {
  launched.clear();
}

/** Test seam — how many launch records are currently held (for the memory-bound test). */
export function __coderPtyOwnershipSize(): number {
  return launched.size;
}

/**
 * The process tree as `/proc` reports it: every pid's children, and every
 * pid's command line. Read once per question — the tree is walked from one
 * consistent snapshot rather than re-read per node.
 */
export interface ProcTable {
  childrenOf: Map<number, number[]>;
  cmdlineOf: Map<number, string>;
}

/** One read of `/proc`, or null when it cannot be read (non-Linux, permissions). */
export function readProcTable(): ProcTable | null {
  let pids: string[];
  try {
    pids = fs.readdirSync('/proc');
  } catch {
    return null;
  }
  const childrenOf = new Map<number, number[]>();
  const cmdlineOf = new Map<number, string>();
  for (const entry of pids) {
    const pid = Number(entry);
    if (!Number.isInteger(pid)) continue;
    let ppid: number;
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      // `comm` (field 2) is parenthesised and may itself contain spaces or
      // ')', so split AFTER the final ')': the remainder is `state ppid …`.
      const afterComm = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      ppid = Number(afterComm[1]);
    } catch {
      continue; // process exited between readdir and read
    }
    if (!Number.isInteger(ppid)) continue;
    const siblings = childrenOf.get(ppid);
    if (siblings) siblings.push(pid);
    else childrenOf.set(ppid, [pid]);
    try {
      cmdlineOf.set(pid, fs.readFileSync(`/proc/${pid}/cmdline`).toString().replace(/\0/g, ' '));
    } catch {
      // keep the tree edge even if the cmdline is unreadable
    }
  }
  return { childrenOf, cmdlineOf };
}

/**
 * The pids of the coder CLI (`codex` / `claude`) that are live descendants of
 * `shellPid` — in tree order, so a coder's own child processes (its shells,
 * its tools) follow it.
 *
 * Session-scoped by construction: a coder running in some *other* terminal
 * (another job, a leftover) is not in this shell's subtree, so it can't
 * false-positive. Empty on any `/proc` read error (non-Linux, race on a
 * vanishing pid) — the caller then resumes the coder, which is the safe default.
 *
 * `table` is injectable so the walk can be tested against a made-up tree; the
 * default is one fresh read of `/proc`.
 */
export function coderPidsUnderShell(shellPid: number, kind: CoderKind, table: ProcTable | null = readProcTable()): number[] {
  if (!table) return [];
  const needle = kind === 'codex' ? 'codex' : 'claude';
  // DFS the subtree below the shell (the shell itself is bash, never the coder).
  const stack = [...(table.childrenOf.get(shellPid) ?? [])];
  const visited = new Set<number>();
  const found: number[] = [];
  while (stack.length) {
    const pid = stack.pop()!;
    if (visited.has(pid)) continue;
    visited.add(pid);
    if ((table.cmdlineOf.get(pid) ?? '').includes(needle)) found.push(pid);
    const kids = table.childrenOf.get(pid);
    if (kids) stack.push(...kids);
  }
  return found;
}

/** Every live descendant of `pid` in the table, depth first — the coder's own subprocesses (its shells, tools, test runs). */
export function descendantsOf(table: ProcTable, pid: number): number[] {
  const out: number[] = [];
  const stack = [...(table.childrenOf.get(pid) ?? [])];
  const visited = new Set<number>();
  while (stack.length) {
    const next = stack.pop()!;
    if (visited.has(next)) continue;
    visited.add(next);
    out.push(next);
    const kids = table.childrenOf.get(next);
    if (kids) stack.push(...kids);
  }
  return out;
}

/** Is the coder CLI (`codex` / `claude`) a live descendant of `shellPid`? See {@link coderPidsUnderShell}. */
export function coderRunsUnderShell(shellPid: number, kind: CoderKind): boolean {
  return coderPidsUnderShell(shellPid, kind).length > 0;
}
