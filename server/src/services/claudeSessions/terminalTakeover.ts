/**
 * Moving one Claude Code conversation between a terminal and the chat surface.
 *
 * A conversation has one writer at a time. In a terminal that writer is the
 * TUI `claude` in the PTY; in the chat it is the stream-json process this
 * server spawns. Switching surfaces therefore means moving the *process*, in
 * a fixed order that never leaves two writers alive:
 *
 *   terminal → chat   stop the TUI, wait until it is gone, then attach a
 *                     process to the same conversation (resuming it when a
 *                     transcript exists, pinning the same id when the TUI
 *                     never wrote one).
 *   chat → terminal   close the process, wait until it is gone, then type
 *                     `claude --resume <id>` into the terminal's shell.
 *
 * Both halves are awaited end to end so the HTTP response only arrives once
 * the new writer holds the conversation. The TUI is stopped with SIGTERM: the
 * CLI exits within a couple of seconds and removes its own registry entry
 * (verified on 2.1.263), and its transcript is append-only so nothing is lost
 * — except a turn that was in flight, which is why the UI says so before the
 * user chooses this.
 */

import type { ClaudeCodeSessionManager, ClaudeStreamEvent } from '../ClaudeCodeSessionManager.js';
import type { ClaudeSessionCatalog } from './ClaudeSessionCatalog.js';
import { processAlive, snapshotProcTree, type ProcSnapshot } from '../procTree.js';
import { resolveTerminalClaudeSession, type TerminalClaudeSession } from './terminalClaudeSession.js';
import { claudeResumeCommand } from './resumeCommand.js';
import { isClaudeEffortLevel, isClaudePermissionMode } from './sessionSettings.js';
import { resolveShellPid } from '../terminalStateProbe.js';
import { confinedClaudeCatalog } from './ClaudeSessionCatalog.js';
import type { CoderChatPlacement } from './resolveClaudeCwd.js';

export interface TakeoverTerminal {
  id: string;
  agentId: string;
  cwd: string;
  /** The PTY's pid — the shell, or `bwrap` for a confined one. */
  ptyPid: number | undefined;
  /** HOME the terminal's `claude` writes its registry under. */
  claudeHomeDir: string;
  /** The session id RunHQ pre-assigned to the terminal's job, if any. */
  expectedClaudeSessionId?: string | null;
  /** The job the terminal belongs to, if any — whose sandbox its coder runs in. */
  jobId?: string | null;
}

export interface TakeoverDeps {
  claudeCodeManager: ClaudeCodeSessionManager;
  /** The account's conversations — what an unconfined terminal's coder writes. */
  catalog: ClaudeSessionCatalog;
  /**
   * Where a chat taking over this terminal's conversation runs: in the
   * sandbox the terminal's coder runs in (and over that coder HOME's
   * conversations), as the account, or nowhere. Required, so no caller can
   * take a confined terminal's conversation into an unconfined process.
   */
  placementOf: (terminal: TakeoverTerminal) => CoderChatPlacement;
  terminals: {
    get(terminalId: string): TakeoverTerminal | undefined;
    /** Type into the terminal's shell. */
    write(terminalId: string, data: string): boolean;
    /** Note that a coder launch was just typed, so nothing else writes into the PTY meanwhile. */
    noteCoderLaunch?(terminalId: string): void;
  };
  /** Injectable for tests. */
  snapshot?: () => ProcSnapshot;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  isAlive?: (pid: number, procStart: string) => boolean;
  sleep?: (ms: number) => Promise<void>;
  /** How long the TUI gets to exit on SIGTERM before SIGKILL. */
  termGraceMs?: number;
  /** Byte budget for the seeded history. */
  historyBudgetBytes?: number;
}

export class TakeoverError extends Error {
  constructor(
    readonly code: 'TERMINAL_NOT_FOUND' | 'CLAUDE_UNIDENTIFIED' | 'NO_CONVERSATION' | 'STOP_FAILED' | 'TERMINAL_BUSY' | 'CLAUDE_CHAT_UNAVAILABLE',
    message: string,
  ) {
    super(message);
    this.name = 'TakeoverError';
  }
}

