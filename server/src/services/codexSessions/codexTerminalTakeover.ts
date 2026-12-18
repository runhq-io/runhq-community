/**
 * Moving a Codex thread from a terminal into the Formatted view.
 *
 * The Codex half of terminalTakeover.ts. A thread has one writer at a time:
 * in a terminal that is the `codex` TUI in the PTY; in the Formatted view it
 * is the session's `codex app-server` (CodexChatSessionManager). So
 * the order is fixed and never leaves two writers alive:
 *
 *   stop the TUI, wait until it is gone, retire the mirrors watching the
 *   thread, then open a chat session resuming that thread, bound to the
 *   terminal.
 *
 * The TUI is stopped with SIGTERM on the native `codex`; its npm launcher
 * exits with it (verified on codex-cli 0.155: both gone within 300 ms). A
 * rollout is append-only, so nothing is lost but a turn in flight — which is
 * why the pane says so before the person chooses this.
 *
 * The other direction needs nothing here: the job's Run button relaunches the
 * TUI on the job's pinned thread (the PTY kickoff resumes it).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { snapshotProcTree, type ProcSnapshot } from '../procTree.js';
import { promptCwd, stopProcess, TakeoverError, type ProcessStopDeps, type TakeoverTerminal } from '../claudeSessions/terminalTakeover.js';
import { isCodexProcess, resolveTerminalCodexSession } from './terminalCodexSession.js';
import type { CodexChatSessionManager } from './CodexChatSessionManager.js';
import type { CoderChatPlacement } from '../claudeSessions/resolveClaudeCwd.js';
import { isCodexEffortLevel, isCodexSandboxMode, type CodexEffortLevel, type CodexSandboxMode } from '@runhq/server-protocol';

export interface CodexTakeoverDeps extends ProcessStopDeps {
  codexChatManager: Pick<CodexChatSessionManager, 'createSession' | 'getSession' | 'mirrorsOf' | 'close' | 'locateThread' | 'liveInstanceFor'>;
  terminals: { get(terminalId: string): TakeoverTerminal | undefined };
  /**
   * The job a terminal belongs to, and that job's own thread (the one the PTY
   * kickoff resumes) — so a chat continuing THAT thread is bound to the job,
   * as one opened from the pane would be. Null when the terminal has no job.
   */
  jobOf?(terminalId: string, cwd: string): { jobId: string; threadId: string | null; pin(threadId: string): void } | null;
  /**
   * Where the chat continuing this terminal's thread runs: in the sandbox the
   * terminal's coder runs in, as the account, or nowhere. Required, so no
   * caller can move a confined terminal's thread into unconfined turns.
   */
  placementOf: (terminal: TakeoverTerminal) => CoderChatPlacement;
  /** Injectable for tests. */
  snapshot?: () => ProcSnapshot;
}

export interface CodexTakeoverArgs {
  agentId: string;
  terminalId: string;
  /**
   * The thread to continue when the terminal is at a prompt (its `codex`
   * already exited): what the mirror was watching. Ignored while a `codex`
   * runs there — that one's thread wins.
   */
  threadId?: string;
  sandbox?: CodexSandboxMode;
  model?: string;
  effort?: CodexEffortLevel;
}

export interface CodexTakeoverResult {
  instanceId: string;
  /** The thread — named like Claude's result so one client path reads both. */
  claudeSessionId: string;
  cwd: string;
  resumed: boolean;
  /** True when a TUI was stopped to make room for the chat. */
  stoppedTerminalCoder: boolean;
  /** Mirrors of the thread the take-over retired; every client watching one must drop it. */
  retiredMirrors: string[];
}

/** The same directory, however it is spelled (a trailing slash, a symlinked worktree root). */
function sameDir(a: string, b: string): boolean {
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  return real(a) === real(b);
}

/** What a `codex` TUI was launched with — only what argv says; an absent flag is null, never guessed. */
export interface CodexLaunchSettings {
  sandbox: CodexSandboxMode | null;
  model: string | null;
  effort: CodexEffortLevel | null;
}

export function codexLaunchSettingsFromArgv(argv: string[]): CodexLaunchSettings {
  const out: CodexLaunchSettings = { sandbox: null, model: null, effort: null };
  const valueOf = (i: number, ...flags: string[]): string | null => {
    for (const flag of flags) {
      if (argv[i] === flag) return argv[i + 1] ?? null;
      if (argv[i].startsWith(flag + '=')) return argv[i].slice(flag.length + 1);
    }
    return null;
  };
  const unquote = (v: string) => v.replace(/^"(.*)"$/, '$1');
  for (let i = 1; i < argv.length; i++) {
    const sandbox = valueOf(i, '--sandbox', '-s');
    if (sandbox && isCodexSandboxMode(sandbox)) out.sandbox = sandbox;
    if (argv[i] === '--dangerously-bypass-approvals-and-sandbox' || argv[i] === '--yolo') out.sandbox = 'danger-full-access';
    const model = valueOf(i, '--model', '-m');
    if (model) out.model = model;
    const config = valueOf(i, '--config', '-c');
    if (config) {
      const eq = config.indexOf('=');
      const key = eq > 0 ? config.slice(0, eq).trim() : '';
      const value = eq > 0 ? unquote(config.slice(eq + 1).trim()) : '';
      if (key === 'model_reasoning_effort' && isCodexEffortLevel(value)) out.effort = value;
      if (key === 'sandbox_mode' && isCodexSandboxMode(value)) out.sandbox = value;
      if (key === 'model' && value) out.model = value;
    }
  }
  return out;
}

