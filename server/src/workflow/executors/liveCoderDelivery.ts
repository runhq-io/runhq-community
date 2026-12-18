/**
 * liveCoderDelivery.ts — the one place that knows how to deliver a human
 * message to a live coder (claude / codex) in a PTY session.
 *
 * It models the genuine split the terminal node hid:
 *
 *  - **alive** — the coder's TUI is already running in this session. There is no
 *    shell prompt to run a command at, so we write raw keystrokes into the
 *    running process (claude: the framed line + Enter; codex: bracketed paste +
 *    Enter). This is `kind`-bound and CANNOT be a configurable command.
 *  - **not-alive** — no coder is running (fresh/restored session after a
 *    restart/crash). There IS a shell prompt, so we run a normal command that
 *    resumes/relaunches the coder WITH the message inline so it submits on
 *    launch. This command is the configurable, graph-visible part (the Live
 *    Coder node's `command`; the legacy terminal shim passes the built-in
 *    `defaultResumeCommand`).
 *
 * Which branch fires is decided by `isCoderAlive` (a /proc process-tree walk in
 * the engine) — it reads reality, so a restart that silently killed the coder is
 * correctly seen as not-alive. The branch is returned for run-output visibility.
 */
import { shellQuote } from '../../utils/shellQuoting.js';
import { CODEX_LAUNCH_FLAGS } from '../templates.js';
import { SandboxUnavailableError, SANDBOX_REFUSAL_MESSAGE } from '../../services/SandboxSpawnService.js';
import { coderOwningPty, markCoderLaunched } from '../coderPtyOwnership.js';
import {
  deriveJobClaudeLaunchSpec,
  renderClaudeTerminalInvocation,
  type JobClaudeLaunchSpec,
} from '../../services/claudeSessions/jobClaudeLaunchSpec.js';

export type CoderKind = 'claude' | 'codex';

/** Where to look for a task's resumable coder session. */
export interface CoderSessionRef {
  /** The task the session must belong to — its pre-assigned session id derives from it (jobSession.ts). */
  taskId: string;
  /** The coder's working directory (worktree when the job has one, else the project checkout). */
  cwd?: string | undefined;
}

/**
 * Resolves the resumable session id pinned to a task, or null to start fresh.
 * Codex-only in practice (claude names its own sessions), but kind-taking so the
 * executors stay coder-agnostic.
 */
export type CoderSessionResolver = (kind: CoderKind, ref: CoderSessionRef) => string | null;

/** Bracketed-paste control sequences — deliver text verbatim into a TUI. */
export const PASTE_START = '\x1b[200~';
export const PASTE_END = '\x1b[201~';

export interface LiveCoderSessionResolver {
  resolveOrCreate(jobId: string, terminalId: string): Promise<{ sessionId: string; created: boolean }>;
  write(sessionId: string, data: string): void;
}

export interface LiveCoderDeliveryDeps {
  sessionResolver: LiveCoderSessionResolver;
  /** Is the coder a live descendant of this session's shell right now? */
  isCoderAlive?: (sessionId: string, kind: CoderKind) => boolean;
  /** Prefer the process that owns Claude's conversation; for chat-launched
   * jobs this also resumes a dead process instead of falling into the PTY. */
  /** The chat-owned Codex counterpart: the job's coder is a Codex chat session, keyed by the job. */
  chatOwnedCodex?: {
    deliverToLiveOwner(jobId: string, content: string): string | null;
    resumeAndDeliver(args: { jobId: string; agentId: string; terminalId: string; taskId: string; cwd: string; prompt: string; content: string }): Promise<string | null>;
  };
  chatOwnedClaude?: {
    deliverToLiveOwner(cwd: string, claudeSessionId: string, content: string): string | null;
    resumeAndDeliver(args: {
      jobId: string; agentId: string; terminalId: string;
      spec: JobClaudeLaunchSpec; content: string;
    }): Promise<string | null>;
  };
}

/**
 * Who a message delivered to a running coder came from — decided by the code
 * that fires the message trigger, never guessed from the text:
 *
 *  - `widget`: a person in the ticket's widget Live session. They cannot see
 *    the coder; its terminal and conversation are the team's. The only way an
 *    answer reaches them is `runhq say`.
 *  - `member`: a teammate writing in the job's chat or on its task. They read
 *    the coder's own reply where they wrote.
 *  - `runhq`: RunHQ itself — a follow-up it composed (resolve conflicts, fix an
 *    audit, sync the base branch, switch coder) or the assistant acting on its
 *    own. Nobody is waiting on a chat reply; the instruction is the message.
 */
export type LiveMessageOrigin = 'widget' | 'member' | 'runhq';

