/**
 * Which Claude Code conversation is a terminal having?
 *
 * A terminal is a PTY running a shell; when the user (or a job's workflow)
 * types `claude`, the conversation that starts belongs to nothing RunHQ tracks.
 * The chat surface has to find it anyway — opening the terminal's conversation
 * is the entire point of switching a terminal into chat view, and opening a
 * *different* one would be worse than opening none.
 *
 * Resolution, in order — documented mechanisms first, the CLI's internals
 * last, and never a guess:
 *
 *  1. The process's argv: `--session-id <uuid>` or `--resume <uuid>` name the
 *     conversation outright (both documented flags). RunHQ launches a job's
 *     coder with `--session-id`, so this is the normal case while it works.
 *  2. The CLI's own process registry (`~/.claude/sessions/<pid>.json`),
 *     matched to the live process by pid AND start time. Internal to the CLI,
 *     but written by the process itself, so it also covers a bare `claude` and
 *     a conversation the TUI started fresh with `/clear`.
 *  3. The session id RunHQ pre-assigned to the job (`expectedSessionId`), if
 *     its transcript exists where this process files transcripts. Documented
 *     inputs only; it is what keeps take-over working for a job's relaunched
 *     coder (`--resume <name>` carries no uuid) should the registry's format
 *     ever change.
 *
 * "The newest transcript in that directory" is not a step: that is a guess,
 * and a guess attaches the user to someone else's conversation. When no
 * source knows, the answer is null and the UI says so.
 */

import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import type { ProcInfo, ProcSnapshot } from '../procTree.js';
import { readClaudeProcessRecord } from './claudeProcessRegistry.js';
import { isValidSessionId, transcriptPath } from './transcriptPaths.js';

export type ClaudeActivity = 'idle' | 'working' | 'unknown';

/**
 * What a `claude` was launched with, read from its argv. Only what argv can
 * say: a model alias (`sonnet`), a permission mode — `--dangerously-skip-
 * permissions` is the same thing as `--permission-mode bypassPermissions`
 * and is what the job's coder passes — and an effort level. A flag that is
 * absent is null, never guessed: the CLI restores the conversation's model
 * on `--resume` on its own, and the transcript says which (see
 * transcriptSettings), but argv does not.
 */
export interface ClaudeLaunchSettings {
  model: string | null;
  permissionMode: string | null;
  effort: string | null;
}

export function launchSettingsFromArgv(argv: string[]): ClaudeLaunchSettings {
  const out: ClaudeLaunchSettings = { model: null, permissionMode: null, effort: null };
  const valueOf = (i: number, flag: string): string | null => {
    const arg = argv[i];
    if (arg === flag) return argv[i + 1] ?? null;
    if (arg.startsWith(flag + '=')) return arg.slice(flag.length + 1);
    return null;
  };
  for (let i = 1; i < argv.length; i++) {
    const model = valueOf(i, '--model');
    if (model) out.model = model;
    const mode = valueOf(i, '--permission-mode');
    if (mode) out.permissionMode = mode;
    const effort = valueOf(i, '--effort');
    if (effort) out.effort = effort;
    if (argv[i] === '--dangerously-skip-permissions') out.permissionMode = 'bypassPermissions';
  }
  return out;
}

export interface TerminalClaudeSession {
  /** The `claude` process itself (not the shell). */
  pid: number;
  /** Its `/proc` start time — with the pid, the identity of this process instance. */
  procStart: string;
  claudeSessionId: string;
  /** Where the process runs — where its transcript is filed. Null only when unreadable. */
  cwd: string | null;
  /** The CLI's display name for the conversation, when it has one. */
  name: string | null;
  activity: ClaudeActivity;
  /**
   * Which source identified the conversation. `argv` and `job-session` rest on
   * documented CLI behaviour; `registry` on a file format internal to the CLI.
   */
  source: 'argv' | 'registry' | 'job-session';
  /** The flags the process was launched with. */
  launch: ClaudeLaunchSettings;
}