export interface TakeoverResult {
  instanceId: string;
  claudeSessionId: string;
  cwd: string;
  resumed: boolean;
  /** True when a TUI was stopped to make room for the process. */
  stoppedTerminalClaude: boolean;
  /**
   * Mirrors of this conversation that the take-over retired. They are superseded
   * the moment a process owns the conversation, so every client watching one has
   * to be told — not just the one that asked for the take-over.
   */
  retiredMirrors: string[];
}

const DEFAULT_TERM_GRACE_MS = 8_000;
const DEFAULT_HISTORY_BUDGET_BYTES = 600_000;
const POLL_MS = 100;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The `claude` a terminal is running, with its conversation, or null at a prompt. */
export function terminalClaude(deps: TakeoverDeps, terminal: TakeoverTerminal): TerminalClaudeSession | null {
  if (typeof terminal.ptyPid !== 'number') return null;
  const snapshot = (deps.snapshot ?? snapshotProcTree)();
  return resolveTerminalClaudeSession({ snapshot, shellPid: terminal.ptyPid, homeDir: terminal.claudeHomeDir, expectedSessionId: terminal.expectedClaudeSessionId ?? null });
}

/**
 * Where a coder at this terminal's prompt runs: the shell's CURRENT directory.
 * That is where the coder that just exited ran and filed its conversation, and
 * where the `claude --resume` a release types into this shell will run. It is
 * not the directory the PTY was spawned in — a job's terminal can be spawned
 * in the shared checkout and its kickoff `cd`s into the job's worktree, so the
 * spawn directory names a project folder holding none of its conversations.
 */
export function promptCwd(snapshot: ProcSnapshot, terminal: TakeoverTerminal): string {
  if (typeof terminal.ptyPid !== 'number') return terminal.cwd;
  return snapshot.cwdOf(resolveShellPid(snapshot, terminal.ptyPid)) ?? terminal.cwd;
}

/** What stopping a terminal's coder needs — injectable for tests. */
export type ProcessStopDeps = Pick<TakeoverDeps, 'kill' | 'isAlive' | 'sleep' | 'termGraceMs'>;

/**
 * Stop a terminal's coder process and wait until it is gone; SIGKILL if it
 * outlives the grace period. `what` names it in the error ("claude", "codex").
 */
export async function stopProcess(deps: ProcessStopDeps, pid: number, procStart: string, what = 'claude'): Promise<void> {
  const kill = deps.kill ?? ((p, sig) => process.kill(p, sig));
  const alive = deps.isAlive ?? processAlive;
  const sleep = deps.sleep ?? defaultSleep;
  const grace = deps.termGraceMs ?? DEFAULT_TERM_GRACE_MS;

  const waitGone = async (ms: number): Promise<boolean> => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (!alive(pid, procStart)) return true;
      await sleep(POLL_MS);
    }
    return !alive(pid, procStart);
  };

  try {
    kill(pid, 'SIGTERM');
  } catch {
    // ESRCH: already gone, which is what we wanted.
  }
  if (await waitGone(grace)) return;
  try {
    kill(pid, 'SIGKILL');
  } catch {
    /* gone */
  }
  if (await waitGone(2_000)) return;
  throw new TakeoverError('STOP_FAILED', `The terminal's ${what} (pid ${pid}) did not exit`);
}

export interface TakeoverArgs {
  agentId: string;
  terminalId: string;
  /**
   * The conversation to attach when the terminal is at a prompt (its `claude`
   * already exited): what a mirror was watching, or the job's own session.
   * Ignored when a `claude` is running — that one's conversation wins.
   */
  claudeSessionId?: string;
  permissionMode?: string;
  model?: string;
  effort?: import('./sessionSettings.js').ClaudeEffortLevel;
}

/**
 * Take a terminal's conversation into the chat: stop the TUI if one is
 * running, then attach a process to that conversation, bound to the terminal.
 */