/**
 * The reply reminder for a widget-origin message. The coder is told about
 * `runhq say` once in its kickoff prompt, but on a live message it would often
 * just process the text and keep working WITHOUT replying — the person in the
 * widget session sees nothing back. Restating it on every widget message is what
 * makes the coder reliably answer. It is ONLY for them: told the same about a
 * teammate or a RunHQ follow-up, the coder narrated into `runhq say` for an
 * audience that was reading its reply anyway.
 */
const REPLY_REMINDER =
  'Reply to them now by running: runhq say "<your reply>". They are waiting on you in the live chat and cannot see this terminal.';

/**
 * Frame a message so the coder reads who sent it, and — for a widget user —
 * how to answer them. A RunHQ follow-up is delivered as written.
 */
export function frameLiveMessage(
  origin: LiveMessageOrigin,
  actor: { name?: string | null; externalUserId?: string } | undefined,
  message: string,
): string {
  if (origin === 'runhq') return message;
  const who = actor?.name ?? actor?.externalUserId ?? 'staff';
  if (origin === 'widget') return `[Live-chat message from widget user ${who}. ${REPLY_REMINDER}] ${message}`;
  return `[Message from ${who}] ${message}`;
}

/**
 * The origin a message trigger's input carries. Every fire sets it; a run
 * checkpointed before it existed carries none and is read by its trigger kind,
 * as it was framed then.
 */
export function liveMessageOriginOf(trig: { kind?: string; origin?: LiveMessageOrigin } | undefined): LiveMessageOrigin {
  return trig?.origin ?? (trig?.kind === 'widget-message' ? 'widget' : 'member');
}

/**
 * Keystroke-inject the framed message into an ALREADY-RUNNING coder TUI.
 *
 * BOTH the Claude and Codex TUIs mishandle a raw `text\r`: the text lands in the
 * input box but the Enter does NOT submit it (verified live in a real PTY for
 * both — raw write left the message unsent; bracketed paste + a separate Enter
 * submitted it). So we always bracketed-paste the text (ESC[200~ … ESC[201~,
 * delivered verbatim) and then send a separate Enter to submit. `kind` is kept
 * for symmetry with the resume path, which DOES differ per coder.
 */
export function injectIntoLiveCoder(write: (data: string) => void, _kind: CoderKind, framed: string): void {
  write(`${PASTE_START}${framed}${PASTE_END}`);
  write('\r');
}

export interface DeliverLiveMessageArgs {
  jobId: string;
  terminalId: string;
  kind: CoderKind;
  /** The framed message (see frameLiveMessage). */
  framed: string;
  /**
   * Command to run when the coder is NOT already running — already resolved (no
   * trailing newline). Resumes/relaunches the coder with the message inline so
   * it submits on launch. From the Live Coder node's `command`, or the legacy
   * shim's `defaultResumeCommand`.
   */
  resumeCommand: string;
  /** Conversation identity used to prefer a chat process over PTY delivery. */
  agentId?: string;
  taskId?: string;
  cwd?: string;
  claudeSessionId?: string;
}

export interface DeliverLiveMessageResult {
  sessionId: string;
  /**
   * Which branch fired — surfaced into run output for visibility.
   * `refused`: session creation hit `SandboxUnavailableError` (this server
   * cannot confine an untrusted/widget-origin agent) — nothing was written,
   * `sessionId` is `''`. Callers must treat this as NOT delivered and surface
   * it to the user (see `refuseUnconfinedLiveCoder` below).
   */
  branch: 'chat' | 'injected' | 'resumed' | 'refused';
}

/**
 * Deliver the message: resolve the PTY session, decide alive vs not-alive, and
 * either keystroke-inject (alive) or run the resume command (not-alive).
 *
 * Fails CLOSED on `SandboxUnavailableError`: resolveOrCreate ultimately calls
 * `TerminalSessionManager.createSession`, which throws when this server
 * cannot confine an untrusted (widget-origin) job. Rather than let that
 * propagate raw into the workflow engine's generic step-failure handling
 * (which fails the RUN but never touches the JOB's status — see
 * `refuseUnconfinedLiveCoder`), we catch it here and return a distinguished
 * `branch: 'refused'` result. Any other error propagates unchanged.
 */
