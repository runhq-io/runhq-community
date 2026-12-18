/**
 * Which Codex thread is a terminal having?
 *
 * The counterpart of terminalClaudeSession.ts for the other coder. A job whose
 * coder is Codex runs the `codex` TUI in its terminal; the Formatted view has
 * to find the thread that TUI is on to show it — opening a different one would
 * be worse than opening none.
 *
 * Two facts about the CLI shape this (verified against codex-cli 0.155):
 *
 *  - `codex` on PATH is the npm launcher, a `node …/bin/codex.js` script that
 *    spawns the native binary as its child. So the shell's foreground process
 *    is `node`, and the process that owns the conversation is the native
 *    `codex` one level down. Both are recognised; the native one is what is
 *    reported (and what is stopped on a take-over — the launcher follows it).
 *  - The TUI holds its thread's rollout file open for as long as it runs:
 *    `<CODEX_HOME>/sessions/Y/M/D/rollout-<ts>-<thread>.jsonl` shows up among
 *    its `/proc/<pid>/fd` targets. That is the process itself saying which
 *    thread it is on — the same standing as the Claude CLI's own registry —
 *    and it also covers a thread started fresh inside the TUI (`/new`).
 *
 * Resolution, in order, and never a guess:
 *
 *  1. The rollout the process holds open — the thread it is writing now.
 *  2. The thread named in argv (`codex resume <thread>`), when no rollout is
 *     open yet (a resumed TUI before its first write).
 *
 * "The newest rollout in this directory" is not a step, for the reason
 * codexSession.ts spells out: in a shared checkout that is whichever coder ran
 * last. When no source knows, the answer is null and the UI says so.
 */

import * as path from 'node:path';
import type { ProcInfo, ProcSnapshot } from '../procTree.js';
import { isValidSessionId } from '../claudeSessions/transcriptPaths.js';

const ROLLOUT_FILE_RE = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

export interface TerminalCodexSession {
  /** The native `codex` process (not the node launcher, not the shell). */
  pid: number;
  /** Its `/proc` start time — with the pid, the identity of this process instance. */
  procStart: string;
  /** The launcher above it, when the CLI was started through one — stopped with it. */
  launcherPid: number | null;
  threadId: string;
  /** The rollout file the thread is written to, when the process holds it open. */
  rolloutFile: string | null;
  /** Where the process runs. Null only when unreadable. */
  cwd: string | null;
  /** How the thread was identified. */
  source: 'rollout' | 'argv';
}

/** True for the native `codex` binary. */
function isNativeCodex(info: ProcInfo): boolean {
  if (info.comm === 'codex') return true;
  const first = info.argv[0] ? path.basename(info.argv[0]) : '';
  return first === 'codex';
}

/** True for the npm launcher: `node …/codex` or `node …/codex.js`. */
function isCodexLauncher(info: ProcInfo): boolean {
  const first = info.argv[0] ? path.basename(info.argv[0]) : '';
  if (!/^node(\d+)?$/.test(first) || !info.argv[1]) return false;
  const script = path.basename(info.argv[1]);
  return script === 'codex' || script === 'codex.js';
}

/** True when this process is the Codex CLI — the native binary or its launcher. */
export function isCodexProcess(info: ProcInfo): boolean {
  return isNativeCodex(info) || isCodexLauncher(info);
}

/** The native `codex` below the shell (and the launcher above it, if any), or null. */
export function findCodexUnderShell(snapshot: ProcSnapshot, shellPid: number): { proc: ProcInfo; launcherPid: number | null } | null {
  for (const info of snapshot.descendantsOf(shellPid)) {
    if (isNativeCodex(info)) {
      const parent = snapshot.infoOf(info.ppid);
      return { proc: info, launcherPid: parent && isCodexLauncher(parent) ? parent.pid : null };
    }
  }
  return null;
}

/** The thread a rollout path names, or null when the path is not a rollout. */
export function threadIdFromRolloutPath(file: string): string | null {
  const match = ROLLOUT_FILE_RE.exec(path.basename(file));
  return match ? match[1].toLowerCase() : null;
}

/** A thread named in argv: `codex resume <thread>` (`exec resume` is not a TUI). */
export function threadIdFromArgv(argv: string[]): string | null {
  for (let i = 1; i < argv.length - 1; i++) {
    if (argv[i] === 'resume' && isValidSessionId(argv[i + 1])) return argv[i + 1].toLowerCase();
  }
  return null;
}

/**
 * Identify the thread the `codex` under `shellPid` is on, or null when no
 * codex runs there or its thread cannot be identified exactly.
 */
export function resolveTerminalCodexSession(snapshot: ProcSnapshot, shellPid: number): TerminalCodexSession | null {
  const found = findCodexUnderShell(snapshot, shellPid);
  if (!found) return null;
  const { proc, launcherPid } = found;
  const base = { pid: proc.pid, procStart: proc.starttime, launcherPid, cwd: snapshot.cwdOf(proc.pid) };

  // The rollout it holds open. Only a `.jsonl` under a `sessions` tree counts,
  // so a file the model happens to have open with a lookalike name does not.
  const open = snapshot
    .openFilesOf(proc.pid)
    .filter((file) => file.split(path.sep).includes('sessions'))
    .map((file) => ({ file, threadId: threadIdFromRolloutPath(file) }))
    .filter((f): f is { file: string; threadId: string } => f.threadId !== null);
  // Two distinct threads open at once cannot be told apart: say nothing.
  const threads = new Set(open.map((f) => f.threadId));
  if (threads.size === 1) {
    return { ...base, threadId: open[0].threadId, rolloutFile: open[0].file, source: 'rollout' };
  }
  if (threads.size > 1) return null;

  const fromArgv = threadIdFromArgv(proc.argv);
  if (fromArgv) return { ...base, threadId: fromArgv, rolloutFile: null, source: 'argv' };
  return null;
}
