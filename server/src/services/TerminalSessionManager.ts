/**
 * Terminal Session Manager
 *
 * Manages interactive PTY terminal sessions for agents.
 * Each session is a persistent shell that agents/users can interact with.
 *
 * Uses node-pty for proper pseudo-terminal support with resize capabilities.
 */

import { gitIdentityEnv } from './coderJobEnv.js';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { randomUUID } from 'crypto';
import { createRequire } from 'module';
import type { IPty, IPtyForkOptions, IWindowsPtyForkOptions } from 'node-pty';
import { NUMBERED_TERMINAL_LABEL_RE, normalizeTerminalTitle } from '@runhq/server-protocol';
import { stripServerSecrets } from '../utils/safeEnv.js';
import { callSourceEnv } from './coderUsageAttribution.js';
import { ensureClaudeTempDirOwnership } from '../utils/claudeTempDir.js';
import type { SandboxSpawnService, ProjectSandboxState } from './SandboxSpawnService.js';
import { coderHomeDirFor, prepareCoderHome, prepareUnconfinedCoderHome } from './coderHome.js';
import { TerminalProcessReaper } from './TerminalProcessReaper.js';
import { TerminalScreenModel, type ScreenSnapshot } from './terminalScreenModel.js';
import { snapshotProcSubtrees } from './procTree.js';
import { asWorkload, type WorkloadPriority } from './workloadPriority.js';
import { jobPrincipal, memberPrincipal, type Principal } from './principals/Principal.js';
import { currentIsolation, cwdForJob } from './principals/isolationRegistry.js';
import { writeFileForAccount } from './principals/safeOwnedFile.js';
import {
  probeTerminals,
  sameActivity,
  type ProbeTarget,
  type TerminalProbedActivity,
  type TerminalClaudeState,
  type TerminalCodexState,
  type TerminalStateProbe,
} from './terminalStateProbe.js';

/**
 * Signature of node-pty's `spawn`. Hoisted to a type alias so we can inject
 * a stub for tests without depending on node-pty's actual native bindings.
 */
/**
 * node-pty's fork options plus who the terminal belongs to: a job's shell is its job's,
 * a member's own terminal is the member's. Read by the default spawner; a test's stub sees it as data.
 */
export type PtyLaunchOptions = (IPtyForkOptions | IWindowsPtyForkOptions) & { principal?: Principal; priority?: WorkloadPriority };

export type PtySpawnFn = (
  file: string,
  args: string[] | string,
  options: PtyLaunchOptions,
) => IPty;

// node-pty is a CommonJS module with native bindings - must use createRequire in ESM
const require = createRequire(import.meta.url);
const defaultPty = require('node-pty') as typeof import('node-pty');
// A terminal is work done on someone's behalf: it (and all it runs) ranks
// below the server — see workloadPriority.
const defaultPtySpawn: PtySpawnFn = (file, args, options) => {
  if (typeof args === 'string') return defaultPty.spawn(file, args, options);
  const launch = asWorkload(file, args, options.env, {
    principal: (options as PtyLaunchOptions).principal,
    priority: (options as PtyLaunchOptions).priority,
    cwd: options.cwd,
  });
  return defaultPty.spawn(launch.command, launch.args, { ...options, env: launch.env });
};

// Maximum buffer size per session (512KB holds substantial scrollback)
const MAX_OUTPUT_BUFFER_SIZE = 512 * 1024;
// Clean log: ANSI-stripped rolling text for agent reads. Kept separately from
// the raw outputBuffer (which serves client replay). Stripped incrementally
// as output arrives so terminal_read doesn't re-process 512KB every call.
const MAX_CLEAN_LOG_SIZE = 50 * 1024; // 50KB of readable text

// Activity tracking window (5 seconds) for rate-based activity detection
const ACTIVITY_WINDOW_MS = 5000;
// Terminal is "active" if output received within this window
const ACTIVE_THRESHOLD_MS = 3000;
// Terminal is "settling" (between active and idle) within this window
const SETTLING_THRESHOLD_MS = 10000;

// AI CLI detection patterns — matched against terminal output to auto-label terminals
const AI_CLI_PATTERNS: Array<{ pattern: RegExp; name: string; icon: string }> = [
  { pattern: /claude(?:\s+code)?(?:\s|>|❯|\$)/i, name: 'Claude Code', icon: '🤖' },
  { pattern: /╭─.*claude/i, name: 'Claude Code', icon: '🤖' },
  { pattern: /\bclaude\s*>\s*$/m, name: 'Claude Code', icon: '🤖' },
  { pattern: /github\s*copilot|copilot\s*chat/i, name: 'GitHub Copilot', icon: '🐙' },
  { pattern: /\bcursor\b.*(?:agent|composer)/i, name: 'Cursor', icon: '📐' },
  { pattern: /\baider\b/i, name: 'Aider', icon: '🔧' },
  { pattern: /\bcody\b.*(?:agent|chat)/i, name: 'Cody', icon: '🧠' },
  { pattern: /\bcodex\b/i, name: 'Codex CLI', icon: '💻' },
];

/** Terminal activity state for intelligent polling */
export type TerminalActivityState = 'active' | 'settling' | 'idle';

// Output batching interval — accumulate PTY chunks and emit once per interval
// to reduce WebSocket frame count during heavy streaming (e.g. Claude Code output).
const OUTPUT_BATCH_INTERVAL_MS = 16; // ~1 animation frame

// Debounce interval for persisting scrollback to disk.
// Writes after output settles — not on every PTY chunk — to avoid I/O thrashing.
const SCROLLBACK_PERSIST_DEBOUNCE_MS = 2000;

/**
 * Age past which a staging dir is swept even if its pid looks alive. Pids are
 * recycled; without this an unrelated process inheriting a dead server's pid
 * would keep its secret files on disk forever.
 */
const STALE_ENV_DIR_MS = 24 * 60 * 60 * 1000;

/**
 * Whether the first TerminalSessionManager in THIS process has already cleared
 * our own pid's staging dir. Only that first one may: it runs before any session
 * exists, so the dir can only hold a crashed same-pid predecessor's files. A
 * second manager in the same process would instead be deleting its sibling's
 * LIVE queued files.
 */
let ownPidDirSwept = false;

/**
 * Reset the once-per-process sweep latch. TESTS ONLY — each case needs to model
 * a fresh process, and the latch is module state that would otherwise leak
 * between them (making the suite order-dependent).
 */
export function __resetEnvSweepLatchForTests(): void {
  ownPidDirSwept = false;
}

/**
 * Delete every staging file under `dir` (which now nests one sub-directory per
 * session), counting what went. `keepRoot` keeps the pid dir itself — we're
 * about to write into it.
 */
function purgeEnvDirTree(dir: string, opts: { keepRoot: boolean }): number {
  let removed = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0; // not there
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    try {
      if (e.isDirectory()) {
        removed += fs.readdirSync(p).length;
        fs.rmSync(p, { recursive: true, force: true });
      } else {
        fs.unlinkSync(p);
        removed++;
      }
    } catch { /* raced with the shell's own self-delete */ }
  }
  if (!opts.keepRoot) {
    try { fs.rmdirSync(dir); } catch { /* raced */ }
  }
  return removed;
}

/**
 * ASCII ETX (0x03) — the byte a terminal sends when the user presses Ctrl+C.
 * The PTY's line discipline turns it into SIGINT for the foreground process
 * group; we watch for it on the way in (see {@link TerminalSessionManager.write}).
 */
const ETX = '\x03';

/**
 * Collapse node-pty's `{exitCode, signal}` pair into the single exit code every
 * consumer of the 'exit' event reasons about.
 *
 * A process that dies from a signal has NO exit code — `wait(2)` reports
 * WIFSIGNALED, and node-pty surfaces that as `{exitCode: 0, signal: N}`. Taken
 * at face value, `exitCode` alone says a Ctrl+C'd (or OOM-killed) command
 * "succeeded", which is how an interrupted deploy came to be recorded as a
 * successful production release. Shells solve this by reporting `128 + N` in
 * `$?`; we do the same, so a killed process can never read as exit 0.
 */
export function exitCodeFor(exitCode: number, signal: number | undefined): number {
  return signal ? 128 + signal : exitCode;
}

/** Is a process with this pid still running? (signal 0 = existence check.) */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means it exists but belongs to another user — still alive.
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * POSIX shell-escape a single value using single quotes. Mirrors the helper in
 * workflow/templating.ts — both produce strings that are safe to type into a
 * pty, where the shell re-tokenizes them.
 */