export async function deliverLiveMessage(
  deps: LiveCoderDeliveryDeps,
  args: DeliverLiveMessageArgs,
): Promise<DeliverLiveMessageResult> {
  // One conversation, one writer. This check precedes even PTY resolution so
  // a chat-owned process (including an explicit terminal takeover) can never
  // leave a second message queued in an idle companion shell.
  if (
    args.kind === 'claude' && deps.chatOwnedClaude &&
    args.agentId && args.cwd && args.claudeSessionId
  ) {
    const instanceId = deps.chatOwnedClaude.deliverToLiveOwner(
      args.cwd,
      args.claudeSessionId,
      args.framed,
    );
    if (instanceId) return { sessionId: instanceId, branch: 'chat' };
  }
  if (args.kind === 'codex' && deps.chatOwnedCodex) {
    const instanceId = deps.chatOwnedCodex.deliverToLiveOwner(args.jobId, args.framed);
    if (instanceId) return { sessionId: instanceId, branch: 'chat' };
  }

  // Fail CLOSED when this server cannot confine an untrusted job: no PTY, no write.
  let sessionId: string;
  let created: boolean;
  try {
    ({ sessionId, created } = await deps.sessionResolver.resolveOrCreate(args.jobId, args.terminalId));
  } catch (err) {
    if (err instanceof SandboxUnavailableError) {
      return { sessionId: '', branch: 'refused' };
    }
    throw err;
  }
  // Which coder is in this PTY — ANY coder, not just the one this node calls itself, and
  // including one that has been launched but has not finished forking.
  //
  // Asking only about `args.kind` was a hole: a node tagged `claude` (or an untagged one,
  // which the legacy shim defaults to `claude`) pointed at a terminal where CODEX is
  // running would see "claude is not alive", take the not-alive branch, and type
  // `claude --resume …` straight into the codex TUI. And asking `/proc` ALONE is fail-open:
  // a launch is fire-and-forget, so a message arriving in the gap before the process exists
  // would see a free shell and write a command into the TUI about to come up. The question
  // that matters is whether the PTY has a coder in it at all; the injector is kind-agnostic
  // (both TUIs take a bracketed paste + Enter), so the message goes to whoever is there.
  const aliveKind = coderOwningPty(
    deps.isCoderAlive ? { isCoderAlive: deps.isCoderAlive } : {},
    sessionId,
    created,
  );
  const write = (data: string) => deps.sessionResolver.write(sessionId, data);

  if (aliveKind) {
    injectIntoLiveCoder(write, aliveKind, args.framed);
    return { sessionId, branch: 'injected' };
  }
  // A chat-launched job whose process died keeps Chat ownership. Only revive
  // it after proving the companion PTY has no coder: if the user explicitly
  // handed the conversation to Terminal, that TUI remains the sole writer and
  // the alive branch above receives the message instead.
  if (
    args.kind === 'claude' && deps.chatOwnedClaude &&
    args.agentId && args.taskId && args.cwd && args.claudeSessionId
  ) {
    const spec = deriveJobClaudeLaunchSpec({ taskId: args.taskId, cwd: args.cwd, prompt: '' });
    const instanceId = await deps.chatOwnedClaude.resumeAndDeliver({
      jobId: args.jobId,
      agentId: args.agentId,
      terminalId: sessionId,
      spec,
      content: args.framed,
    });
    if (instanceId) return { sessionId: instanceId, branch: 'chat' };
  }
  if (args.kind === 'codex' && deps.chatOwnedCodex && args.agentId && args.taskId && args.cwd) {
    const instanceId = await deps.chatOwnedCodex.resumeAndDeliver({
      jobId: args.jobId,
      agentId: args.agentId,
      terminalId: sessionId,
      taskId: args.taskId,
      cwd: args.cwd,
      prompt: '',
      content: args.framed,
    });
    if (instanceId) return { sessionId: instanceId, branch: 'chat' };
  }
  // No coder here — the resume command LAUNCHES one, so it claims the PTY from this instant.
  markCoderLaunched(sessionId, args.kind);
  write(args.resumeCommand + '\r');
  return { sessionId, branch: 'resumed' };
}

export interface DefaultResumeCommandArgs {
  taskId: string;
  framed: string;
  /** Resolved coder cwd; part of the shared launch spec (shell `cd` stays path-specific). */
  cwd?: string;
  /** `cd <worktree> && ` or '' — keeps the resume inside the isolated worktree. */
  cdPrefix: string;
  /**
   * The session this coder can actually RESUME, or null when there is nothing to
   * resume and it has to be started instead. Resolved engine-side per kind (see
   * `resolveCoderSessionId`): codex's from its rollout files, claude's from
   * whether the CLI holds the job's pinned conversation at all.
   */
  coderSessionId: string | null;
}

/**
 * The built-in resume/relaunch command. Used by the legacy terminal shim and as
 * the seed `command` for a new Live Coder node. The message rides inline so the
 * coder submits it on launch (typing it into a not-yet-ready TUI drops the
 * Enter). Interactive (no --print / codex exec) so the TUI stays open to steer.
 */