export async function takeOverTerminal(deps: TakeoverDeps, args: TakeoverArgs): Promise<TakeoverResult> {
  const terminal = deps.terminals.get(args.terminalId);
  if (!terminal || terminal.agentId !== args.agentId) {
    throw new TakeoverError('TERMINAL_NOT_FOUND', 'Terminal not found');
  }

  // Decided before anything is stopped: a refusal must leave the terminal's coder running.
  const placement = deps.placementOf(terminal);
  if ('unavailable' in placement) throw new TakeoverError('CLAUDE_CHAT_UNAVAILABLE', placement.unavailable);
  // A confined terminal's coder files its conversations in its coder HOME,
  // under the sandbox's name for the directory; the chat runs in that sandbox.
  const { confinement, env, callSource } = placement;
  const catalog = confinement ? confinedClaudeCatalog(confinement) : deps.catalog;

  const running = terminalClaude(deps, terminal);
  let claudeSessionId: string;
  let cwd: string;
  let stopped = false;
  // What the terminal's process was launched with; a flag the caller did
  // not set explicitly is inherited from here, so the chat runs under the
  // same permissions the conversation was operating under.
  const launch = running?.launch ?? { model: null, permissionMode: null, effort: null };

  if (running) {
    claudeSessionId = running.claudeSessionId;
    cwd = running.cwd ?? terminal.cwd;
    await stopProcess(deps, running.pid, running.procStart);
    stopped = true;
  } else if (typeof terminal.ptyPid === 'number') {
    const snapshot = (deps.snapshot ?? snapshotProcTree)();
    // A `claude` we cannot identify must not be killed on a guess, and a shell
    // busy with something else must not have a resume typed into it later.
    // Below the shell, not the PTY: a confined PTY is bwrap, the shell its child.
    const busy = snapshot.descendantsOf(resolveShellPid(snapshot, terminal.ptyPid)).filter((p) => p.comm !== 'bash' && p.comm !== 'sh' && p.comm !== 'zsh');
    if (busy.some((p) => p.comm === 'claude')) {
      throw new TakeoverError('CLAUDE_UNIDENTIFIED', "Couldn't identify which conversation this terminal's claude is having");
    }
    if (!args.claudeSessionId) {
      throw new TakeoverError('NO_CONVERSATION', 'No Claude Code conversation is running in this terminal');
    }
    claudeSessionId = args.claudeSessionId;
    cwd = promptCwd(snapshot, terminal);
  } else {
    throw new TakeoverError('TERMINAL_NOT_FOUND', 'Terminal has no process');
  }

  // Watchers of this conversation are superseded by the process about to own
  // it; the client that held one adopts the process instead.
  const retiredMirrors = deps.claudeCodeManager.mirrorsOf(cwd, claudeSessionId);
  for (const mirrorId of retiredMirrors) {
    await deps.claudeCodeManager.close(mirrorId, 'mirror superseded by the chat process taking the conversation over');
  }

  // Resume when there is something to resume. A TUI stopped before its first
  // turn never wrote a transcript, and `--resume` on that fails outright; the
  // same id is pinned onto a new process instead so the identity the terminal
  // announced stays true.
  const history = await catalog
    .transcript(cwd, claudeSessionId, { maxBytes: deps.historyBudgetBytes ?? DEFAULT_HISTORY_BUDGET_BYTES })
    .catch(() => null);
  const resumed = history !== null;

  // Permission mode: the transcript's latest record is the TUI's *current*
  // mode (it changes with shift+tab); argv is what it started with. Neither
  // is restored by a resume, so it is passed explicitly.
  const inheritedMode = history?.settings.permissionMode ?? launch.permissionMode;
  const permissionMode = args.permissionMode ?? (isClaudePermissionMode(inheritedMode) ? inheritedMode : undefined);
  // Model: passed explicitly. A resume restores only a model that was set
  // LIVE during the conversation; one that came from a `--model` flag is
  // per-invocation and a flagless resume falls back to the user's default
  // (verified on 2.1.266). The transcript's latest assistant model is what
  // the conversation was running on, so that is what the process gets — and
  // the chip and the process agree by construction.
  const inheritedModel = launch.model ?? history?.settings.model ?? null;
  const effort = args.effort ?? (isClaudeEffortLevel(launch.effort) ? launch.effort : undefined);

  const instanceId = deps.claudeCodeManager.createSession(args.agentId, {
    callSource,
    cwd,
    resumeSessionId: resumed ? claudeSessionId : undefined,
    sessionId: resumed ? undefined : claudeSessionId,
    terminalId: terminal.id,
    seedEvents: resumed ? (history?.events ?? []) : undefined,
    seedTrimmed: history?.trimmed ?? false,
    refusedForSignIn: history?.refusedForSignIn,
    heldForUsageLimit: history?.refusedForUsageLimit,
    permissionMode,
    model: args.model ?? inheritedModel ?? undefined,
    effort,
    // The terminal's job's env, as its shell had: the coder continues the
    // job, so `runhq ready-for-review` must still resolve it.
    env,
    confinement: confinement ?? undefined,
    promptSuggestions: true,
    // A person took it over to watch and steer it here.
    approvals: true,
    fileCheckpointing: true,
  });

  // Report the directory the manager attached in (the resolved path — the
  // conversation's real address), not the name the terminal was spawned by.
  const attachedCwd = deps.claudeCodeManager.getSession(instanceId)?.cwd ?? cwd;
  return { instanceId, claudeSessionId, cwd: attachedCwd, resumed, stoppedTerminalClaude: stopped, retiredMirrors };
}