function shellEscape(s: string): string {
  if (s === '') return "''";
  if (/^[a-zA-Z0-9_./:@=-]+$/.test(s)) return s;
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

// ANSI alt-screen control sequences (DECSET 1049 / DECRST 1049). Apps like
// vim, htop, less, and the Claude Code TUI enter alt-screen on launch and
// leave on exit. Detection is load-bearing for replay-buffer slicing and
// for getVisibleScreen.
const ALT_SCREEN_ENTER = '\x1b[?1049h';
const ALT_SCREEN_LEAVE = '\x1b[?1049l';

/**
 * Restores a terminal to the state a fresh PTY starts in, keeping what is on
 * screen — the end of restored scrollback (see `restoredScrollback`):
 *
 * - legacy alternate screens (47/1047) left, without moving the cursor
 * - DECSTR: cursor shown, SGR/charset/scroll region and the DEC private modes
 *   (application cursor keys + keypad, bracketed paste, focus reports, origin,
 *   wraparound) back to defaults
 * - mouse tracking and its encodings off, which DECSTR leaves alone
 * - synchronized output ended, should the process have died inside an update
 *
 * Leaving the 1049 alternate screen is decided per history: DECRST 1049 also
 * restores the cursor saved on entry, which on the normal screen would move
 * the cursor back over the history.
 */
const TERMINAL_STATE_RESET =
  '\x1b[?1047l' +
  '\x1b[!p' +
  '\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l' +
  '\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?1016l' +
  '\x1b[?2026l';

export interface TerminalSession {
  id: string;
  agentId: string;
  jobId: string | null;
  /** Who this terminal runs as when Isolate jobs is on: the job, the member, or the service. */
  principal: Principal;
  /** True when the shell runs under bwrap (the env staging dir is bound in), false when it runs directly as the uid. */
  sandboxApplied: boolean;
  pty: IPty;
  cwd: string;
  createdAt: number;
  lastActivityAt: number;
  /** Timestamp of last PTY output — used by JobActivityMonitor for status detection */
  lastOutputAt: number;
  /**
   * When the PTY last produced ANY byte — unlike {@link lastOutputAt}, never
   * suppressed for startup or resize redraws. "Has the command gone quiet?"
   * (the input-wait check) is about bytes, not about whether they were work:
   * output right after a resize is still output, and an answer's echo still
   * ends the question it answered.
   */
  lastByteAt: number;
  /**
   * An interactive shell nothing has been written to yet. What it prints is
   * the shell starting (rc files, its first prompt), never work: only input
   * — a person typing, a coder or command being launched — can set it doing
   * something. Cleared by the first {@link TerminalSessionManager.write}; a
   * one-shot command session starts working at spawn and is never awaiting.
   */
  awaitingFirstInput: boolean;
  /** Timestamp of last PTY resize — output immediately after resize is prompt redraw, not real work */
  lastResizeAt: number;
  cols: number;
  rows: number;
  // Output buffer for replay on client connect/reconnect
  outputBuffer: string;
  // Human-readable label for this session (e.g., "Dev Server", "Tests")
  label: string;
  /**
   * A name the person gave this terminal's tab, or null. Display only: the
   * `label` stays the session's identity (workflows and the chat surface
   * look terminals up by it), so renaming a tab never re-routes a command.
   */
  title: string | null;
  /** Stable id of the preview-command that spawned this session, if any.
   *  Undefined for user-created terminals and other non-preview sessions. */
  commandId?: string;
  // Last command written to this terminal (for agent context)
  lastCommand: string | null;
  // Activity tracking for intelligent polling
  outputBytesInWindow: number;  // bytes received in current tracking window
  windowStartAt: number;        // start of current tracking window
  /** Detected AI CLI running in this terminal (null if none detected) */
  detectedCli: string | null;
  /**
   * When Ctrl+C (ETX) was last written into this session's stdin, or null if
   * never. Recorded on the WRITE — see {@link TerminalSessionManager.write} for
   * why the request cannot be recovered from the process's exit status.
   */
  interruptedAt: number | null;
  /** ANSI-stripped rolling log for agent reads. Built incrementally. */
  cleanLog: string;
  /**
   * Newlines the process has printed over its WHOLE life. `cleanLog` is a
   * rolling window, so its own line count stops growing once it is trimmed;
   * this counter does not. A `\r`-redrawn progress bar adds nothing to it.
   */
  cleanLineCount: number;
  /** Clean log length at the time of the last agent write (for delta tracking) */
  lastWriteCleanLogPos: number;
  /**
   * Bumped on every byte the PTY produced. Lets consumers that derive
   * something from the buffer (the monitor's visible-screen strip, run for
   * every terminal every 3 s) answer from memo when nothing new arrived.
   */
  outputSeq: number;
  /** Memo of {@link getVisibleScreen} for the buffer as of `outputSeq`. */
  visibleScreenMemo: { seq: number; value: string } | null;
  /**
   * Memo of {@link TerminalSessionManager.expectedClaudeSessionIdFor}: the
   * probe asks every 2 s for every session, and the answer is a job-level fact
   * (its task's id) that used to cost a job read per session per probe.
   * `undefined` = not known yet.
   */
  expectedClaudeSessionIdMemo: string | null | undefined;
  /** Pending output data waiting to be flushed to WebSocket clients */
  pendingOutput: string;
  /** Timer handle for the output batch flush */
  outputFlushTimer: ReturnType<typeof setTimeout> | null;
  /**
   * What the screen looks like right now — what a connecting client is sent
   * instead of the raw byte history (see terminalScreenModel.ts). Fed every
   * flushed batch from the session's first byte (~195 KB per idle session,
   * measured), so the first viewer never waits for it to be built. Null only
   * for a session restored from persisted scrollback after a restart: that
   * history is parsed into a model on the first snapshot request instead of
   * at boot, where 80 sessions × 512 KB would compete with everything else.
   */
  screen: TerminalScreenModel | null;
  /**
   * True while a snapshot is being taken and delivered. Output flushes are
   * deferred meanwhile: a batch broadcast in that window would reach the
   * connecting client before the snapshot that already contains it (or that
   * it belongs after), and the client would render it twice or lose it.
   */
  snapshotHold: boolean;
  /**
   * The last size asked for while a snapshot was being taken. Applied once the
   * snapshot has been delivered (and the output it held has gone out): the
   * snapshot is of one size, and every viewer must see the change after it.
   */
  heldResize: { cols: number; rows: number } | null;
  /** True if this session was created with restored scrollback (loaded from
   *  disk after server restart). Used to bypass the alt-screen replay
   *  optimization so the full restored buffer is sent to clients. */
  hasRestoredScrollback: boolean;
  /**
   * HOME as seen by a `claude` running in this terminal — where the CLI writes
   * its process registry. The per-agent coder home for a confined session,
   * the server's own otherwise.
   */
  claudeHomeDir: string;
  /** Last probed activity, or null before the first probe. See {@link TerminalSessionState}. */
  activity: TerminalProbedActivity | null;
  /** Look for a process waiting to read this terminal (see {@link ProbeTarget.watchForInput}). */
  watchForInput: boolean;
  /** When this session was last checked for an input wait (0 = never). */
  lastInputProbeAt: number;
  /** The command has stopped to wait for someone to type, or null. See {@link TerminalSessionState.waitingForInput}. */
  waitingForInput: TerminalInputWait | null;
}

/**
 * A terminal's command waiting for someone to type: a process in it is parked
 * reading the terminal, and the command has printed nothing for
 * {@link INPUT_WAIT_QUIET_MS}.
 */
export interface TerminalInputWait {
  /** When the command went quiet to wait — its last output. */
  since: number;
  /** The question it is waiting on: the last line on screen, or null when the screen is blank. */
  prompt: string | null;
  /** The kernel's name for the waiting process — `node`, `python3`, `bash`. */
  process: string;
}

/**
 * How long a terminal must have printed nothing, with a reader parked on it,
 * before it counts as waiting for input. A program reading the terminal while
 * it still streams output (a CLI that listens for a `q` keypress during a
 * build) is working, not asking.
 */
export const INPUT_WAIT_QUIET_MS = 1_500;

/**
 * Bound on the prompt line carried on the wait — a guard against a pathological
 * unbroken line, not a display length: consumers that shorten it for display
 * must do so AFTER any redaction, or a secret cut in half escapes it.
 */
const INPUT_WAIT_PROMPT_MAX = 4_096;

export interface TerminalSessionState {
  cwd: string;
  /** The person's own name for this terminal (see {@link TerminalSession.title}), or null. */
  title: string | null;
  /** The shell is running something — there is no prompt to type at. */
  isRunning: boolean;
  /** The foreground process's name (`claude`, `vim`, `node`), or null at a prompt. */
  currentCommand: string | null;
  /**
   * The Claude Code conversation a `claude` running here is on, when there is
   * one and it could be identified exactly. What lets the chat surface open
   * *this* terminal's conversation rather than guess.
   */
  claude: TerminalClaudeState | null;
  /** A `claude` runs here but its conversation could not be identified. */
  claudeUnidentified: boolean;
  /** The thread a `codex` TUI running here is on — the Codex counterpart of `claude`. */
  codex: TerminalCodexState | null;
  /** A `codex` runs here but its thread could not be identified. */
  codexUnidentified: boolean;
  /**
   * The command has stopped to wait for someone to type (a "Continue? (y/N)"),
   * or null. Only detected for sessions created with `watchForInput`.
   */
  waitingForInput: TerminalInputWait | null;
}

/**
 * The folder whose trust covers `cwd`: the job-checkout root holding it (Claude
 * Code trusts a folder's descendants), else `cwd` itself.
 */
export function trustFolderFor(cwd: string, checkoutRoots: readonly string[]): string {
  const at = path.resolve(cwd);
  const root = checkoutRoots
    .map((r) => path.resolve(r))
    .filter((r) => at === r || at.startsWith(`${r}${path.sep}`))
    .sort((a, b) => b.length - a.length)[0];
  return root ?? at;
}

export interface TerminalSessionManagerConfig {
  defaultCwd?: string;
  defaultCols?: number;
  defaultRows?: number;
  shell?: string;
  extraEnv?: Record<string, string>;
  /** Persistent data directory (e.g. /app/data). When set, terminal scrollback
   *  is saved to disk and restored across server restarts. */
  dataDir?: string;
  /**
   * Service that wraps a command in a `bwrap` invocation when the project's
   * sandbox is enabled. Required together with `getSandboxParams` for sandbox
   * enforcement; if either is omitted the spawn is unwrapped (legacy behavior).
   */
  sandboxSpawnService?: SandboxSpawnService;
  /**
   * Resolves sandbox parameters for a project + optional job. Returns null when
   * the project doesn't exist or has no startingFolder. The full state object
   * is returned even if disabled — the wrap service checks `state.enabled`
   * itself, so callers don't need to re-check.
   */
  getSandboxParams?: (
    projectId: string | undefined,
    jobId?: string,
  ) => { state: ProjectSandboxState; worktreePath?: string } | null;
  /**
   * PTY spawn function. Defaults to node-pty's `spawn`. Tests inject a stub
   * to capture the command/args/options without spawning a real process.
   */
  ptySpawn?: PtySpawnFn;
  /** Resolve a job's owner userId (sync, in-memory). Used to attribute commits. */
  getJobOwnerUserId?: (jobId: string) => string | null;
  /** Resolve a userId to a git identity (sync cache read). null → fall back to agent. */
  resolveGitIdentity?: (userId: string) => { name: string; email: string } | null;
  /** Extra environment variables scoped to a specific job terminal. */
  getJobEnv?: (jobId: string) => Record<string, string>;
  /**
   * Extra environment for a JOB's terminal from the edition's coder-launch
   * rules (agentSafety/coderShellGuard.ts): the bash guard that keeps an
   * unconfined terminal's `claude`/`codex` out of bypass mode and adds the
   * approval-gate hook. `confined` is whether this terminal was wrapped in
   * the sandbox. Absent: nothing (Cloud).
   */
  coderShellGuard?: (ctx: { jobId: string; projectId: string | null; confined: boolean; cwd: string }) => Record<string, string>;
  /**
   * Reaps a closed terminal's full process subtree — including children the
   * agent detached from the shell (`nohup`/`setsid`/daemonized) that survive
   * the shell's SIGHUP and would otherwise leak memory until the machine is
   * recreated. Defaults to a real `/proc`-scanning reaper (no-op off Linux).
   * Injected in tests.
   */
  processReaper?: TerminalProcessReaper;
  /**
   * Reads every session's activity (foreground process, Claude conversation)
   * from the process tree. Defaults to a real `/proc` walk; injected in tests.
   */
  stateProbe?: TerminalStateProbe;
  /** How often the activity of live sessions is re-read. */
  stateProbeIntervalMs?: number;
  /**
   * How often a `watchForInput` session is checked for a process waiting to
   * read it. Slower than the activity probe on purpose: the check reads every
   * thread's syscall (and may run `stty`), and a question nobody has answered
   * for a few seconds loses nothing by being noticed seconds later. An answer
   * is still noticed at once — any output ends a wait on the next activity
   * tick, checked or not.
   */
  inputWaitProbeIntervalMs?: number;
  /** HOME an unconfined terminal's `claude` writes its registry under. Defaults to the server's. */
  claudeHomeDir?: string;
  /**
   * The directories RunHQ makes job checkouts in (the project base, the
   * worktree root). An unconfined coder's folder trust is recorded once for
   * the one holding its cwd, not once per per-ticket worktree.
   */
  jobCheckoutRoots?: () => readonly string[];
  /**
   * The Claude Code session id pre-assigned to a job's coder, so a terminal's
   * conversation can be identified from documented inputs alone. Null when
   * the job has none.
   */
  /**
   * The claude session id pre-assigned to a job's coder, `null` when the job
   * has none (memoised per session either way — a job's task never changes),
   * or `undefined` when the job cannot be read yet (asked again next probe).
   */
  expectedClaudeSessionId?: (jobId: string) => string | null | undefined;
}

/**
 * Default activity probe: one `/proc` read of the sessions' own process
 * subtrees (not the whole machine) for every session.
 */
const defaultStateProbe: TerminalStateProbe = (targets) => probeTerminals(snapshotProcSubtrees(targets.map((t) => t.ptyPid)), targets);

const DEFAULT_STATE_PROBE_INTERVAL_MS = 2_000;

/** See {@link TerminalSessionManagerConfig.inputWaitProbeIntervalMs}. */
export const DEFAULT_INPUT_WAIT_PROBE_INTERVAL_MS = 10_000;

/**
 * TerminalSessionManager manages multiple interactive terminal sessions.
 *
 * Events:
 * - 'output': (sessionId: string, data: string) - Terminal output data
 * - 'exit': (sessionId: string, code: number, signal: number) - Terminal process
 *   exited. `code` follows the POSIX shell convention: a process killed by
 *   signal N reports `128 + N` (see {@link exitCodeFor}), so a signal death is
 *   never mistaken for a clean exit. `signal` is the raw signal number (0 when
 *   the process exited on its own).
 * - 'error': (sessionId: string, error: string) - Terminal error
 * - 'resized': (sessionId: string, cols: number, rows: number) - The PTY's size
 *   changed. A point in the 'output' stream: every byte drawn at the old size
 *   was emitted before it, every byte after it is drawn at the new size — so a
 *   viewer that sizes its xterm from this event alone parses each byte at the
 *   width it was drawn for. Emitted only on change, whoever asked for it.
 * - 'state': (sessionId: string, state: TerminalSessionState) - The session's
 *   activity changed: a process started or ended in it, a `claude` appeared or
 *   its conversation became known. Emitted only on change, from the periodic
 *   probe (see config.stateProbe).
 * - 'input-wait': (sessionId: string, wait: TerminalInputWait | null) - A
 *   session created with `watchForInput` started (or stopped) waiting for
 *   someone to type. Also reflected in its 'state'.
 */
export class TerminalSessionManager extends EventEmitter {
  private sessions: Map<string, TerminalSession> = new Map();
  private config: {
    defaultCwd: string;
    defaultCols: number;
    defaultRows: number;
    shell: string;
    extraEnv: Record<string, string>;
    dataDir: string;
    sandboxSpawnService?: SandboxSpawnService;
    getSandboxParams?: TerminalSessionManagerConfig['getSandboxParams'];
    ptySpawn: PtySpawnFn;
    getJobOwnerUserId?: (jobId: string) => string | null;
    resolveGitIdentity?: (userId: string) => { name: string; email: string } | null;
    getJobEnv?: (jobId: string) => Record<string, string>;
    coderShellGuard?: TerminalSessionManagerConfig['coderShellGuard'];
    stateProbe: TerminalStateProbe;
    stateProbeIntervalMs: number;
    inputWaitProbeIntervalMs: number;
    claudeHomeDir: string;
    jobCheckoutRoots?: () => readonly string[];
    /**
   * The claude session id pre-assigned to a job's coder, `null` when the job
   * has none (memoised per session either way — a job's task never changes),
   * or `undefined` when the job cannot be read yet (asked again next probe).
   */
  expectedClaudeSessionId?: (jobId: string) => string | null | undefined;
  };
  /** Runs while at least one session exists; see {@link probeActivity}. */
  private stateProbeTimer: ReturnType<typeof setInterval> | null = null;
  /** Reaps a closed terminal's detached descendants. See config.processReaper. */
  private readonly processReaper: TerminalProcessReaper;
  /** Directory for persisted scrollback files, or null if persistence is disabled. */
  private scrollbackDir: string | null = null;
  /**
   * Server-private directory for `injectEnv`'s transient env files.
   *
   * Deliberately NOT `<dataDir>/sessions/<agentId>` — that is the agent's own
   * working directory, which is listed and read over the agent-files HTTP API.
   * A secret-bearing file there would be fetchable by anyone who can browse the
   * agent's files, and sweeping `env-*.sh` out of it could delete a file the
   * user actually owns. This directory is ours alone.
   */
  private envDir: string;
  /** Parent of {@link envDir}; holds one sub-directory per server process. */
  private envRoot!: string;
  /**
   * Env staging files written by `injectEnv` that we have not confirmed gone.
   * Each self-deletes when the shell sources it; this set is the backstop for
   * the ones a busy shell never got to, swept when the session closes.
   */
  private envStagingFiles = new Set<string>();
  /** Debounce timers for scrollback persistence, keyed by sessionId. */
  private persistTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();
  /** When true, terminal exits don't modify scrollback files (server is shutting down). */
  private shuttingDown = false;

  constructor(config: TerminalSessionManagerConfig = {}) {
    super();
    const isWindows = process.platform === 'win32';

    // Detect available shell - prefer bash on Windows (PowerShell aliases like ? break CLIs),
    // then user's SHELL, then zsh (macOS default), then bash, then sh
    let defaultShell: string;
    if (isWindows) {
      // Prefer Git Bash over PowerShell - PowerShell's ? alias (Where-Object)
      // breaks interactive CLIs like Claude Code that use ? in their prompts
      const gitBashPaths = [
        'C:\\Program Files\\Git\\bin\\bash.exe',
        'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
      ];
      const gitBash = gitBashPaths.find(p => fs.existsSync(p));
      defaultShell = gitBash ?? 'powershell.exe';
    } else if (process.env.SHELL) {
      defaultShell = process.env.SHELL;
    } else if (fs.existsSync('/bin/zsh')) {
      // macOS default shell
      defaultShell = '/bin/zsh';
    } else {
      // Check if bash exists, otherwise use sh (guaranteed on all Unix)
      defaultShell = fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
    }

    this.config = {
      defaultCwd: config.defaultCwd ?? os.homedir(),
      defaultCols: config.defaultCols ?? 120,
      defaultRows: config.defaultRows ?? 30,
      shell: config.shell ?? defaultShell,
      extraEnv: config.extraEnv ?? {},
      dataDir: config.dataDir ?? '',
      sandboxSpawnService: config.sandboxSpawnService,
      getSandboxParams: config.getSandboxParams,
      ptySpawn: config.ptySpawn ?? defaultPtySpawn,
      getJobOwnerUserId: config.getJobOwnerUserId,
      resolveGitIdentity: config.resolveGitIdentity,
      getJobEnv: config.getJobEnv,
      coderShellGuard: config.coderShellGuard,
      stateProbe: config.stateProbe ?? defaultStateProbe,
      stateProbeIntervalMs: config.stateProbeIntervalMs ?? DEFAULT_STATE_PROBE_INTERVAL_MS,
      inputWaitProbeIntervalMs: config.inputWaitProbeIntervalMs ?? DEFAULT_INPUT_WAIT_PROBE_INTERVAL_MS,
      claudeHomeDir: config.claudeHomeDir ?? process.env.HOME ?? os.homedir(),
      jobCheckoutRoots: config.jobCheckoutRoots,
      expectedClaudeSessionId: config.expectedClaudeSessionId,
    };

    this.processReaper = config.processReaper ?? new TerminalProcessReaper();

    // Namespaced by PID so the startup sweep can tell OUR files from those of
    // another server process that may still be alive and have a `. <file>` line
    // queued in one of its shells. Deleting that would make the source fail and
    // the command behind it run with its secrets unset.
    this.envRoot = config.dataDir
      ? path.resolve(config.dataDir, 'terminal-env')
      : path.join(os.tmpdir(), 'runhq-terminal-env');
    this.envDir = path.join(this.envRoot, String(process.pid));
    try {
      fs.mkdirSync(this.envDir, { recursive: true, mode: 0o700 });
      // mkdir's mode is masked by the umask — force both levels.
      fs.chmodSync(this.envRoot, 0o700);
      fs.chmodSync(this.envDir, 0o700);
    } catch (e) {
      console.error('[TerminalSessionManager] Failed to create env staging dir:', e);
    }

    // A crash can leave injectEnv staging files behind (nothing sourced them,
    // and neither close() nor onExit ran). They hold secret values, so clear
    // them before serving anything — the shells they were meant for are gone.
    this.sweepOrphanedEnvStagingFiles();

    // Set up scrollback persistence directory
    if (config.dataDir) {
      this.scrollbackDir = path.join(config.dataDir, 'terminal-scrollback');
      try {
        fs.mkdirSync(this.scrollbackDir, { recursive: true });
      } catch (e) {
        console.error('[TerminalSessionManager] Failed to create scrollback dir:', e);
        this.scrollbackDir = null;
      }
    }

    console.log(`[TerminalSessionManager] Initialized with shell: ${this.config.shell}, scrollback persistence: ${this.scrollbackDir ? 'enabled' : 'disabled'}`);
  }

  /**
   * Update extra environment variables for new terminal sessions.
   * Useful for setting BROWSER after the server port is known.
   */
  setExtraEnv(env: Record<string, string>): void {
    this.config.extraEnv = { ...this.config.extraEnv, ...env };
  }

  /**
   * Create a new terminal session for an agent.
   */
  createSession(agentId: string, options?: {
    cwd?: string;
    cols?: number;
    rows?: number;
    shell?: string;
    label?: string;
    /** A person-given tab name to carry over (restore after restart). */
    title?: string | null;
    jobId?: string;
    /** Owning project id. When set together with `sandboxSpawnService` and
     *  `getSandboxParams` in config, the PTY is spawned through `bwrap` if the
     *  project's sandbox is enabled and not trusted. */
    projectId?: string;
    /** Diagnostic: identifies which code path created this session */
    source?: string;
    /** Pre-populate outputBuffer with saved scrollback (used during restore after restart). */
    initialScrollback?: string;
    /** Stable preview-command id if this session is spawned for a configured start command. */
    commandId?: string;
    /** Acting user for interactive (non-job) terminals — used for commit attribution. */
    userId?: string;
    /**
     * One-shot command mode. When provided, the shell runs this command
     * non-interactively (`shell -lc <command>`) and the PTY exits with the
     * command's exit code — turning the session into a streamed, run-to-
     * completion task (used by the Deploy tab). Output/exit events are emitted
     * exactly as for interactive sessions, so existing client viewers and the
     * WebSocket bridge work unchanged.
     */
    command?: string;
    /**
     * Extra environment variables merged into the PTY env (e.g. project Secret
     * Variables for a deploy command, or DEPLOY_* context). Applied after the
     * job env so callers can override it, but before the authoritative RUNHQ_*
     * runtime vars.
     */
    env?: Record<string, string>;
    /**
     * Report when the command stops to wait for someone to type — see
     * {@link TerminalSessionState.waitingForInput}. For one-shot commands that
     * run unwatched (a deploy); an interactive shell is always waiting at its
     * prompt, so there it would say nothing.
     */
    watchForInput?: boolean;
    /** The CPU class the command runs in (workloadPriority). Default `workload`; deploy runs pass `deploy`. */
    priority?: WorkloadPriority;
  }): string {
    // Every coder terminal — job kickoff, live coder, and the shells users type
    // `claude` into — is born here, so this is where the CLI's temp root gets
    // its ownership checked. One lstat(2) when healthy; see claudeTempDir.ts for
    // why it drifts in the first place.
    ensureClaudeTempDirOwnership();

    // Unguessable: a session id is a handle to someone's shell. Authorization never depends on it
    // (services/terminalAccess.ts), but nothing should be enumerable either.
    const sessionId = `terminal-${randomUUID()}`;
    // A private browser job's terminal runs only in its own tree.
    const cwd = cwdForJob(options?.jobId, options?.cwd ?? this.config.defaultCwd) ?? this.config.defaultCwd;
    const cols = options?.cols ?? this.config.defaultCols;
    const rows = options?.rows ?? this.config.defaultRows;
    const shell = options?.shell ?? this.config.shell;

    const isWindows = process.platform === 'win32';

    // Select shell args based on the shell type. One-shot command mode swaps the
    // interactive flag for `-c <command>` so the PTY runs the command to
    // completion and exits with its code (rest of the pipeline is identical).
    const oneShotCommand = options?.command?.trim() ? options.command : null;
    let shellArgs: string[];
    const shellLower = shell.toLowerCase();
    if (shellLower.includes('powershell')) {
      shellArgs = oneShotCommand
        ? ['-NoLogo', '-Command', oneShotCommand]
        : ['-NoLogo', '-NoExit'];
    } else if (shellLower.includes('cmd')) {
      shellArgs = oneShotCommand ? ['/c', oneShotCommand] : [];
    } else if (isWindows && shellLower.includes('bash')) {
      // Git Bash or WSL bash on Windows
      shellArgs = oneShotCommand ? ['--login', '-c', oneShotCommand] : ['--login', '-i'];
    } else if (shellLower.endsWith('/sh') || shellLower.endsWith('/ash')) {
      // Basic POSIX shells (Alpine uses ash/sh) - use -l for login shell
      shellArgs = oneShotCommand ? ['-l', '-c', oneShotCommand] : ['-l'];
    } else {
      // Unix shells (bash, zsh, fish, etc.)
      shellArgs = oneShotCommand ? ['--login', '-c', oneShotCommand] : ['--login', '-i'];
    }

    // Per-project filesystem sandbox: when enabled+untrusted, route the spawn
    // through `bwrap` so the shell (and all interactive descendants) sees only
    // the project tree + explicitly allowlisted host paths. The wrap covers
    // BOTH user-facing terminals AND the agent's Bash tool smart path, since
    // that path also funnels through createSession.
    let spawnCommand = shell;
    let spawnArgs = shellArgs;
    let spawnCwd = cwd;
    let sandboxApplied = false;
    // Whose process this is: a job's shell is the job's; a member's own terminal is the
    // member's; anything else is the service's. Read by the spawner only while jobs are isolated.
    const principal: Principal = options?.jobId
      ? jobPrincipal(options.jobId)
      : options?.userId
        ? memberPrincipal(options.userId)
        : { kind: 'service' };
    const isolation = currentIsolation();
    const principalHome = isolation?.active() ? isolation.homeFor(principal) : undefined;
    // Where a `claude` in this terminal keeps its registry: the per-agent coder
    // home when the shell is confined (bound over ~/.claude in there).
    let claudeHomeDir = this.config.claudeHomeDir;

    if ((options?.projectId || options?.jobId) && this.config.getSandboxParams && this.config.sandboxSpawnService) {
      const params = this.config.getSandboxParams(options.projectId, options.jobId);
      if (params && (params.state.strict || (params.state.enabled && !params.state.trusted))) {
        const sessionDir = this.config.dataDir
          ? path.resolve(this.config.dataDir, 'sessions', agentId)
          : undefined;
        const scrollbackDir = options.jobId && this.config.dataDir
          ? path.resolve(this.config.dataDir, 'terminal-scrollback', options.jobId)
          : undefined;

        // bwrap `--bind SRC DEST` fails hard ("Can't find source path …") when
        // SRC does not exist, which silently kills the confined PTY within ~2s
        // (a widget agent then shows no terminal). These dirs are otherwise
        // created lazily (scrollback) or never (session), so ensure they exist
        // BEFORE they're bound into the sandbox. Best-effort: a mkdir failure is
        // logged, not fatal — bwrap will surface the missing bind if it matters.
        //
        // The per-session env staging dir belongs in here too: it is bound like
        // the others, and `bwrap --bind` on a missing source aborts the spawn —
        // which would take out every sandboxed terminal, not just its secrets.
        for (const dir of [sessionDir, scrollbackDir, this.envDirForSession(sessionId)]) {
          if (!dir) continue;
          try {
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
          } catch (err) {
            console.error(`[TerminalSessionManager] failed to pre-create sandbox bind dir ${dir}:`, err);
          }
        }

        // Persistent per-agent coder HOME so a confined coder's Codex/Claude
        // sessions survive a restart (native `resume`). Created + seeded here,
        // bound in by SandboxSpawnService. Best-effort — falls back to the
        // ephemeral tmpfs path inside wrapCommand if this is unset/failed.
        let coderHomeDir: string | undefined;
        if (this.config.dataDir) {
          coderHomeDir = coderHomeDirFor(this.config.dataDir, agentId);
          try {
            // The dir claude runs in inside the sandbox — the same resolution
            // SandboxSpawnService uses for `--chdir` (cwd ?? worktree ?? project).
            // Pre-accepting trust for it stops the per-job "trust this folder?" prompt.
            const sandboxCwd = cwd ?? params.worktreePath ?? params.state.projectFolder;
            prepareCoderHome(coderHomeDir, process.env.HOME || '/root', sandboxCwd);
          } catch (err) {
            console.error(`[TerminalSessionManager] failed to prepare coder home ${coderHomeDir}:`, err);
            coderHomeDir = undefined;
          }
        }

        const wrapped = this.config.sandboxSpawnService.wrapCommand({
          state: params.state,
          command: shell,
          commandArgs: shellArgs,
          cwd,
          worktreePath: params.worktreePath,
          sessionDir,
          scrollbackDir,
          coderHomeDir,
          home: principalHome,
          // Without this bind, a sandboxed shell cannot see injectEnv's staging
          // file (it gets `--tmpfs /tmp`, a private empty /tmp), so secrets
          // would silently never reach it.
          //
          // Bound PER SESSION, not the whole staging root. Strict confinement
          // exists to contain UNTRUSTED (widget-origin) agents, and the root
          // holds every live session's staging files — binding it would let a
          // confined agent read another job's secrets, which is precisely what
          // both this fix and strict mode are for.
          envDir: this.envDirForSession(sessionId),
        });
        spawnCommand = wrapped.command;
        spawnArgs = wrapped.args;
        if (coderHomeDir) claudeHomeDir = coderHomeDir;
        // pty.spawn's cwd must exist on the host (the syscall is performed
        // before bwrap takes over). bwrap chdirs internally inside the
        // sandbox via --chdir, so we just need a real host path here.
        spawnCwd = params.worktreePath ?? params.state.projectFolder;
        sandboxApplied = true;
      }
    }

    // A job's coder that runs unconfined starts as an unwatched interactive
    // `claude` in this shell's HOME: pre-accept the first-run screens that would
    // otherwise hold it forever (onboarding, the bypass-mode consent, folder
    // trust) — what the confined path seeds into the per-agent home above.
    // Trust goes to the checkout root holding the cwd, so it is written once,
    // not per worktree.
    if (options?.jobId && !sandboxApplied) {
      const coderHome = principalHome ?? this.config.claudeHomeDir;
      try {
        prepareUnconfinedCoderHome(coderHome, trustFolderFor(cwd, this.config.jobCheckoutRoots?.() ?? []));
      } catch (err) {
        console.error(`[TerminalSessionManager] failed to prepare coder home ${coderHome} for job ${options.jobId}:`, err);
      }
    }

    console.log(`[TerminalSessionManager] Spawning shell: ${shell} with args: ${JSON.stringify(shellArgs)}, cwd: ${cwd}, sandbox: ${sandboxApplied}`);

    // Spawn PTY using node-pty for proper terminal support (or the injected
    // stub during tests — see PtySpawnFn).
    const ptyProcess = this.config.ptySpawn(spawnCommand, spawnArgs, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: spawnCwd,
      principal,
      priority: options?.priority,
      env: (() => {
        // Strip server-internal secrets that should never leak to user terminals
        const cleanEnv = stripServerSecrets();

        // Resolve commit attribution: author = the acting human (job owner, else
        // the connecting user); committer = the agent. Absent identity → no GIT_*
        // overrides: git uses the checkout's own user.name/email if one is
        // configured (setting env here would override it), and REFUSES to commit
        // if none is ("Author identity unknown") — so an unresolved owner is a
        // real failure; UserIdentityService logs why.
        const ownerUserId = options?.jobId
          ? this.config.getJobOwnerUserId?.(options.jobId) ?? null
          : options?.userId ?? null;
        const identity = ownerUserId ? this.config.resolveGitIdentity?.(ownerUserId) ?? null : null;
        const identityEnv = gitIdentityEnv(identity);
        // A job's shell carries its job's attribution (jobShellEnv); any other terminal says it is one, so a
        // `claude` a person runs there is told apart in the usage ledger (coderUsageAttribution.ts).
        const jobEnv = options?.jobId
          ? this.config.getJobEnv?.(options.jobId) ?? {}
          : callSourceEnv('terminal', this.config.extraEnv.ANTHROPIC_CUSTOM_HEADERS ?? cleanEnv.ANTHROPIC_CUSTOM_HEADERS);

        return {
          ...cleanEnv,
          SHELL: process.env.SHELL || shell,
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
          ...this.config.extraEnv,
          // Identity + RUNHQ_* come AFTER extraEnv so they stay authoritative
          // (extraEnv is server-wide config and must never clobber attribution).
          ...identityEnv,
          ...jobEnv,
          ...(options?.jobId && this.config.coderShellGuard
            ? this.config.coderShellGuard({ jobId: options.jobId, projectId: options.projectId ?? null, confined: sandboxApplied && this.config.sandboxSpawnService!.confinesAgents(), cwd })
            : {}),
          ...(options?.env ?? {}),
          RUNHQ_AGENT_ID: agentId,
          RUNHQ_TERMINAL_ID: sessionId,
          RUNHQ_HOOKS_PORT: process.env.PORT || '3001',
        } as Record<string, string>;
      })(),
    });

    const sessionJobId: string | null = options?.jobId ?? null;
    const session: TerminalSession = {
      id: sessionId,
      agentId,
      jobId: sessionJobId,
      principal,
      sandboxApplied,
      pty: ptyProcess,
      cwd,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      lastOutputAt: 0,
      lastByteAt: 0,
      awaitingFirstInput: !oneShotCommand,
      lastResizeAt: 0,
      cols,
      rows,
      outputBuffer: '',
      label: options?.label ?? this.nextDefaultLabel(sessionJobId),
      title: normalizeTerminalTitle(options?.title),
      commandId: options?.commandId,
      lastCommand: null,
      outputBytesInWindow: 0,
      windowStartAt: Date.now(),
      detectedCli: null,
      interruptedAt: null,
      cleanLog: '',
      cleanLineCount: 0,
      lastWriteCleanLogPos: 0,
      outputSeq: 0,
      visibleScreenMemo: null,
      expectedClaudeSessionIdMemo: undefined,
      pendingOutput: '',
      outputFlushTimer: null,
      screen: null,
      snapshotHold: false,
      heldResize: null,
      hasRestoredScrollback: false,
      claudeHomeDir,
      activity: null,
      watchForInput: options?.watchForInput === true,
      lastInputProbeAt: 0,
      waitingForInput: null,
    };

    // Pre-populate with saved scrollback (e.g. restored after server restart)
    if (options?.initialScrollback) {
      session.outputBuffer = this.restoredScrollback(options.initialScrollback);
      session.hasRestoredScrollback = true;
    } else {
      session.screen = new TerminalScreenModel({ cols, rows });
    }

    this.sessions.set(sessionId, session);
    this.setupPtyHandlers(session);
    this.ensureStateProbe();

    const existingCount = this.getSessionsForAgent(agentId).length;
    console.log(`[TerminalSessionManager] Created session ${sessionId} for agent ${agentId} (${cols}x${rows}) source=${options?.source || 'unknown'} label="${session.label}" jobId=${session.jobId} projectId=${options?.projectId ?? 'none'} commandId=${options?.commandId ?? 'none'} sandbox=${sandboxApplied} totalForAgent=${existingCount}`);
    return sessionId;
  }

  /**
   * Set up PTY event handlers (output buffering, exit handling, AI CLI detection).
   */
  private setupPtyHandlers(session: TerminalSession): void {
    const { id: sessionId, pty: ptyProcess } = session;

    // Handle PTY output
    ptyProcess.onData((data: string) => {
      const now = Date.now();
      session.lastActivityAt = now;
      // Suppress lastOutputAt for output that is not work: a shell starting up
      // (see `awaitingFirstInput`), and the prompt redraw that follows a resize.
      // Without this, selecting a job (which triggers terminal fit/resize)
      // falsely transitions the job to "working".
      //
      // Startup is judged by input, not by time since the spawn: `now` is when
      // this callback RUNS, and at server boot every active job's terminal is
      // respawned while the rest of startup holds the event loop for seconds.
      // A clock-based grace let each restored shell's first prompt through as
      // work — the monitor then woke every resting job and paid a stall
      // assessment (a model call) for each, on every boot.
      const POST_RESIZE_GRACE_MS = 2000;
      const isResizeNoise = session.lastResizeAt > 0 && (now - session.lastResizeAt) < POST_RESIZE_GRACE_MS;
      if (!isResizeNoise && !session.awaitingFirstInput) {
        session.lastOutputAt = now;
      }
      session.lastByteAt = now;
      session.outputSeq++;

      // Track output rate within sliding window
      if (now - session.windowStartAt > ACTIVITY_WINDOW_MS) {
        session.outputBytesInWindow = 0;
        session.windowStartAt = now;
      }
      session.outputBytesInWindow += data.length;

      // Auto-detect AI CLIs (check first 2KB of output, then periodically)
      if (!session.detectedCli && session.outputBuffer.length < 8192) {
        for (const cli of AI_CLI_PATTERNS) {
          if (cli.pattern.test(data) || cli.pattern.test(session.outputBuffer.slice(-500) + data)) {
            session.detectedCli = cli.name;
            console.log(`[TerminalSessionManager] Detected AI CLI "${cli.name}" in session ${sessionId}`);
            this.emit('cli-detected', sessionId, cli.name, cli.icon);
            break;
          }
        }
      }

      // Add to buffer (with size limit)
      session.outputBuffer += data;
      if (session.outputBuffer.length > MAX_OUTPUT_BUFFER_SIZE) {
        // Truncate from the front, but cut at a newline boundary to avoid
        // starting replay mid-line or mid-escape-sequence
        let truncated = session.outputBuffer.slice(-MAX_OUTPUT_BUFFER_SIZE);
        const firstNewline = truncated.indexOf('\n');
        if (firstNewline > 0 && firstNewline < 1024) {
          truncated = truncated.slice(firstNewline + 1);
        }
        session.outputBuffer = truncated;
      }

      // Schedule debounced scrollback persist to disk
      this.schedulePersist(session);

      // Append ANSI-stripped text to clean log (for agent reads)
      // Comprehensive stripping: CSI sequences (including private modes like ?2026h),
      // OSC sequences (terminal title etc.), single-char escapes, and other control codes
      const stripped = this.stripAnsi(data);
      if (stripped.length > 0) {
        session.cleanLog += stripped;
        for (let i = stripped.indexOf('\n'); i !== -1; i = stripped.indexOf('\n', i + 1)) session.cleanLineCount++;
        if (session.cleanLog.length > MAX_CLEAN_LOG_SIZE) {
          // Truncate from front at newline boundary
          const prevLength = session.cleanLog.length;
          let trimmed = session.cleanLog.slice(-MAX_CLEAN_LOG_SIZE);
          const nl = trimmed.indexOf('\n');
          if (nl > 0 && nl < 1024) trimmed = trimmed.slice(nl + 1);
          const bytesRemoved = prevLength - trimmed.length;
          session.cleanLog = trimmed;
          // Adjust write watermark to account for truncated bytes
          session.lastWriteCleanLogPos = Math.max(0, session.lastWriteCleanLogPos - bytesRemoved);
        }
      }

      // Batch output: accumulate PTY chunks and flush once per interval
      // to reduce WebSocket frame count during heavy streaming
      session.pendingOutput += data;
      this.scheduleOutputFlush(session, OUTPUT_BATCH_INTERVAL_MS);
    });

    // Handle PTY exit
    ptyProcess.onExit(({ exitCode, signal }) => {
      // The shell is gone — anything it never sourced is a secret file with no
      // remaining reader. Drop it.
      this.sweepEnvStagingFiles(sessionId);
      const timeSinceCreation = Date.now() - session.createdAt;
      const lastOutput = session.outputBuffer.slice(-500); // Last 500 chars for debugging
      console.log(`[TerminalSessionManager] Session ${sessionId} exited: code=${exitCode}, signal=${signal}, lifetime=${timeSinceCreation}ms`);
      if (timeSinceCreation < 2000) {
        console.error(`[TerminalSessionManager] WARNING: Session ${sessionId} died within 2s of creation. Shell may have failed to start.`);
        console.error(`[TerminalSessionManager] Last output before exit: ${lastOutput || '(empty)'}`);
      }
      // Clean up persist timer
      const persistTimer = this.persistTimers.get(sessionId);
      if (persistTimer) {
        clearTimeout(persistTimer);
        this.persistTimers.delete(sessionId);
      }
      // A process that is gone waits for nothing: end the wait before the exit.
      if (session.waitingForInput) {
        session.waitingForInput = null;
        this.emit('input-wait', sessionId, null);
      }
      this.emit('exit', sessionId, exitCodeFor(exitCode, signal), signal ?? 0);
      this.sessions.delete(sessionId);
      this.ensureStateProbe();
      // During shutdown, don't touch scrollback files — the debounced writes already
      // saved the correct state, and sequential onExit handlers would corrupt it.
      // Only clean up scrollback during normal operation (user typed `exit`, etc.).
      if (!this.shuttingDown && session.jobId) {
        const remaining = this.getSessionsByJob(session.jobId);
        if (remaining.length > 0) {
          this.persistScrollback(remaining[0]);
        } else {
          this.deleteJobScrollback(session.jobId);
        }
      }
    });
  }

  /**
   * Export env vars into a live session's shell WITHOUT their values ever
   * passing through the PTY.
   *
   * A pty echoes everything typed into it. Writing `export TOKEN=<value>` puts
   * the raw value straight back on the session's data stream, from where it
   * fans out to the live terminal websocket, the scrollback we persist to disk
   * and replay on reconnect, and the ANSI-stripped clean log agents read — none
   * of which pass through the workflow Redactor. (Worse: bash's readline redraw
   * splits the echoed token with erase sequences, so masking it on the way out
   * is not reliable either.) So the values must not be typed in the first place.
   *
   * Instead we write the `export` lines to a 0600 file in our own 0700
   * directory and type only its PATH. The file's last line deletes itself as it
   * is sourced, so the values exist on disk only between the write and the shell
   * reading it. The shell ends up with exactly the same environment; the PTY
   * only ever sees a filename.
   *
   * The file lives in `this.envDir` (`<dataDir>/terminal-env`), which is bound
   * into the bwrap namespace explicitly: a sandboxed shell gets `--tmpfs /tmp`,
   * i.e. a private empty /tmp, so a file dropped in the host's temp dir would be
   * invisible to it. It is NOT the agent's session dir — that one is served over
   * the agent-files HTTP API.
   *
   * `unset` names are removed from the shell's environment in the same pass. A
   * session outlives any one caller (workflow nodes share a terminal, and the
   * user keeps typing in it), so clearing what this caller is NOT entitled to
   * is what makes the injected scope an actual boundary rather than a hint.
   *
   * THREAT MODEL — what this does and does not defend against. It closes the
   * disclosure channels: the terminal a user watches, the scrollback we persist
   * and replay, the clean log we hand to agents, and the workflow event stream.
   * It does NOT defend against a hostile process already running as the same UID
   * inside the container, which can read the staging file during the brief window
   * before the shell sources it. Note that such a process cannot recover the
   * secret from `/proc/<shell-pid>/environ` — that only exposes a process's
   * INITIAL environment, not what the shell exported later (verified) — but it
   * CAN read `/proc/<child-pid>/environ` of any command the shell then runs with
   * the secret (`gh`, `curl`, …), which is unavoidable if the secret is to be
   * usable at all. Same-UID isolation is not something this layer can provide;
   * it would take running terminals under a separate uid.
   *
   * Returns false if the session is gone or the file could not be staged.
   */
  injectEnv(sessionId: string, env: Record<string, string>, unset: string[] = []): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) {
      console.warn(`[TerminalSessionManager] injectEnv: session not found: ${sessionId}`);
      return false;
    }
    const names = Object.keys(env);
    if (names.length === 0 && unset.length === 0) return true;

    // `unset` names carry NO secret material, so they go straight down the PTY.
    // This is deliberate and load-bearing: clearing a secret a caller is not
    // entitled to must NOT depend on the staging file below being read. If it
    // did, a shell that is busy (a foreground `sleep 90`, a TUI) would queue the
    // source line, and any failure to consume it would leave a previous node's
    // secret live in the shell for a node that never declared it.
    let ok = true;
    if (unset.length > 0) {
      ok = this.write(sessionId, `unset ${unset.join(' ')}\r`) && ok;
    }
    if (names.length === 0) return ok;

    let file: string;
    try {
      const dir = this.envDirForSession(sessionId);
      // Isolate jobs: a non-sandboxed shell runs as the session's own uid and must be
      // able to READ a 0600 file here, but the directory stays ROOT-owned — never chowned to the job — or the job
      // could swap the file name for a symlink to a root file between our stat and our chown. 0711 lets the account
      // traverse to the exact file; it cannot list or create here. A sandboxed shell gets the dir bound in instead.
      const isolation = currentIsolation();
      const handTo = !session.sandboxApplied && isolation?.active() && session.principal.kind !== 'service'
        ? isolation.accountFor(session.principal)
        : null;
      fs.mkdirSync(dir, { recursive: true, mode: handTo ? 0o711 : 0o700 });
      fs.chmodSync(dir, handTo ? 0o711 : 0o700); // mkdir's mode is umask-masked; force it, and keep the dir root-owned
      file = path.join(dir, `env-${randomUUID()}.sh`);
      const body =
        [
          ...names.map(n => `export ${n}=${shellEscape(env[n])}`),
          // Best-effort self-delete once sourced. Under isolation the dir is root-owned, so the job cannot unlink here
          // (the dir has no group/other write); the file is swept on session close/startup instead. Harmless: the
          // file is 0600, owned by that job, so only it and root could ever read it.
          `command rm -f ${shellEscape(file)} 2>/dev/null || true`,
        ].join('\n') + '\n';
      // Create the file fresh and set its mode/owner on the FD (never a path the job could swap): O_EXCL|O_NOFOLLOW
      // in a root-owned dir, fchmod/fchown on the descriptor (writeFileForAccount). The job (or root) reads it; root
      // alone, or the job, ever owns it.
      const target = handTo ?? { uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
      writeFileForAccount(file, body, target.uid, target.gid, 0o600);
    } catch (err) {
      console.error(`[TerminalSessionManager] injectEnv: failed to stage env for ${sessionId}:`, err);
      return false;
    }

    // The only thing that crosses the PTY is the path.
    this.envStagingFiles.add(file);
    ok = this.write(sessionId, `. ${shellEscape(file)}\r`) && ok;

    // NOTE: deliberately NO unlink-on-a-timer here. A timed delete races the
    // shell: if it is busy, the `. <file>` line sits queued, and deleting the
    // file out from under it means the exports never land — while the command
    // that needs them has already been queued behind it and would run with the
    // vars expanding to empty strings. The file self-deletes when sourced
    // (normal path, milliseconds); anything still around is swept when the
    // session closes and on startup.
    return ok;
  }

  /**
   * Clear injectEnv staging files left behind by a previous process (a crash or
   * hard kill, where neither the shell's self-delete nor our close/exit sweep
   * ran). Those shells died with the process that owned them, so nothing is
   * left to read the files — and they hold secret values.
   *
   * A dir whose pid is still ALIVE is left alone: that process may have a
   * `. <file>` line queued in a busy shell, and deleting the file would make the
   * source fail while the command behind it ran on with its secrets unset.
   *
   * Except past STALE_ENV_DIR_MS. Pids get recycled, so "alive" can be some
   * unrelated process that happens to hold the number a dead server left behind
   * — and we would then skip that dir forever, leaving secrets on disk
   * indefinitely. Nothing legitimately needs a staging file this long after it
   * was written (the shell it was queued for would have drained it), so age
   * overrides liveness and bounds the worst case.
   */
  private sweepOrphanedEnvStagingFiles(): void {
    let removed = 0;
    const now = Date.now();
    try {
      for (const entry of fs.readdirSync(this.envRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(this.envRoot, entry.name);

        // Our OWN pid's dir is swept too, not skipped — but only by the FIRST
        // manager constructed in this process. At that moment no session exists
        // anywhere in the process, so anything in that dir must be what a
        // CRASHED predecessor holding the same pid left behind; skipping it
        // (the pid looks "alive" — it's us) would strand its secrets forever.
        //
        // A LATER manager in the same process must not touch it: a sibling
        // manager may have live sessions with a `. <file>` line still queued,
        // and deleting those files would make the source fail while the command
        // behind it ran on with its secrets unset.
        if (entry.name === String(process.pid)) {
          if (ownPidDirSwept) continue;
          removed += purgeEnvDirTree(dir, { keepRoot: true });
          continue;
        }

        const pid = Number(entry.name);
        const alive = Number.isInteger(pid) && pid > 0 && isProcessAlive(pid);
        if (alive) {
          let ageMs = Infinity;
          try { ageMs = now - fs.statSync(dir).mtimeMs; } catch { /* gone */ }
          if (ageMs < STALE_ENV_DIR_MS) continue; // genuinely live — leave it be
        }

        removed += purgeEnvDirTree(dir, { keepRoot: false });
      }
    } catch {
      // Root not there yet (fresh install) — nothing to sweep.
    }
    ownPidDirSwept = true;
    if (removed > 0) {
      console.warn(`[TerminalSessionManager] Swept ${removed} orphaned env staging file(s) from dead process(es).`);
    }
  }

  /**
   * The staging directory bound into THIS session's sandbox namespace.
   *
   * One directory per session, not one for the whole process. Strict
   * confinement exists to contain untrusted (widget-origin) agents, and the
   * staging root holds every live session's secret files — binding the root
   * would hand a confined agent every other job's credentials, defeating both
   * strict mode and the per-node secret scoping this whole change is about.
   */
  private envDirForSession(sessionId: string): string {
    return path.join(this.envDir, sessionId);
  }

  /** Remove any env staging files this session never got around to sourcing. */
  private sweepEnvStagingFiles(sessionId: string): void {
    for (const file of [...this.envStagingFiles]) {
      if (path.dirname(file) !== this.envDirForSession(sessionId)) continue;
      this.envStagingFiles.delete(file);
      try {
        fs.unlinkSync(file);
        console.warn(
          `[TerminalSessionManager] env file for ${sessionId} was never sourced (shell busy?) — ` +
            'removed on session close. Those secrets were NOT applied to that shell.',
        );
      } catch {
        // Already gone — the shell sourced it. This is the normal path.
      }
    }
    // The session is over; its (now empty) staging dir goes with it.
    try { fs.rmdirSync(this.envDirForSession(sessionId)); } catch { /* absent or not empty */ }
  }

  /**
   * Write input data to a terminal session.
   */
  write(sessionId: string, data: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) {
      console.warn(`[TerminalSessionManager] Session not found: ${sessionId}`);
      return false;
    }

    session.lastActivityAt = Date.now();
    session.awaitingFirstInput = false;

    try {
      session.pty.write(data);
      // Ctrl+C is a stop request the moment it is typed — independent of how, or
      // whether, the process eventually dies from it. A command that traps SIGINT
      // and exits 0 leaves NO trace of the interrupt in its exit status, so a
      // consumer that needs to know this PTY was asked to stop (DeployService)
      // cannot recover it after the fact. It is only knowable here, so record it
      // on the session — which is exactly as long-lived as the fact it describes.
      if (data.includes(ETX)) session.interruptedAt = Date.now();
      return true;
    } catch (err) {
      console.error(`[TerminalSessionManager] Write error for ${sessionId}:`, err);
      return false;
    }
  }

  /**
   * Resize a terminal session (node-pty sends the process SIGWINCH), and
   * announce it in the output stream — see the 'resized' event.
   *
   * Asked for while a snapshot is being taken, it is applied right after the
   * snapshot has been delivered: the snapshot is of the size it started at.
   */
  resize(sessionId: string, cols: number, rows: number): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return false;
    }
    if (session.snapshotHold) {
      session.heldResize = { cols, rows };
      return true;
    }
    return this.applyResize(session, cols, rows);
  }

  private applyResize(session: TerminalSession, cols: number, rows: number): boolean {
    if (session.cols === cols && session.rows === rows) return true;

    // The bytes the PTY drew at the old size go out (and into the model) before
    // the size changes, so every viewer parses them at the width they were for.
    this.flushOutputNow(session);
    try {
      session.pty.resize(cols, rows);
    } catch (e) {
      console.debug('[TerminalSessionManager] resize failed:', e);
      return false;
    }
    console.log(`[TerminalSessionManager] Resized session ${session.id} to ${cols}x${rows}`);
    session.cols = cols;
    session.rows = rows;
    session.lastResizeAt = Date.now();
    // First resize after a scrollback restore signals the session has rejoined a
    // live client. Re-enable the alt-screen replay optimization from now on.
    if (session.hasRestoredScrollback) {
      session.hasRestoredScrollback = false;
    }
    session.screen?.resize(cols, rows);
    this.emit('resized', session.id, cols, rows);
    return true;
  }

  /**
   * Close a terminal session.
   */
  close(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }

    // Never leave a secret-bearing staging file behind for a shell that is
    // about to stop existing.
    this.sweepEnvStagingFiles(sessionId);

    // Flush any pending batched output before closing
    this.flushOutputNow(session);
    session.screen?.dispose();
    session.screen = null;

    // Clean up persist timer
    const persistTimer = this.persistTimers.get(sessionId);
    if (persistTimer) {
      clearTimeout(persistTimer);
      this.persistTimers.delete(sessionId);
    }

    try {
      session.pty.kill();
    } catch (err) {
      console.error(`[TerminalSessionManager] Error closing session ${sessionId}:`, err);
    }

    // pty.kill() only SIGHUPs the shell. Well-behaved foreground/background jobs
    // die (interactive bash relays the hangup), but anything the agent detached
    // — nohup/setsid/daemonized dev servers — survives and keeps holding memory
    // after the job is closed. Reap that whole subtree by its inherited
    // RUNHQ_* env tags (SIGTERM, then SIGKILL for stragglers). Sandboxed
    // sessions are already fully reaped when the bwrap PID namespace collapses,
    // and carry the same tags, so this is a harmless no-op there.
    const reaped = this.processReaper.reap({
      RUNHQ_AGENT_ID: session.agentId,
      RUNHQ_TERMINAL_ID: sessionId,
    });

    this.sessions.delete(sessionId);
    this.ensureStateProbe();
    console.log(`[TerminalSessionManager] Closed session ${sessionId}${reaped > 0 ? ` (reaped ${reaped} descendant process(es))` : ''}`);

    // After removing this session, update persisted state for the job:
    // re-persist remaining sessions, or clean up if this was the last one.
    if (session.jobId) {
      const remaining = this.getSessionsByJob(session.jobId);
      if (remaining.length > 0) {
        this.persistScrollback(remaining[0]);
      } else {
        this.deleteJobScrollback(session.jobId);
      }
    }
  }

  /**
   * Close all sessions for an agent.
   */
  closeAllForAgent(agentId: string): void {
    for (const [sessionId, session] of this.sessions) {
      if (session.agentId === agentId) {
        this.close(sessionId);
      }
    }
  }

  /**
   * Persist all terminal scrollback to disk before shutdown.
   * Must be called BEFORE closeAll() so the onExit handlers don't
   * corrupt the saved state as sessions are torn down sequentially.
   */
  prepareShutdown(): void {
    this.shuttingDown = true;

    // Cancel all pending debounce timers — we'll do a final sync now
    for (const timer of this.persistTimers.values()) {
      clearTimeout(timer);
    }
    this.persistTimers.clear();

    // Persist scrollback for every job that has live sessions
    const jobIds = new Set<string>();
    for (const session of this.sessions.values()) {
      if (session.jobId) jobIds.add(session.jobId);
    }
    for (const jobId of jobIds) {
      const sessions = this.getSessionsByJob(jobId);
      if (sessions.length > 0) {
        this.persistScrollback(sessions[0]);
      }
    }
    console.log(`[TerminalSessionManager] Shutdown: persisted scrollback for ${jobIds.size} job(s)`);
  }

  /**
   * Close all terminal sessions.
   */
  closeAll(): void {
    for (const sessionId of this.sessions.keys()) {
      this.close(sessionId);
    }
  }

  /**
   * Get session by ID.
   */
  getSession(sessionId: string): TerminalSession | undefined {
    return this.sessions.get(sessionId);
  }

  /**
   * Get all sessions for an agent.
   */
  getSessionsForAgent(agentId: string): TerminalSession[] {
    const sessions: TerminalSession[] = [];
    for (const session of this.sessions.values()) {
      if (session.agentId === agentId) {
        sessions.push(session);
      }
    }
    return sessions;
  }

  /**
   * Associate a session with a job. Called when an agent reuses a terminal
   * that was created before the job existed (e.g., auto-created terminals).
   */
  setSessionJobId(sessionId: string, jobId: string): void {
    const session = this.sessions.get(sessionId);
    if (session && session.jobId !== jobId) {
      console.log(`[TerminalSessionManager] Updating session ${sessionId} jobId: ${session.jobId} → ${jobId}`);
      session.jobId = jobId;
    }
  }

  /**
   * Get all sessions for a job.
   */
  getSessionsByJob(jobId: string): TerminalSession[] {
    const sessions: TerminalSession[] = [];
    for (const session of this.sessions.values()) {
      if (session.jobId === jobId) {
        sessions.push(session);
      }
    }
    return sessions;
  }

  /**
   * Find the most recently created live session for a job whose label
   * matches the given string. Sessions whose underlying PTY has exited
   * are excluded — a dead terminal is functionally absent. Returns
   * undefined if no match.
   *
   * Used by the workflow resolver: from the workflow's POV the parameter
   * is `terminalId`; internally it's matched against TerminalSession.label.
   *
   * Note: sessions are removed from `this.sessions` synchronously by both
   * `close()` and the PTY `onExit` handler, so any entry in the map is
   * guaranteed to be live — no extra exited-flag check is needed.
   */
  getSessionByLabel(jobId: string, label: string): TerminalSession | undefined {
    let best: TerminalSession | undefined;
    for (const s of this.sessions.values()) {
      if (s.jobId !== jobId) continue;
      if (s.label !== label) continue;
      if (!best || s.createdAt > best.createdAt) best = s;
    }
    return best;
  }

  /**
   * Compute the next available `terminal_<N>` label for a job, where N is
   * the smallest positive integer not currently used by a live session
   * with a label of the form `terminal_<positive-integer>` for that job.
   * Custom labels (e.g. "server", "tests") don't participate in this counter.
   */
  private nextDefaultLabel(jobId: string | null): string {
    const used = new Set<number>();
    for (const s of this.sessions.values()) {
      if (s.jobId !== jobId) continue;
      const match = s.label.match(NUMBERED_TERMINAL_LABEL_RE);
      if (match) used.add(parseInt(match[1], 10));
    }
    let n = 1;
    while (used.has(n)) n++;
    return `terminal_${n}`;
  }

  /**
   * Get session state.
   */
  getState(sessionId: string): TerminalSessionState | null {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return null;
    }
    // A session asked about before its first tick is probed on the spot, so a
    // client connecting right after creation never sees a placeholder.
    if (!session.activity) this.probeActivity([session]);
    return TerminalSessionManager.toState(session);
  }

  private static toState(session: TerminalSession): TerminalSessionState {
    const activity = session.activity ?? { foreground: null, claude: null, claudeUnidentified: false, codex: null, codexUnidentified: false, inputReader: null };
    return {
      cwd: session.cwd,
      title: session.title,
      isRunning: activity.foreground !== null,
      currentCommand: activity.foreground?.name ?? null,
      claude: activity.claude,
      claudeUnidentified: activity.claudeUnidentified,
      codex: activity.codex,
      codexUnidentified: activity.codexUnidentified,
      waitingForInput: session.waitingForInput,
    };
  }

  /**
   * Name (or, with null/blank, un-name) a terminal's tab. Announced like any
   * other state change, so every open client relabels the tab, and persisted
   * with the job's scrollback so the name survives a restart. Returns false
   * when there is no such session.
   */
  setTitle(sessionId: string, title: string | null): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    const next = normalizeTerminalTitle(title);
    if (next === session.title) return true;
    session.title = next;
    this.emit('state', session.id, TerminalSessionManager.toState(session));
    this.schedulePersist(session);
    return true;
  }

  /**
   * Start the activity probe when the first session appears, stop it when the
   * last one goes. Never keeps the process alive on its own.
   */
  private ensureStateProbe(): void {
    if (this.sessions.size > 0 && !this.stateProbeTimer) {
      this.stateProbeTimer = setInterval(() => this.probeActivity([...this.sessions.values()]), this.config.stateProbeIntervalMs);
      this.stateProbeTimer.unref?.();
    } else if (this.sessions.size === 0 && this.stateProbeTimer) {
      clearInterval(this.stateProbeTimer);
      this.stateProbeTimer = null;
    }
  }

  /**
   * Re-read the activity of `sessions` from the process tree in one pass and
   * announce the ones that changed. Runs on the timer and on demand
   * ({@link getState}, {@link probeNow}).
   */
  private probeActivity(sessions: TerminalSession[]): void {
    if (sessions.length === 0) return;
    const now = Date.now();
    const targets: ProbeTarget[] = [];
    // Sessions whose input-wait check is due this tick (its own, slower cadence).
    const inputChecked = new Set<string>();
    for (const session of sessions) {
      const ptyPid = session.pty.pid;
      if (typeof ptyPid !== 'number') continue;
      const inputDue = session.watchForInput && now - session.lastInputProbeAt >= this.config.inputWaitProbeIntervalMs;
      if (inputDue) inputChecked.add(session.id);
      targets.push({ sessionId: session.id, ptyPid, claudeHomeDir: session.claudeHomeDir, expectedClaudeSessionId: this.expectedClaudeSessionIdFor(session.id), watchForInput: inputDue });
    }
    let probed: Map<string, TerminalProbedActivity>;
    try {
      probed = this.config.stateProbe(targets);
    } catch (err) {
      console.error('[TerminalSessionManager] activity probe failed:', err);
      return;
    }
    for (const session of sessions) {
      const probedNext = probed.get(session.id);
      if (!probedNext) continue;
      const checked = inputChecked.has(session.id);
      if (checked) session.lastInputProbeAt = now;
      // Between checks the last reading stands, so the activity does not flap.
      const next = checked || !session.watchForInput ? probedNext : { ...probedNext, inputReader: session.activity?.inputReader ?? null };
      let changed = !sameActivity(session.activity, next);
      session.activity = next;
      const waiting = checked ? this.inputWaitOf(session, next, now) : this.carriedInputWait(session);
      if (waiting !== session.waitingForInput) {
        session.waitingForInput = waiting;
        changed = true;
        this.emit('input-wait', session.id, waiting);
      }
      if (changed) this.emit('state', session.id, TerminalSessionManager.toState(session));
    }
  }

  /**
   * Whether the session's command is waiting for someone to type, judged on a
   * fresh probe: a reader parked on the terminal AND the command quiet for
   * {@link INPUT_WAIT_QUIET_MS}. A wait already announced is kept as is (its
   * `since` and prompt describe the question that started it) while the
   * command prints nothing more; any output after it — the typed answer's
   * echo, the next question — re-judges it from scratch.
   */
  private inputWaitOf(session: TerminalSession, activity: TerminalProbedActivity, now: number): TerminalInputWait | null {
    const reader = activity.inputReader;
    if (!reader) return null;
    const lastOutputAt = Math.max(session.lastByteAt, session.createdAt);
    if (session.waitingForInput && lastOutputAt <= session.waitingForInput.since) return session.waitingForInput;
    if (now - lastOutputAt < INPUT_WAIT_QUIET_MS) return null;
    const lastLine = (this.getVisibleScreen(session.id) ?? '')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .pop();
    return {
      since: lastOutputAt,
      prompt: lastLine ? lastLine.slice(0, INPUT_WAIT_PROMPT_MAX) : null,
      process: reader.comm,
    };
  }

  /**
   * A tick that did not check for a reader: an announced wait stands while the
   * command stays quiet, and ends with any output after it (the answer's echo,
   * the next step) — that needs no check. A new wait is only ever started by
   * a check ({@link inputWaitOf}), never from a carried reading.
   */
  private carriedInputWait(session: TerminalSession): TerminalInputWait | null {
    const wait = session.waitingForInput;
    if (!wait) return null;
    return Math.max(session.lastByteAt, session.createdAt) <= wait.since ? wait : null;
  }

  /** The session id pre-assigned to this terminal's job, or null. */
  expectedClaudeSessionIdFor(sessionId: string): string | null {
    const session = this.sessions.get(sessionId);
    if (!session?.jobId || !this.config.expectedClaudeSessionId) return null;
    if (session.expectedClaudeSessionIdMemo !== undefined) return session.expectedClaudeSessionIdMemo;
    try {
      const answer = this.config.expectedClaudeSessionId(session.jobId);
      if (answer !== undefined) session.expectedClaudeSessionIdMemo = answer;
      return answer ?? null;
    } catch {
      return null;
    }
  }

  /** Probe every live session right now, ahead of the timer. */
  probeNow(): void {
    this.probeActivity([...this.sessions.values()]);
  }

  /**
   * Set the last command executed in a session (for agent context).
   */
  setLastCommand(sessionId: string, command: string): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.lastCommand = command;
    }
  }

  /**
   * Record the current clean log position as a write watermark.
   * Called when the agent writes to a terminal so we can later distinguish
   * stale (pre-write) output from new (post-write) output.
   */
  markWritePosition(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.lastWriteCleanLogPos = session.cleanLog.length;
    }
  }

  /**
   * Get the amount of new clean log output since the last agent write.
   * Returns the byte count of new output (0 means no new output since last write).
   */
  getNewOutputSinceWrite(sessionId: string): number {
    const session = this.sessions.get(sessionId);
    if (!session) return 0;
    return Math.max(0, session.cleanLog.length - session.lastWriteCleanLogPos);
  }

  /**
   * Check if a session exists.
   */
  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /**
   * Get session count.
   */
  getSessionCount(): number {
    return this.sessions.size;
  }

  /**
   * Get intelligent activity state for a terminal session.
   * Used to determine polling frequency and UI indicators.
   *
   * - 'active': terminal is actively producing output (within last 3s)
   * - 'settling': terminal recently stopped producing output (3-10s ago)
   * - 'idle': terminal has been quiet for >10s
   */
  getActivityState(sessionId: string): TerminalActivityState {
    const session = this.sessions.get(sessionId);
    if (!session) return 'idle';

    const elapsed = Date.now() - session.lastActivityAt;
    if (elapsed < ACTIVE_THRESHOLD_MS) return 'active';
    if (elapsed < SETTLING_THRESHOLD_MS) return 'settling';
    return 'idle';
  }

  /**
   * Get activity info for all terminals belonging to an agent.
   * Returns a summary useful for intelligent polling decisions.
   */
  getAgentTerminalActivity(agentId: string): {
    hasActiveTerminals: boolean;
    hasSettlingTerminals: boolean;
    allIdle: boolean;
    detectedClis: string[];
  } {
    const sessions = this.getSessionsForAgent(agentId);
    let hasActive = false;
    let hasSettling = false;
    const clis: string[] = [];

    for (const s of sessions) {
      const state = this.getActivityState(s.id);
      if (state === 'active') hasActive = true;
      if (state === 'settling') hasSettling = true;
      if (s.detectedCli && !clis.includes(s.detectedCli)) clis.push(s.detectedCli);
    }

    return {
      hasActiveTerminals: hasActive,
      hasSettlingTerminals: hasSettling,
      allIdle: !hasActive && !hasSettling,
      detectedClis: clis,
    };
  }

  /**
   * Get full output buffer for a session (includes all historical output).
   * Used by ToolLoopRunner to capture command output.
   */
  getOutputBuffer(sessionId: string): string | null {
    const session = this.sessions.get(sessionId);
    return session?.outputBuffer ?? null;
  }

  /**
   * Get the ANSI-stripped clean log for agent reads.
   * Already clean — no need to re-strip 512KB on every read.
   */
  getCleanLog(sessionId: string): string | null {
    const session = this.sessions.get(sessionId);
    return session?.cleanLog ?? null;
  }

  /**
   * How many lines the session has printed in total — not bounded by the
   * rolling {@link getCleanLog} window. Null for an unknown session.
   */
  getCleanLineCount(sessionId: string): number | null {
    const session = this.sessions.get(sessionId);
    return session ? session.cleanLineCount : null;
  }

  /**
   * Was Ctrl+C ever written into this session's stdin?
   *
   * Readable from an 'exit' handler: the exit event is emitted BEFORE the
   * session is dropped (same guarantee {@link getCleanLog} relies on there).
   */
  wasInterrupted(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.interruptedAt != null;
  }

  /**
   * Strip ANSI / control sequences from terminal output, leaving readable text
   * (tabs, newlines, carriage returns preserved). Matches the same set of
   * sequences used by the chunk handler that populates `cleanLog`.
   */
  private stripAnsi(data: string): string {
    return data
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')    // OSC sequences
      .replace(/\x1b\[[\x20-\x3f]*[\x30-\x3f]*[\x40-\x7e]/g, '') // CSI sequences
      .replace(/\x1b[><=()][^\x1b]*/g, '')                   // multi-char escape sequences
      .replace(/\x1b[\x20-\x2f]*[\x30-\x7e]/g, '')          // two-char escape sequences
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');        // remaining control chars
  }

  /**
   * Persisted scrollback, as the history of a session recreated after a
   * restart: what was on screen, in a terminal at a fresh PTY's defaults.
   *
   * The history is the output of processes that died with the server, and a
   * process killed mid-run (an OOM kill, a deploy) never undoes what it turned
   * on. A full-screen TUI leaves the alternate screen entered and mouse
   * tracking on; replayed as-is, the restored session's NEW shell and everything
   * after it draw on that alternate screen — which has no scrollback, so every
   * viewer's wheel is turned into ↑/↓ keys — and nothing that runs later
   * leaves it.
   */
  private restoredScrollback(history: string): string {
    const leaveAltScreen = this.locateAltScreenFrame(history).mode === 'alt-screen' ? ALT_SCREEN_LEAVE : '';
    return history + leaveAltScreen + TERMINAL_STATE_RESET;
  }

  /**
   * Locate the most recent complete alt-screen frame in `buffer`.
   *
   * Returns an object describing the current display state:
   * - `{ mode: 'alt-screen', frame, withReplayPrefix }` when buffer is in alt-screen mode
   *   - `frame` is everything after the last `\x1b[H` cursor-home inside the latest
   *     unclosed alt-screen-enter (or everything after the enter if no cursor-home).
   *   - `withReplayPrefix` is the same content prefixed with `ALT_SCREEN_ENTER + \x1b[2J`,
   *     for use by clients reconstructing terminal state.
   * - `{ mode: 'normal' }` when buffer is not currently in alt-screen mode.
   *
   * Pure function over the buffer — no session state mutation.
   */
  private locateAltScreenFrame(buffer: string): { mode: 'alt-screen'; frame: string; withReplayPrefix: string } | { mode: 'normal' } {
    const lastEnter = buffer.lastIndexOf(ALT_SCREEN_ENTER);
    const lastLeave = buffer.lastIndexOf(ALT_SCREEN_LEAVE);

    if (lastEnter < 0 || lastEnter <= lastLeave) {
      return { mode: 'normal' };
    }

    const afterEnter = buffer.slice(lastEnter + ALT_SCREEN_ENTER.length);
    const lastHome = afterEnter.lastIndexOf('\x1b[H');

    if (lastHome > 0) {
      const frame = afterEnter.slice(lastHome);
      return {
        mode: 'alt-screen',
        frame,
        withReplayPrefix: ALT_SCREEN_ENTER + '\x1b[2J' + frame,
      };
    }

    // No cursor-home: return everything after the alt-screen-enter as the frame.
    return {
      mode: 'alt-screen',
      frame: afterEnter,
      withReplayPrefix: buffer.slice(lastEnter),
    };
  }

  /**
   * Return the user-visible text on the terminal right now — used by
   * JobActivityMonitor stall assessment to feed Haiku the current screen
   * rather than scrollback redraw chatter.
   *
   * - For sessions in alt-screen mode (TUIs like Claude Code, vim): returns
   *   the current frame, ANSI-stripped.
   * - For normal-screen sessions: returns the last 50 non-empty lines of the
   *   already-stripped cleanLog.
   *
   * Returns null when the session is unknown.
   */
  getVisibleScreen(sessionId: string): string | null {
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    // A screen only changes when bytes arrive. The monitor asks for every
    // terminal's screen every 3 s; for the idle majority this is the answer
    // computed the last time anything was written, not a fresh scan of a
    // 512 KB buffer and an ANSI strip.
    const memo = session.visibleScreenMemo;
    if (memo && memo.seq === session.outputSeq) return memo.value;
    const value = this.computeVisibleScreen(session);
    session.visibleScreenMemo = { seq: session.outputSeq, value };
    return value;
  }

  private computeVisibleScreen(session: TerminalSession): string {
    const located = this.locateAltScreenFrame(session.outputBuffer);
    if (located.mode === 'alt-screen') {
      return this.stripAnsi(located.frame);
    }

    const cleanLog = session.cleanLog ?? '';
    const nonEmpty = cleanLog.split('\n').filter((line: string) => line.trim().length > 0);
    return nonEmpty.slice(-50).join('\n');
  }

  /**
   * Every job's terminals in one pass over the session table — for a caller
   * that needs the answer for many jobs at once (the activity monitor, for
   * every tracked job, every tick) instead of {@link getSessionsByJob}'s
   * full scan per job.
   */
  getSessionsGroupedByJob(): Map<string, TerminalSession[]> {
    const byJob = new Map<string, TerminalSession[]>();
    for (const session of this.sessions.values()) {
      if (!session.jobId) continue;
      const list = byJob.get(session.jobId);
      if (list) list.push(session);
      else byJob.set(session.jobId, [session]);
    }
    return byJob;
  }

  /**
   * Broadcast a session's pending output now (and feed it to the screen model),
   * unless a snapshot is in progress — then it stays queued until the snapshot
   * has been delivered, so it reaches every client strictly after it.
   */
  private flushOutputNow(session: TerminalSession): void {
    if (session.outputFlushTimer !== null) {
      clearTimeout(session.outputFlushTimer);
      session.outputFlushTimer = null;
    }
    if (session.snapshotHold) return;
    const batch = session.pendingOutput;
    if (!batch) return;
    session.pendingOutput = '';
    // Fed at broadcast time on purpose: the model then describes exactly the
    // bytes clients have been sent, which is what makes a snapshot spliceable
    // with the live stream that follows it.
    session.screen?.write(batch);
    this.emit('output', session.id, batch);
  }

  private scheduleOutputFlush(session: TerminalSession, delayMs: number): void {
    if (session.outputFlushTimer !== null) return;
    session.outputFlushTimer = setTimeout(() => {
      session.outputFlushTimer = null;
      this.flushOutputNow(session);
    }, delayMs);
  }

  /**
   * The session's current screen for a (re)connecting client — an escape
   * stream that reproduces the display (and a bounded scrollback) when written
   * into an empty xterm of the returned size.
   *
   * Ordering contract, which is what lets a client write the snapshot and then
   * splice the live `output` stream after it with neither gaps nor duplicates:
   * every byte broadcast before `deliver` ran is in the snapshot, and no byte
   * outside it is broadcast until `deliver` has returned. Callers send the
   * snapshot to the client inside `deliver` — not after the promise resolves,
   * by which time output may already have gone out.
   *
   * Returns null for an unknown session.
   */
  async getScreenSnapshot(
    sessionId: string,
    deliver?: (snapshot: ScreenSnapshot) => void,
  ): Promise<ScreenSnapshot | null> {
    const session = this.sessions.get(sessionId);
    if (!session) return null;

    // Everything received so far goes out (and into the model) first, so the
    // snapshot and the broadcast history agree on where "now" is.
    this.flushOutputNow(session);
    session.snapshotHold = true;
    try {
      if (!session.screen) {
        // First look at a restored session: reconstruct the screen from the
        // persisted history. From here on the model is fed live.
        session.screen = new TerminalScreenModel({ cols: session.cols, rows: session.rows });
        session.screen.write(session.outputBuffer);
      }
      const snapshot = await session.screen.snapshot();
      deliver?.(snapshot);
      return snapshot;
    } finally {
      session.snapshotHold = false;
      const held = session.heldResize;
      session.heldResize = null;
      // Flushes the output it held first, then announces the new size.
      if (held && this.sessions.get(sessionId) === session) this.applyResize(session, held.cols, held.rows);
      if (session.pendingOutput) this.scheduleOutputFlush(session, 0);
    }
  }

  // ── Scrollback persistence ──────────────────────────────────────────────────
  //
  // Each job gets a directory: {scrollbackDir}/{jobId}/
  //   manifest.json  — array of { label, title, cwd } for each terminal
  //   0.buf, 1.buf   — raw outputBuffer per terminal (index matches manifest)
  //
  // Debounced writes keep files up-to-date during normal operation (crash
  // insurance). On intentional close/exit the files are cleaned up.

  /** Get the directory for a given job's scrollback files. */
  private jobScrollbackDir(jobId: string): string | null {
    if (!this.scrollbackDir) return null;
    const safe = jobId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.scrollbackDir, safe);
  }

  /** Schedule a debounced write of the session's outputBuffer to disk. */
  private schedulePersist(session: TerminalSession): void {
    if (!this.scrollbackDir || !session.jobId) return;

    const existing = this.persistTimers.get(session.id);
    if (existing) clearTimeout(existing);

    this.persistTimers.set(session.id, setTimeout(() => {
      this.persistTimers.delete(session.id);
      this.persistScrollback(session);
    }, SCROLLBACK_PERSIST_DEBOUNCE_MS));
  }

  /**
   * Write all terminal scrollback for a session's job to disk.
   * Persists a manifest + one .buf file per terminal in the job.
   */
  private persistScrollback(session: TerminalSession): void {
    if (!session.jobId) return;
    const dir = this.jobScrollbackDir(session.jobId);
    if (!dir) return;

    try {
      fs.mkdirSync(dir, { recursive: true });

      // Build manifest from all live sessions for this job
      const jobSessions = this.getSessionsByJob(session.jobId);
      const manifest = jobSessions.map(s => ({
        label: s.label,
        title: s.title,
        cwd: s.cwd,
      }));
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest), 'utf-8');

      // Write each session's raw scrollback — including alternate-screen content
      // (Claude Code, vim, etc.). The client's xterm.js processes the ANSI sequences
      // and renders them correctly, just like it does after auto-suspend → wake.
      for (let i = 0; i < jobSessions.length; i++) {
        fs.writeFileSync(path.join(dir, `${i}.buf`), jobSessions[i].outputBuffer, 'utf-8');
      }
    } catch (e) {
      console.error(`[TerminalSessionManager] Failed to persist scrollback for job ${session.jobId}:`, e);
    }
  }

  /**
   * Delete all saved scrollback files for a job.
   * Called when a job is closed, deleted, or when the last terminal for a job exits.
   */
  deleteJobScrollback(jobId: string): void {
    const dir = this.jobScrollbackDir(jobId);
    if (!dir) return;

    try {
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Non-fatal — stale files will be overwritten or ignored
    }
  }

  /**
   * Load persisted terminal sessions for a job.
   * Returns array of { label, title, cwd, scrollback } or null if nothing saved.
   */
  loadPersistedSessions(jobId: string): Array<{
    label: string;
    title: string | null;
    cwd: string;
    scrollback: string;
  }> | null {
    const dir = this.jobScrollbackDir(jobId);
    if (!dir || !fs.existsSync(dir)) return null;

    try {
      const manifestPath = path.join(dir, 'manifest.json');
      if (!fs.existsSync(manifestPath)) return null;

      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as Array<{
        label: string;
        title?: string | null;
        cwd: string;
      }>;
      if (!Array.isArray(manifest) || manifest.length === 0) return null;

      return manifest.map((entry, i) => {
        let scrollback = '';
        const bufPath = path.join(dir, `${i}.buf`);
        try {
          if (fs.existsSync(bufPath)) scrollback = fs.readFileSync(bufPath, 'utf-8');
        } catch { /* use empty scrollback */ }
        // Manifests written before tabs could be named carry no title.
        return { ...entry, title: normalizeTerminalTitle(entry.title), scrollback };
      });
    } catch (e) {
      console.error(`[TerminalSessionManager] Failed to load persisted sessions for job ${jobId}:`, e);
      return null;
    }
  }
}
