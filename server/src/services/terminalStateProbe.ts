/**
 * What is a terminal doing right now?
 *
 * `TerminalSessionManager` used to answer `isRunning: true, currentCommand:
 * null` for any session that existed — the "● Running" pill in the terminal
 * header was lit for an idle shell and dark for nothing. The client's tab-label
 * code read `hasRunningProcess`/`processName` fields nothing ever set. This is
 * the real answer, read from the process tree: whether the shell has a
 * foreground process, what it is, and — the case the chat surface is built
 * around — which conversation a coder running here is on: a `claude`'s
 * Claude Code session, or a `codex`'s thread.
 *
 * One `/proc` snapshot serves every session in a tick. The probe is pure over
 * that snapshot, so it is testable with a hand-built tree.
 */

import type { ProcSnapshot } from './procTree.js';
import { resolveTerminalClaudeSession, type ClaudeActivity } from './claudeSessions/terminalClaudeSession.js';
import { isCodexProcess, resolveTerminalCodexSession } from './codexSessions/terminalCodexSession.js';
import { TerminalInputWaitProbe, type TerminalInputReader } from './terminalInputWait.js';

/** The process the shell is currently running, if any. */
export interface TerminalForeground {
  pid: number;
  /** The kernel's short name — `claude`, `vim`, `node`. */
  name: string;
}

/** A `claude` running in this terminal, and the conversation it is on. */
export interface TerminalClaudeState {
  pid: number;
  /** Its `/proc` start time — with the pid, the identity of this process instance. */
  procStart: string;
  claudeSessionId: string;
  /** The CLI's display name for the conversation (`task:<jobId>` for a job coder). */
  name: string | null;
  activity: ClaudeActivity;
  /** Where the process runs — where its transcript is filed. */
  cwd: string | null;
  /** How the conversation was identified; `registry` rests on a CLI-internal file. */
  source: 'argv' | 'registry' | 'job-session';
}

/** A `codex` TUI running in this terminal, and the thread it is on. */
export interface TerminalCodexState {
  pid: number;
  threadId: string;
  /** Where the process runs — the directory the thread belongs to. */
  cwd: string | null;
}

/** The probed part of a terminal's state — everything but the cwd. */
export interface TerminalProbedActivity {
  foreground: TerminalForeground | null;
  claude: TerminalClaudeState | null;
  /**
   * A `claude` is running here but its conversation could not be identified
   * (no registry record yet, no id in argv). Distinct from `claude: null`, so
   * the UI can say "can't identify" rather than offering nothing.
   */
  claudeUnidentified: boolean;
  codex: TerminalCodexState | null;
  /** A `codex` is running here but its thread could not be identified. */
  codexUnidentified: boolean;
  /**
   * A process in this terminal parked waiting to read it — someone has to
   * type. Only looked for in sessions that ask ({@link ProbeTarget.watchForInput});
   * null otherwise. See terminalInputWait.ts.
   */
  inputReader: TerminalInputReader | null;
}

export interface ProbeTarget {
  sessionId: string;
  /** The pid node-pty reports — the shell, or `bwrap` when the shell is confined. */
  ptyPid: number;
  /** HOME the terminal's `claude` writes its registry under. */
  claudeHomeDir: string;
  /** The session id RunHQ pre-assigned to this terminal's job, if any. */
  expectedClaudeSessionId?: string | null;
  /**
   * Look for a process waiting to read the terminal. Off for interactive
   * shells — a shell at its prompt is always reading — and on for one-shot
   * commands whose stopping to ask a question is news (a deploy).
   */
  watchForInput?: boolean;
}

export type TerminalStateProbe = (targets: ProbeTarget[]) => Map<string, TerminalProbedActivity>;

const SHELL_NAMES = new Set(['bash', 'sh', 'zsh', 'fish', 'dash', 'ash']);

/**
 * The pid of the interactive shell for a PTY. Normally the PTY's own process;
 * under a sandbox the PTY runs `bwrap`, whose child is the real shell.
 */
export function resolveShellPid(snapshot: ProcSnapshot, ptyPid: number): number {
  const root = snapshot.infoOf(ptyPid);
  if (!root || root.comm !== 'bwrap') return ptyPid;
  for (const info of snapshot.descendantsOf(ptyPid)) {
    if (SHELL_NAMES.has(info.comm)) return info.pid;
  }
  return ptyPid;
}