/**
 * Take a terminal's Codex thread into the Formatted view: stop the TUI if one
 * is running, then open a chat session continuing that thread, bound to the
 * terminal.
 */
export async function takeOverTerminalCodex(deps: CodexTakeoverDeps, args: CodexTakeoverArgs): Promise<CodexTakeoverResult> {
  const terminal = deps.terminals.get(args.terminalId);
  if (!terminal || terminal.agentId !== args.agentId) {
    throw new TakeoverError('TERMINAL_NOT_FOUND', 'Terminal not found');
  }
  if (typeof terminal.ptyPid !== 'number') throw new TakeoverError('TERMINAL_NOT_FOUND', 'Terminal has no process');
  // Decided before anything is stopped: a refusal must leave the terminal's coder running.
  const placement = deps.placementOf(terminal);
  if ('unavailable' in placement) throw new TakeoverError('CLAUDE_CHAT_UNAVAILABLE', placement.unavailable);

  const snapshot = (deps.snapshot ?? snapshotProcTree)();
  const running = resolveTerminalCodexSession(snapshot, terminal.ptyPid);
  let threadId: string;
  let cwd: string;
  let stopped = false;
  let launch: CodexLaunchSettings = { sandbox: null, model: null, effort: null };

  if (running) {
    threadId = running.threadId;
    cwd = running.cwd ?? terminal.cwd;
    launch = codexLaunchSettingsFromArgv(snapshot.infoOf(running.pid)?.argv ?? []);
    await stopProcess(deps, running.pid, running.procStart, 'codex');
    stopped = true;
  } else {
    // A `codex` we cannot identify must not be killed on a guess.
    if (snapshot.descendantsOf(terminal.ptyPid).some(isCodexProcess)) {
      throw new TakeoverError('CLAUDE_UNIDENTIFIED', "Couldn't identify which conversation this terminal's codex is having");
    }
    if (!args.threadId) throw new TakeoverError('NO_CONVERSATION', 'No Codex conversation is running in this terminal');
    threadId = args.threadId.toLowerCase();
    // Where a coder at this prompt runs — see promptCwd.
    cwd = promptCwd(snapshot, terminal);
    // A named thread is continued only where it was had. Codex resumes any
    // thread on the machine by id; without this, a caller with one channel's
    // terminal could read and continue another channel's thread. "Where" is
    // the folder this terminal's shell is in: it is what a `codex resume`
    // typed into that shell reaches, and typing into it takes the same
    // permission as this take-over — so the chat is never given a thread the
    // caller's own shell could not already continue.
    const home = deps.codexChatManager.locateThread(threadId);
    if (home && (home.cwd === null || !sameDir(home.cwd, cwd))) {
      throw new TakeoverError('NO_CONVERSATION', 'That Codex conversation belongs to another folder');
    }
  }

  // Watchers of this thread are superseded by the chat about to write it.
  const retiredMirrors = deps.codexChatManager.mirrorsOf(cwd, threadId);
  for (const mirrorId of retiredMirrors) {
    await deps.codexChatManager.close(mirrorId, 'mirror superseded by the chat taking the thread over');
  }

  // Resume only what exists: a TUI stopped before it wrote anything has no
  // rollout, and a resume of that starts a fresh thread anyway — say so.
  const resumed = deps.codexChatManager.locateThread(threadId) !== null;
  const job = deps.jobOf?.(terminal.id, cwd) ?? null;
  const ownThread = job !== null && (job.threadId === null || job.threadId === threadId);
  const instanceId = deps.codexChatManager.createSession(args.agentId, {
    cwd,
    terminalId: terminal.id,
    resumeThreadId: resumed ? threadId : undefined,
    // The job's coder, continued here: bound to the job so a live message
    // reaches this session, and the thread stays pinned as the job's own.
    jobId: ownThread ? job.jobId : undefined,
    onThread: ownThread ? (id) => job.pin(id) : undefined,
    sandbox: args.sandbox ?? launch.sandbox ?? undefined,
    model: args.model ?? launch.model ?? undefined,
    effort: args.effort ?? launch.effort ?? undefined,
    env: placement.env,
    confinement: placement.confinement ?? undefined,
  });
  if (ownThread && resumed) job.pin(threadId);

  return { instanceId, claudeSessionId: threadId, cwd, resumed, stoppedTerminalCoder: stopped, retiredMirrors };
}