export interface ReleaseArgs {
  agentId: string;
  instanceId: string;
}

export interface ReleaseResult {
  claudeSessionId: string;
  /** The terminal the conversation was resumed in, or null when there was none to type into. */
  terminalId: string | null;
  /** The command a terminal needs to pick the conversation up, for the caller's own use. */
  resumeCommand: string;
}

/**
 * Hand the chat's conversation back to its terminal: close the process (awaited
 * — the transcript must be free before anything else writes), then resume the
 * conversation in the terminal the session came from, if it is still there and
 * sitting at a prompt.
 */
export async function releaseToTerminal(deps: TakeoverDeps, args: ReleaseArgs): Promise<ReleaseResult> {
  const session = deps.claudeCodeManager.getSession(args.instanceId);
  if (!session || session.agentId !== args.agentId) {
    throw new TakeoverError('TERMINAL_NOT_FOUND', 'Instance not found');
  }
  const { claudeSessionId } = session;
  // Carry the chat's settings back into the shell, so a mode or model chosen
  // here is what the terminal comes back running with. Effort is the flag
  // this process was launched with (what re-attaching with a new level
  // set), not the level the CLI reports: a chat launched without one hands
  // back a resume without one, leaving the CLI's own default to apply.
  const settings = deps.claudeCodeManager.getSettings(args.instanceId);
  const resumeCommand = claudeResumeCommand(claudeSessionId, { ...settings, effort: session.launchEffort });
  const terminal = session.terminalId ? deps.terminals.get(session.terminalId) : undefined;

  // Decide whether the shell can take a command BEFORE giving up the process,
  // so a busy shell leaves the chat intact rather than orphaning the conversation.
  if (terminal && terminal.agentId === args.agentId && typeof terminal.ptyPid === 'number') {
    const snapshot = (deps.snapshot ?? snapshotProcTree)();
    // At a prompt = nothing below the SHELL. A confined PTY is bwrap, whose
    // descendants always include the shell itself.
    if (snapshot.descendantsOf(resolveShellPid(snapshot, terminal.ptyPid)).length > 0) {
      throw new TakeoverError('TERMINAL_BUSY', 'The terminal is running something else');
    }
  }

  await deps.claudeCodeManager.close(args.instanceId, 'handed to the terminal (claude --resume)');
  // The terminal's `claude` writes a permission-mode record when it starts
  // and on every change; from here the transcript says what mode it is in.
  deps.claudeCodeManager.forgetPermissionMode(claudeSessionId);
  // An interactive `claude --resume` loads the whole conversation and takes
  // no branch point (the CLI ignores --resume-session-at outside --print), so
  // a rewind not yet written to is not the terminal's to continue.
  deps.claudeCodeManager.forgetBranch(claudeSessionId);

  if (!terminal || terminal.agentId !== args.agentId) {
    return { claudeSessionId, terminalId: null, resumeCommand };
  }
  deps.terminals.noteCoderLaunch?.(terminal.id);
  deps.terminals.write(terminal.id, `${resumeCommand}\r`);
  return { claudeSessionId, terminalId: terminal.id, resumeCommand };
}