const defaultInputWaitProbe = new TerminalInputWaitProbe();

/** The process in a PTY's tree waiting to read the terminal, if any. */
function findInputReader(snapshot: ProcSnapshot, ptyPid: number, inputWaitProbe: TerminalInputWaitProbe): TerminalInputReader | null {
  const rdev = inputWaitProbe.terminalDeviceOf(ptyPid);
  if (rdev === null) return null;
  const tree = [snapshot.infoOf(ptyPid), ...snapshot.descendantsOf(ptyPid)].filter((info) => info !== undefined);
  return inputWaitProbe.findReader(tree.map((info) => ({ pid: info.pid, comm: info.comm })), rdev);
}

/** Probe one terminal against a snapshot. */
export function probeTerminalActivity(
  snapshot: ProcSnapshot,
  target: Omit<ProbeTarget, 'sessionId'>,
  inputWaitProbe: TerminalInputWaitProbe = defaultInputWaitProbe,
): TerminalProbedActivity {
  const shellPid = resolveShellPid(snapshot, target.ptyPid);
  const children = snapshot.childrenOf(shellPid);
  const foregroundInfo = children.length > 0 ? snapshot.infoOf(children[0]) : undefined;
  const foreground = foregroundInfo ? { pid: foregroundInfo.pid, name: foregroundInfo.comm } : null;

  const claudeSession = resolveTerminalClaudeSession({ snapshot, shellPid, homeDir: target.claudeHomeDir, expectedSessionId: target.expectedClaudeSessionId ?? null });
  const claude: TerminalClaudeState | null = claudeSession
    ? {
        pid: claudeSession.pid,
        procStart: claudeSession.procStart,
        claudeSessionId: claudeSession.claudeSessionId,
        name: claudeSession.name,
        activity: claudeSession.activity,
        cwd: claudeSession.cwd,
        source: claudeSession.source,
      }
    : null;
  const claudeUnidentified = !claude && snapshot.descendantsOf(shellPid).some((p) => p.comm === 'claude');

  const codexSession = resolveTerminalCodexSession(snapshot, shellPid);
  const codex: TerminalCodexState | null = codexSession ? { pid: codexSession.pid, threadId: codexSession.threadId, cwd: codexSession.cwd } : null;
  const codexUnidentified = !codex && snapshot.descendantsOf(shellPid).some(isCodexProcess);
  const inputReader = target.watchForInput ? findInputReader(snapshot, target.ptyPid, inputWaitProbe) : null;
  return { foreground, claude, claudeUnidentified, codex, codexUnidentified, inputReader };
}

/** Probe every target against one fresh snapshot. */
export function probeTerminals(snapshot: ProcSnapshot, targets: ProbeTarget[]): Map<string, TerminalProbedActivity> {
  const out = new Map<string, TerminalProbedActivity>();
  for (const target of targets) out.set(target.sessionId, probeTerminalActivity(snapshot, target));
  return out;
}

/** Structural equality, so a tick that changed nothing emits nothing. */
export function sameActivity(a: TerminalProbedActivity | null, b: TerminalProbedActivity): boolean {
  if (!a) return false;
  return (
    a.foreground?.pid === b.foreground?.pid &&
    a.foreground?.name === b.foreground?.name &&
    a.claudeUnidentified === b.claudeUnidentified &&
    a.claude?.pid === b.claude?.pid &&
    a.claude?.procStart === b.claude?.procStart &&
    a.claude?.claudeSessionId === b.claude?.claudeSessionId &&
    a.claude?.name === b.claude?.name &&
    a.claude?.activity === b.claude?.activity &&
    a.claude?.cwd === b.claude?.cwd &&
    a.claude?.source === b.claude?.source &&
    a.codexUnidentified === b.codexUnidentified &&
    a.codex?.pid === b.codex?.pid &&
    a.codex?.threadId === b.codex?.threadId &&
    a.codex?.cwd === b.codex?.cwd &&
    a.inputReader?.pid === b.inputReader?.pid &&
    a.inputReader?.via === b.inputReader?.via
  );
}