export function defaultResumeCommand(kind: CoderKind, args: DefaultResumeCommandArgs): string {
  if (kind === 'codex') {
    // CODEX_LAUNCH_FLAGS on the resume branch too: a resumed session that comes back up
    // on an approval prompt is a coder nobody can unblock (the human is in the
    // live chat, not the terminal).
    return args.coderSessionId
      ? `${args.cdPrefix}codex resume ${shellQuote(args.coderSessionId)} ${CODEX_LAUNCH_FLAGS} ${shellQuote(args.framed)}`
      : `${args.cdPrefix}codex ${CODEX_LAUNCH_FLAGS} ${shellQuote(args.framed)}`;
  }
  // By the job's pre-assigned session id: `--resume <name>` is a picker
  // search, not a lookup (it exits 1 for `task:` names). The name stays on
  // the command as the display name and as what the liveness `pgrep` matches.
  //
  // …and only when there IS a conversation under that id. `--resume` at an id the
  // CLI does not hold is not a no-op and not a fresh start: it exits 1 with "No
  // conversation found with session ID: <id>", so the message is lost and no coder
  // comes up. A job whose coder died before writing a transcript would never accept
  // another message. Starting the session on the message is what the codex branch
  // above has always done; claude just never asked the question.
  const spec = deriveJobClaudeLaunchSpec({
    taskId: args.taskId,
    cwd: args.cwd ?? '',
    prompt: args.framed,
  });
  return args.cdPrefix + renderClaudeTerminalInvocation(spec, {
    attach: args.coderSessionId ? 'resume' : 'new',
    includePrompt: true,
  });
}

// ---------------------------------------------------------------------------
// Fail-closed refusal (SandboxUnavailableError) — shared by the LiveCoder node
// executor and the legacy Terminal-node widget-message shim, both of which
// call `deliverLiveMessage` above and must handle `branch: 'refused'`.
// ---------------------------------------------------------------------------

/**
 * Structural subset of `AgentChatPoster` (see `../claudeTypes.js`) needed here
 * — posts an assistant message into the job's backing chat channel (resolves
 * jobId → channelId itself, no-ops on a headless/channelless job). Reusing
 * this existing, already-wired abstraction (also used by TerminalNodeExecutor)
 * instead of a bespoke channelService/eventBus pairing.
 */
export interface LiveCoderChatPoster {
  post(args: { jobId: string; agentId: string | null; message: string; metadata?: Record<string, unknown> }): boolean;
}

/** Structural deps needed to notify a job's chat + mark it needs_help. Narrow
 *  interfaces (not the concrete classes) so this stays testable without a DB. */
export interface LiveCoderRefusalDeps {
  chatPoster?: LiveCoderChatPoster;
  jobService?: {
    updateStatus(
      id: string,
      status: string,
      fields?: { statusSummary?: string | null },
    ): { id: string } | null;
  };
  eventBus?: {
    emit(event: string, ...args: unknown[]): void;
  };
}

/**
 * Called by a node executor when `deliverLiveMessage` returns
 * `branch: 'refused'` (this server cannot confine an untrusted/widget-origin
 * job). Posts the same refusal text `WidgetCoderLauncher` uses into the job's
 * AGENT CONVERSATION via `chatPoster` (role `assistant` — required for
 * `attachLiveCoderMirror` to forward it to the widget's live session, which
 * only mirrors `role: 'assistant'`), and marks the job `needs_help` (the only
 * "stuck, needs a human" value in `JobStatus`) so it doesn't hang in whatever
 * status it was in before this delivery attempt. Either dep may be absent
 * (e.g. a headless run, or the legacy Terminal-node shim which isn't wired
 * with them) — each half is independently best-effort.
 */
export function refuseUnconfinedLiveCoder(
  deps: LiveCoderRefusalDeps,
  args: { jobId: string },
): void {
  const { jobId } = args;

  try {
    deps.chatPoster?.post({ jobId, agentId: null, message: SANDBOX_REFUSAL_MESSAGE });
  } catch (err) {
    console.error(`[liveCoderDelivery] Failed to post sandbox-refusal message for job ${jobId}:`, err);
  }

  try {
    const updated = deps.jobService?.updateStatus(jobId, 'needs_help', {
      statusSummary: 'Secure workspace isolation unavailable',
    });
    if (updated) deps.eventBus?.emit('job:change', updated, 'updated');
  } catch (err) {
    console.error(`[liveCoderDelivery] Failed to mark job ${jobId} needs_help after sandbox refusal:`, err);
  }

  console.error(`[liveCoderDelivery] Refused unconfined live-coder delivery for job ${jobId}: secure sandbox unavailable`);
}