/** True when this process is the `claude` CLI (not a shell mentioning it). */
export function isClaudeProcess(info: ProcInfo): boolean {
  const first = info.argv[0] ? path.basename(info.argv[0]) : '';
  if (first === 'claude') return true;
  // `node /path/to/claude …` — the CLI run through an explicit interpreter.
  if (/^node(\d+)?$/.test(first) && info.argv[1] && path.basename(info.argv[1]) === 'claude') return true;
  return false;
}

/** The nearest `claude` process below the shell, if any. */
export function findClaudeUnderShell(snapshot: ProcSnapshot, shellPid: number): ProcInfo | null {
  for (const info of snapshot.descendantsOf(shellPid)) {
    if (isClaudeProcess(info)) return info;
  }
  return null;
}

/** A conversation id named directly in the process's argv, if any. */
export function sessionIdFromArgv(argv: string[]): string | null {
  for (let i = 0; i < argv.length - 1; i++) {
    const flag = argv[i];
    if (flag === '--session-id' || flag === '--resume' || flag === '-r') {
      const value = argv[i + 1];
      if (isValidSessionId(value)) return value;
    }
  }
  return null;
}

function activityOf(status: string | null): ClaudeActivity {
  if (status === null) return 'unknown';
  return status === 'idle' ? 'idle' : 'working';
}

export interface ResolveTerminalClaudeArgs {
  snapshot: ProcSnapshot;
  shellPid: number;
  /** HOME the terminal's `claude` writes its registry under. */
  homeDir?: string;
  /** The session id RunHQ pre-assigned to this terminal's job, if it has one. */
  expectedSessionId?: string | null;
}

/**
 * Identify the conversation the `claude` under `shellPid` is on, or null when
 * no `claude` runs there or its conversation cannot be identified exactly.
 */
export function resolveTerminalClaudeSession(args: ResolveTerminalClaudeArgs): TerminalClaudeSession | null {
  const proc = findClaudeUnderShell(args.snapshot, args.shellPid);
  if (!proc) return null;
  const homeDir = args.homeDir ?? os.homedir();
  const launch = launchSettingsFromArgv(proc.argv);

  // A record is only believed when it describes THIS process instance: the
  // pid may have been recycled since the file was written, and a stale record
  // would name a conversation this terminal never had.
  const record = readClaudeProcessRecord(proc.pid, homeDir);
  const ownRecord = record && (record.procStart === null || record.procStart === proc.starttime) ? record : null;
  // Whether a turn is running is a fact about the PROCESS, and the registry
  // is the only place the CLI states it — so it is read whichever source
  // identified the conversation. A job's coder names its conversation in
  // argv, and without this every job coder read `unknown`.
  const activity: ClaudeActivity = ownRecord ? activityOf(ownRecord.status) : 'unknown';

  const fromArgv = sessionIdFromArgv(proc.argv);
  if (fromArgv) {
    return {
      pid: proc.pid,
      procStart: proc.starttime,
      claudeSessionId: fromArgv,
      cwd: args.snapshot.cwdOf(proc.pid),
      name: null,
      activity,
      source: 'argv',
      launch,
    };
  }

  if (ownRecord) {
    return {
      pid: proc.pid,
      procStart: proc.starttime,
      claudeSessionId: ownRecord.sessionId,
      cwd: ownRecord.cwd ?? args.snapshot.cwdOf(proc.pid),
      name: ownRecord.name,
      activity,
      source: 'registry',
      launch,
    };
  }

  // The job's pre-assigned session — accepted only when its transcript exists
  // where this process files transcripts, so a job whose coder moved on to a
  // different conversation is not misidentified by an old file.
  const expected = args.expectedSessionId;
  const cwd = args.snapshot.cwdOf(proc.pid);
  if (expected && isValidSessionId(expected) && cwd && fs.existsSync(transcriptPath(cwd, expected, homeDir))) {
    return {
      pid: proc.pid,
      procStart: proc.starttime,
      claudeSessionId: expected,
      cwd,
      name: null,
      activity,
      source: 'job-session',
      launch,
    };
  }
  return null;
}
