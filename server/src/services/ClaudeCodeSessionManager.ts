/**
 * Claude Code Session Manager
 *
 * Manages headless `claude` CLI subprocesses driven in **stream-json** mode and
 * surfaces their newline-delimited JSON event stream to the client — the data
 * backing the GUI "Claude Code" chat surface.
 *
 * This is deliberately NOT a PTY (that is `TerminalSessionManager`'s job, and is
 * what renders Claude Code's own text UI). We spawn:
 *
 *   claude --print --verbose \
 *     --output-format stream-json --input-format stream-json \
 *     --include-partial-messages --replay-user-messages \
 *     --permission-prompt-tool stdio \
 *     [--session-id <uuid> | --resume <uuid>]
 *
 * `--permission-prompt-tool stdio` is what makes the CLI offer its interactive
 * question tool here at all, and turns every permission ask into an inbound
 * `control_request` this manager answers. See claudeSessions/questionAsk.ts.
 *
 * and parse each stdout line into a structured event. The client renders those
 * events natively (markdown, tool cards) instead of scraping ANSI output.
 *
 * ## One conversation, two surfaces
 *
 * A `claude` conversation is a durable object the CLI persists under
 * `~/.claude/projects/<slug(cwd)>/<sessionId>.jsonl`. A PTY running
 * `claude --resume <id>` and the subprocess spawned here are just two ways to
 * attach to the same conversation, so work can move between a terminal on a
 * laptop and this chat surface on a phone without losing context.
 *
 * Two rules follow from that, and both are enforced here:
 *
 * 1. **The session id is known at spawn time.** A fresh session is started with
 *    `--session-id <uuid>` we mint, because with `--input-format stream-json`
 *    the CLI emits nothing at all — including `system/init` — until the first
 *    user turn arrives (verified against claude 2.1.252). Waiting for `init`
 *    would leave the UI unable to offer a handoff until the user had already
 *    said something.
 * 2. **At most one process may be attached to a conversation.** Two live
 *    processes would interleave writes into one transcript. `createSession`
 *    refuses to attach to a conversation this manager already has open.
 *
 * ## Settings that move while the process runs
 *
 * Right after spawning, an `initialize` control request is sent (as the Agent
 * SDK does); its response carries the CLI's model list and current permission
 * mode. Permission mode and model can then be changed live with
 * `set_permission_mode` / `set_model` control requests — both verified to
 * take effect mid-conversation on 2.1.263. Effort (`--effort`) has no
 * `set_effort` and only moves by re-attaching; but the level the CLI is
 * actually running at — its own default when no flag was passed — is not in
 * either answer, so it is read back with `get_settings` (`applied.effort`,
 * verified 2.1.268) after `initialize` and again after every model change,
 * since which levels exist depends on the model. Every change is announced
 * as a synthetic `runhq:settings` event so all clients repaint.
 *
 * ## Mirrors: watching without writing
 *
 * A conversation a *terminal* is driving cannot be attached to at all — the
 * TUI in the PTY is its writer. It can still be watched: a **mirror** session
 * has no process and takes no lock; it tails the transcript the TUI appends
 * to and emits the same events a live process would (minus token partials).
 * The client renders it through the same replay/stream path with the composer
 * disabled. Taking the conversation over — stopping the TUI and attaching a
 * real process — is a separate, explicit step (see terminalTakeover.ts).
 *
 * Auth: the subprocess inherits the user's own cached `claude` login (creds on
 * the persisted volume) — usage bills to their Claude subscription. We
 * deliberately strip `ANTHROPIC_API_KEY` from the child env so a key present in
 * the container does NOT silently route usage through (and bill) RunHQ's
 * Anthropic account; subscription auth is the intended path.
 *
 * A message the CLI refused for want of a sign-in is not lost. A job's
 * kickoff is written the moment the job starts, which on a new workspace is
 * before anyone has signed in (or after the login expired); the CLI answers
 * "Not logged in · Please run /login" and the conversation now reads as
 * started. The sign-in panel's restart (and the job's Resume) reopen the
 * conversation with `--resume`, which sends nothing, so the person had to type
 * "continue". The caller reads what the transcript ends refusing
 * (`refusedForSignIn`) and the process that resumes the conversation sends it
 * again. The transcript, not this process's memory, because a deploy between
 * the refusal and the sign-in restarts the server.
 *
 * A message the CLI refused because the account hit a usage limit is not lost
 * either, but it is HELD rather than re-sent: the limit may well still hold.
 * The refused turn's prompt (known by the uuid the CLI echoes it under) waits
 * in the session — or, after a restart, is read back from the transcript
 * (`refusedForUsageLimit`) — until the workspace's Claude account has room
 * again: the account pool switched to one that does, or the limit reset. Then
 * `retryUsageLimited` sends it, and the job carries on with nobody watching.
 * A turn refused with no prompt of ours — one the CLI started by itself (a
 * background task's notification), or one refused partway through its work —
 * is held too, as a message that carries the conversation on
 * (`USAGE_LIMIT_CONTINUATION`): otherwise nothing is held, and the job sits
 * idle after the limit resets.
 */

import { EventEmitter } from 'events';
import { isAuthFailureMessage, isFiledMainMessage, isSignInRefusalResult, isUsageLimitMessage, usageLimitHit, usageWindowsFromRateLimitEvent, type ClaudeUsageLimitHit } from '@runhq/server-protocol';
import { spawn as nodeSpawn } from 'child_process';
import { asWorkload } from './workloadPriority.js';
import { cwdForJob } from './principals/isolationRegistry.js';
import { stripServerSecrets } from '../utils/safeEnv.js';
import { randomUUID } from 'crypto';
import {
  activeChain,
  boundReplayedImages,
  branchPointBefore,
  conversationTurns,
  isHumanPrompt,
  promptToTitle,
  transcriptToEvents,
  userText,
  startsToolCall,
  endsStreamPreview,
  isCliInjectedUserEvent,
  isStreamPreviewEvent,
  recordToEvent,
  replayedImageChars,
  stripThinkingSignatures,
  stripToolUseResult,
  transformImageBlocks,
  truncateReplayedContent,
  type ConversationTurn,
  type TranscriptRecord,
  USAGE_LIMIT_CONTINUATION,
} from './claudeSessions/transcriptRecords.js';
import { replayPage, type ReplayPage } from './claudeSessions/replayPage.js';
import { branchArgs, isFork, readTranscriptTail, type ConversationBranch, type ConversationBranchLedger } from './claudeSessions/conversationBranches.js';
import {
  approvalAnnouncement,
  approvalPrompt,
  alwaysAllowSuggestions,
  buildApprovalResponse,
  isApprovalAsk,
  type ClaudeApprovalDecision,
} from './claudeSessions/toolApproval.js';
import {
  readTranscriptArchive,
  type TranscriptArchiveCursor,
  type TranscriptArchivePage,
} from './claudeSessions/transcriptArchive.js';
import { isValidAgentId, readSubagentTranscript, subagentTranscriptPath, type SubagentTranscriptRead } from './claudeSessions/subagentTranscript.js';
import { conversationOutlines, type ConversationOutlineRead } from './conversationOutline.js';
import { TranscriptTailer } from './claudeSessions/TranscriptTailer.js';
import { ClaudeGoalTracker } from './claudeSessions/goalTracker.js';
import type { ConversationModeLedger, RecordedPermissionMode } from './claudeSessions/conversationModes.js';
import type { ConversationSettingsLedger } from './claudeSessions/conversationSettings.js';
import type { CoderConfinement } from './coderSandbox.js';
import { CLAUDE_BYPASS_MODE, PASSTHROUGH_CODER_LAUNCH_SAFETY, type ClaudeSettingsObject, type CoderLaunchSafety } from './agentSafety/coderLaunchSafety.js';
import { canonicalizeCwd } from './claudeSessions/transcriptPaths.js';
import { fileSuggestionPathsFrom, MAX_FILE_QUERY_LENGTH, slashCommandsFrom, terminalOnlyCommandsFrom, type ClaudeSlashCommand } from './claudeSessions/slashCommands.js';
import { existsSync } from 'fs';
import {
  appliedEffortFrom,
  type ClaudeEffortLevel,
  type ClaudeModelOption,
  type ClaudeSessionSettings,
  type ClaudeUserContentBlock,
} from './claudeSessions/sessionSettings.js';
import {
  buildAnswerResponse,
  buildRefusalResponse,
  isQuestionAsk,
  noApprovalSurfaceMessage,
  parseToolAsk,
  QUESTION_DISMISSED_MESSAGE,
  questionTexts,
  STDIO_PERMISSION_PROMPT_TOOL,
  type ClaudeQuestionAnswer,
  type ClaudeToolAsk,
} from './claudeSessions/questionAsk.js';
import { callSourceEnv, type CallSource } from './coderUsageAttribution.js';

/** A single event off the claude stream-json stdout, or a synthetic `runhq:*`. */
export interface ClaudeStreamEvent {
  type: string;
  subtype?: string;
  session_id?: string;
  [key: string]: unknown;
}

/**
 * Minimal structural view of the child process we depend on. Lets tests inject
 * a fake without pulling in the full `ChildProcess` type surface.
 */
export interface ClaudeChild {
  pid?: number;
  stdin: { write(chunk: string): unknown; end?(): unknown } | null;
  stdout: { on(event: 'data', cb: (chunk: Buffer | string) => void): unknown } | null;
  stderr: { on(event: 'data', cb: (chunk: Buffer | string) => void): unknown } | null;
  on(event: 'exit', cb: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: 'error', cb: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export type ClaudeSpawnFn = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
) => ClaudeChild;

const defaultSpawn: ClaudeSpawnFn = (command, args, options) => {
  const launch = asWorkload(command, args, options.env, { cwd: options.cwd });
  return nodeSpawn(launch.command, launch.args, { ...options, env: launch.env, stdio: ['pipe', 'pipe', 'pipe'] }) as unknown as ClaudeChild;
};

/** Default cap on the per-session replayable event ring buffer. */
const DEFAULT_MAX_EVENT_LOG_BYTES = 2 * 1024 * 1024; // 2 MB

/**
 * Default cap on the base64 image payload the ring holds, budgeted apart from
 * the conversation so a run of screenshots cannot evict what was said. Roughly
 * 2.2 MB of picture — a dozen composer-downscaled screenshots.
 */
const DEFAULT_MAX_EVENT_LOG_IMAGE_CHARS = 3_000_000;

/** How long a closing session gets to exit on SIGTERM before it is killed. */
const DEFAULT_CLOSE_GRACE_MS = 5_000;

/** stderr substrings that indicate the failure was an auth/login problem. */
const AUTH_HINT_RE = /log\s?in|sign\s?in|authenticat|unauthor|api key|credential|subscription|expired|forbidden|401/i;

/**
 * Separator for the attach-registry key. A session id is always a fixed-length
 * UUID appended last, so `cwd + SEP + id` is injective for any separator; the
 * escape is written out rather than embedded as a raw NUL byte, which would
 * make git treat this source file as binary.
 */
const LOCK_KEY_SEP = '\u0000';

/**
 * Raised when a conversation already has a live process attached. Callers turn
 * this into a 409 and point the user at the tab that already owns it, rather
 * than starting a second writer against one transcript.
 */
export class ClaudeSessionBusyError extends Error {
  constructor(
    readonly claudeSessionId: string,
    readonly instanceId: string,
  ) {
    super(`Claude Code session ${claudeSessionId} is already open in ${instanceId}`);
    this.name = 'ClaudeSessionBusyError';
  }
}

export interface ClaudeCodeSessionManagerConfig {
  /** Default working directory for spawned sessions. */
  defaultCwd?: string;
  /** Path/name of the claude binary. Defaults to `claude` (resolved on PATH). */
  claudeBin?: string;
  /** Extra env merged into the child env (after secret stripping). */
  extraEnv?: Record<string, string>;
  /** Injectable spawn for tests. Defaults to child_process.spawn. */
  spawnFn?: ClaudeSpawnFn;
  /** Override the replay buffer cap (bytes). */
  maxEventLogBytes?: number;
  /** Override the cap on base64 image payload held in the replay buffer. */
  maxEventLogImageChars?: number;
  /** Injectable id minter for tests. Defaults to crypto.randomUUID. */
  newSessionId?: () => string;
  /** Injectable minter for the uuid a sent message carries. Defaults to crypto.randomUUID. */
  newMessageId?: () => string;
  /** Injectable transcript follower for mirrors. Defaults to a real TranscriptTailer. */
  followerFactory?: TranscriptFollowerFactory;
  /** How long a control request may wait for the CLI's answer. */
  controlTimeoutMs?: number;
  /**
   * Where the mode each conversation runs in is kept across restarts, so a
   * relaunch continues in it — see conversationModes.ts. Without one, a
   * relaunch has only the transcript to go on.
   */
  modeLedger?: ConversationModeLedger;
  /**
   * Where the model and `--effort` chosen for each conversation are kept
   * across restarts, so a relaunch naming neither continues with them — see
   * conversationSettings.ts. Without one, such a relaunch gets whatever the
   * CLI resumes on by itself.
   */
  settingsLedger?: ConversationSettingsLedger;
  /**
   * Where the CLI keeps each conversation's transcript — what a reader who
   * scrolls past the start of the replay is shown next (see
   * {@link ClaudeCodeSessionManager.getArchive}). Without it, the replay is
   * all there is to read.
   */
  transcripts?: ClaudeTranscriptLocator;
  /**
   * Where a rewind or fork waits for the conversation's next message — see
   * conversationBranches.ts. Without one, neither is offered.
   */
  branchLedger?: ConversationBranchLedger;
  /**
   * The edition's coder-launch rules (agentSafety/coderLaunchSafety.ts): under
   * Community's, a session that is not confined never starts in, or switches
   * to, bypassPermissions. Default: pass everything through (Cloud).
   */
  coderSafety?: CoderLaunchSafety;
  /**
   * The approval-gate hook settings (`--settings` JSON, coderLaunchSafety.ts
   * claudeGateSettings) for a session in `cwd`, or null for none. Only
   * consulted when `coderSafety.gatesCoderTools`.
   */
  coderGateSettings?: (ctx: { cwd: string; env?: Record<string, string> }) => ClaudeSettingsObject | null;
}

/** Finds a conversation's transcript by id, wherever the CLI filed it — `ClaudeConversationStore` is one. */
/** What `taskOutput` reads — see {@link ClaudeCodeSessionManager.taskOutput}. */
export interface ClaudeTaskOutput {
  /** The end of the output, as the command wrote it (UTF-8, ANSI escapes and all). */
  output: string;
  /** The size of the whole output, in bytes. */
  totalBytes: number;
  /** `output` is only the end of it. */
  truncated: boolean;
}

export interface ClaudeTranscriptLocator {
  /** The transcript of `claudeSessionId`, or null; `cwd` is only a hint. */
  locate(claudeSessionId: string, cwd?: string): string | null;
}

/** An archive read's outcome — see {@link ClaudeCodeSessionManager.getArchive}. */
export type ClaudeArchiveRead =
  | { kind: 'page'; page: TranscriptArchivePage }
  /** The session's transcript cannot be found, or does not hold the cursor. */
  | { kind: 'unavailable' };

/** A subagent transcript read's outcome — see {@link ClaudeCodeSessionManager.getAgentTranscript}. */
export type ClaudeAgentTranscriptRead =
  | { kind: 'read'; read: SubagentTranscriptRead }
  /** The session's transcript cannot be found, so neither can its agents'. */
  | { kind: 'unavailable' };

export type ClaudeSessionKind = 'process' | 'mirror';

export interface CreateClaudeSessionOptions {
  /**
   * What this process is for — the `X-Call-Source` it sends on every model
   * call, so the usage ledger can say which feature spent the tokens
   * (coderUsageAttribution.ts). A job's process also carries its job's
   * headers in `env`.
   */
  callSource: CallSource;
  /** Working directory (defaults to config.defaultCwd). */
  cwd?: string;
  /** Resume an existing claude session id instead of starting a new conversation. */
  resumeSessionId?: string;
  /**
   * Start a NEW conversation under this id rather than a minted one. Used when
   * a terminal's `claude` is taken over before it ever wrote a transcript:
   * `--resume` would fail ("No conversation found"), but pinning the same id
   * keeps the conversation's identity the terminal already announced.
   */
  sessionId?: string;
  /** The terminal pane this session was opened from, when it was. */
  terminalId?: string;
  /** Permission posture passed to `--permission-mode`. */
  permissionMode?: string;
  /**
   * Whether the session may be switched to `bypassPermissions` while it runs.
   * The CLI refuses that switch ("the session was not launched with
   * --dangerously-skip-permissions") unless the launch said it may, so the
   * chat surface — which offers Bypass in its mode picker — launches every
   * session with `--allow-dangerously-skip-permissions` (the allowance only;
   * the session still starts in `permissionMode`). A caller whose posture is
   * fixed for the life of the process passes `false`. Defaults to true.
   */
  bypassPermissionsSwitchable?: boolean;
  /** Durable Claude conversation display name (passed to `--name`). */
  name?: string;
  /** Display label. */
  label?: string;
  /** Extra environment for the process, over the server's own (a job's `RUNHQ_*` variables). */
  env?: Record<string, string>;
  /** Model override (passed to `--model`). */
  model?: string;
  /** Effort level (passed to `--effort`); changeable only by re-attaching. */
  effort?: ClaudeEffortLevel;
  /**
   * The conversation so far, normalized from the CLI's transcript, seeded into
   * the replay buffer before the process starts.
   *
   * A resumed process does not replay history — `--resume` emits only the new
   * turn — so without this a conversation picked up from a terminal would open
   * as an empty chat. Seeding it here rather than fetching it client-side keeps
   * **one** source of truth: every client renders exactly the replay buffer, so
   * history and live turns can never double up or interleave wrongly.
   */
  seedEvents?: ClaudeStreamEvent[];
  /** True when `seedEvents` is only the tail of a longer conversation. */
  seedTrimmed?: boolean;
  /**
   * On a resume: what the conversation's transcript ends asking that the CLI
   * refused for want of a sign-in (see `refusedForSignIn` in
   * transcriptRecords). Sent again once the process starts — still signed
   * out, the CLI refuses it again and the transcript says so again.
   */
  refusedForSignIn?: Array<string | ClaudeUserContentBlock[]>;
  /**
   * On a resume: what the transcript ends asking that the CLI refused for a
   * usage limit (see `refusedForUsageLimit`). Held, not sent — the next time
   * the account has room, `retryUsageLimited` sends it.
   */
  heldForUsageLimit?: Array<string | ClaudeUserContentBlock[]>;
  /**
   * Stdio MCP servers the CLI may call, by name — registered inline
   * (`--mcp-config`) and made the ONLY ones (`--strict-mcp-config`): a
   * session spawned for a chat room must not pick up whatever the
   * workspace's own `.mcp.json` or the user's settings would add. Each
   * server's `env` is fixed for the life of the process, which is why a
   * caller that runs many turns on one session hands the MCP side a
   * per-session credential rather than a per-turn one.
   */
  mcpServers?: Record<string, ClaudeMcpServer>;
  /** Appended to the CLI's own system prompt (`--append-system-prompt`) — fixed for the life of the process. */
  appendSystemPrompt?: string;
  /**
   * Tools pre-approved for the session (`--allowedTools`): in --print mode a
   * permission ask goes to us, and anything but a question is refused on the
   * spot (see onControlRequest) — so a tool that is available but not listed
   * here is one the model can only be told "no" about.
   */
  allowedTools?: string[];
  /**
   * The built-in tools the model may call at all (`--tools`). An empty list
   * means NONE (`--tools ""`, the CLI's documented way to switch every
   * built-in off); `undefined` leaves the CLI's default set. MCP tools are
   * governed by `mcpServers`, not by this.
   */
  tools?: string[];
  /** Tools refused outright (`--disallowedTools`), whatever else lists them. */
  disallowedTools?: string[];
  /**
   * The sandbox the process runs in, when its job/project runs confined — the
   * one its terminal runs in (see coderSandbox.ts). Absent: the process runs
   * as the account itself.
   */
  confinement?: Pick<CoderConfinement, 'wrap' | 'adopt' | 'confinesAgent'>;
  /**
   * Ask the CLI for its predicted next prompt after each turn (`initialize`'s
   * `promptSuggestions`): a `prompt_suggestion` event that arrives after the
   * turn's `result`, which the chat composer offers as its placeholder for
   * Tab to take, the way the terminal TUI does. Only for a conversation a
   * person is typing into — a headless caller has nobody to suggest to, and
   * each suggestion is a model call. Defaults to false.
   */
  promptSuggestions?: boolean;
  /**
   * A person watches this conversation and can answer the CLI's permission
   * asks: anything the permission mode does not allow by itself is HELD as
   * an approval the chat shows (`runhq:ask` with an `approval`), instead of
   * refused on the spot. Off for a headless caller — nobody would answer, and
   * the turn would wait forever. See claudeSessions/toolApproval.ts.
   */
  approvals?: boolean;
  /**
   * Keep a backup of each file before the CLI's own edits touch it, so the
   * chat can put the code back to how it was at an earlier message
   * (`rewind_files`). The Agent SDK's `enableFileCheckpointing`, which it
   * turns into this environment variable (verified on 0.3.337); the
   * terminal TUI does the same by default.
   */
  fileCheckpointing?: boolean;
}

/** A stdio MCP server entry as `--mcp-config` takes it. */
export interface ClaudeMcpServer {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface CreateClaudeMirrorOptions {
  cwd: string;
  claudeSessionId: string;
  /** The terminal whose `claude` owns the conversation. */
  terminalId: string;
  /** The transcript to follow — may not exist yet. */
  transcriptFile: string;
  /** History as of `seedOffset`, in stream shape. */
  seedEvents: ClaudeStreamEvent[];
  seedTrimmed: boolean;
  /** Whether a turn was in flight at the end of the seeded history. */
  inFlight: boolean;
  /** Byte offset the seed covered; tailing starts there. */
  seedOffset: number;
}

/** What a mirror needs from a tailer — so tests can drive one by hand. */
export interface TranscriptFollower {
  on(event: 'records', cb: (records: TranscriptRecord[]) => void): unknown;
  on(event: 'error', cb: (err: Error) => void): unknown;
  start(): void;
  stop(): void;
}

export type TranscriptFollowerFactory = (file: string, startOffset: number) => TranscriptFollower;

/** Public view of a live session. */
/**
 * How a process ended — the record a dead chat could not otherwise give.
 * `reason` is set when the server closed it (and says why); null means it
 * ended on its own, and `code`/`signal`/`stderr` are all there is to go on.
 */
export interface ClaudeSessionEnd {
  /** Whose process it was — carried here because a closed session is already forgotten when its exit fires. */
  agentId: string;
  claudeSessionId: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  reason: string | null;
  stderr: string;
  /**
   * The server ended it to start the same conversation again from an earlier
   * point (a rewind): its pane is about to attach the relaunch, so nothing is
   * torn down and nobody is told the coder stopped.
   */
  relaunch?: boolean;
}

/**
 * What a rewind did, or — on a dry run — would do. `files` is the code half
 * (`rewind_files`'s own answer): which files go back, and by how much.
 */
export interface ClaudeRewindOutcome {
  code?: { filesChanged: string[]; insertions: number; deletions: number; skippedLinks?: number };
  /** The conversation was cut back: relaunch it (the next process resumes at the point). */
  conversation?: boolean;
}

/** Raised when a rewind or fork cannot be done as asked, in words for the person. */
export class ClaudeBranchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClaudeBranchError';
  }
}

/** See {@link ClaudeCodeSessionManager.activity}. */
export interface ClaudeSessionActivity {
  lastOutputAt: number;
  inFlight: boolean;
  backgroundAgents: number;
  lastToolCallAt: number;
  openQuestions: string[];
  recentTurns: ConversationTurn[];
}

/**
 * The background task types that are agents doing the coder's work — it is
 * waiting on them, and each ends when its work does (task types verified on
 * claude 2.1.280): a subagent, a workflow of subagents, a remote agent.
 *
 * Everything else the CLI lists runs for as long as it likes and is not the
 * coder working: a backgrounded command (`local_bash` — a dev server, a
 * Monitor), a watcher (`monitor_mcp`, `monitor_ws`), a long-running MCP call
 * (`mcp_task`), the CLI's own housekeeping (`dream`, `auto_mode_scan`), and a
 * teammate, which stays listed while it sits idle waiting for messages
 * (`in_process_teammate`; the stream does not say which).
 */
const AGENT_TASK_TYPES: ReadonlySet<string> = new Set(['local_agent', 'local_workflow', 'remote_agent']);

/**
 * The agents at work in a `background_tasks_changed` event
 * (`{ tasks: [{ task_id, task_type, description, ambient? }] }`, the CLI's
 * full live set — REPLACE semantics). `ambient` is the CLI's own "not
 * activity; exclude from activity indicators" flag, honoured whatever the type.
 */
function backgroundAgentIds(event: ClaudeStreamEvent): Set<string> {
  const tasks = Array.isArray(event.tasks) ? (event.tasks as unknown[]) : [];
  const ids = new Set<string>();
  for (const task of tasks) {
    if (!task || typeof task !== 'object') continue;
    const { task_id: id, task_type: type, ambient } = task as { task_id?: unknown; task_type?: unknown; ambient?: unknown };
    if (typeof id !== 'string' || !id || typeof type !== 'string') continue;
    if (AGENT_TASK_TYPES.has(type) && ambient !== true) ids.add(id);
  }
  return ids;
}

/** How much of the conversation `activity()` reports — the stall assessment reads its tail. */
const RECENT_TURNS = 10;

export interface ClaudeSessionInfo {
  /** RunHQ instance id (the workspace tab's handle). */
  id: string;
  agentId: string;
  cwd: string;
  label: string;
  /** The `claude` conversation this process is attached to — the portable id. */
  claudeSessionId: string;
  /** True when this process attached to an existing conversation. */
  resumed: boolean;
  /**
   * The conversation holds something: it was resumed, or a message has been
   * written to it. False only for a process started on a new id that nobody
   * has spoken into yet — a job's chat a pane opened before the job's launch
   * got to send the ticket.
   */
  hasConversation: boolean;
  /** A live process that owns the conversation, or a read-only mirror of one a terminal owns. */
  kind: ClaudeSessionKind;
  /** The terminal pane this session belongs to, if it was opened from one. */
  terminalId: string | null;
  createdAt: number;
  lastActivityAt: number;
  exited: boolean;
  /**
   * The `--effort` this process was launched with, or null for none — as
   * distinct from `settings.effort`, the level the CLI reports it is running
   * at (its own default when no flag was passed). A hand-off carries THIS:
   * pinning the CLI's default as a flag would make it stick to the
   * conversation past a later change of the user's settings.
   */
  launchEffort: ClaudeEffortLevel | null;
  /**
   * The `runhqSeq` live output starts at: every event numbered below it is the
   * conversation's seeded history (a resume's replay), every event at or above
   * it was produced after the session opened. Null until the seed is through —
   * an observer must treat events emitted while it is null as history.
   */
  liveFromSeq: number | null;
}

/**
 * A process session's turns refused for a usage limit, and what waits for the
 * account to have room again. See the header ("A message the CLI refused
 * because the account hit a usage limit…").
 */
interface UsageLimitHold {
  /** What each `write` sent, by the uuid the CLI echoes it under (bounded). */
  sent: Map<string, string | ClaudeUserContentBlock[]>;
  /** The prompt the running turn took up. */
  turnPrompt: string | ClaudeUserContentBlock[] | null;
  /** The running turn reached the model (it said something): a refusal now stops it partway, after its prompt was answered. */
  turnProgressed: boolean;
  /** The running turn was refused for a limit (the CLI's tagged message); read and cleared by its `result`. */
  turnRefused: ClaudeUsageLimitHit | null;
  /** Prompts refused for a limit, oldest first, waiting to be sent again. */
  held: Array<string | ClaudeUserContentBlock[]>;
  /** The limit that refused them, when known (a resume reads none). */
  hit: ClaudeUsageLimitHit | null;
  /** When `retryUsageLimited` last sent them (0: never), so a retry refused again is not repeated in a loop. */
  lastAutoRetryAt: number;
}

/** Messages remembered for pairing with their turn; older ones are long taken up or withdrawn. */
const SENT_REMEMBERED = 32;
/** A held prompt is sent again by `retryUsageLimited` at most this often. */
export const USAGE_AUTO_RETRY_MIN_MS = 2 * 60_000;

function newUsageLimitHold(): UsageLimitHold {
  return { sent: new Map(), turnPrompt: null, turnProgressed: false, turnRefused: null, held: [], hit: null, lastAutoRetryAt: 0 };
}

function rememberSent(hold: UsageLimitHold, uuid: string, content: string | ClaudeUserContentBlock[]): void {
  hold.sent.set(uuid, content);
  while (hold.sent.size > SENT_REMEMBERED) hold.sent.delete(hold.sent.keys().next().value as string);
}

/**
 * The echo of a message we sent under its uuid, when the CLI took it up as
 * the LAST of a batch: its content is the earlier batched messages followed
 * by exactly what was sent. Returns that whole-batch content; null when the
 * echo is just the message itself.
 */
function batchedEchoContent(event: ClaudeStreamEvent, sent: string | ClaudeUserContentBlock[]): ClaudeUserContentBlock[] | null {
  const echoed = (event.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(echoed)) return null;
  const own = typeof sent === 'string' ? [{ type: 'text', text: sent }] : sent;
  if (echoed.length <= own.length) return null;
  const tail = echoed.slice(echoed.length - own.length);
  return JSON.stringify(tail) === JSON.stringify(own) ? (echoed as ClaudeUserContentBlock[]) : null;
}

/** Session ended for a usage limit: what a listener of `usage-limited` is told. */
export interface ClaudeUsageLimitedNotice {
  agentId: string;
  /** The model the session runs on, as the CLI or a model change named it; null when not known. */
  model: string | null;
  /** The limit, when the CLI named it; null for a hold read back from the transcript. */
  hit: ClaudeUsageLimitHit | null;
}

interface ClaudeSession {
  id: string;
  agentId: string;
  cwd: string;
  kind: ClaudeSessionKind;
  terminalId: string | null;
  /** The process, for a `process` session; null for a mirror. */
  child: ClaudeChild | null;
  /** The transcript follower, for a mirror; null for a process. */
  follower: TranscriptFollower | null;
  /** The transcript a mirror follows; a process's is located when needed (see `transcripts`). */
  transcriptFile: string | null;
  createdAt: number;
  lastActivityAt: number;
  /** When the CLI last wrote to its stream (0: never) — output, as distinct from our writes to it. */
  lastOutputAt: number;
  /** When the CLI last started a tool call (0: never) — see {@link startsToolCall}. */
  lastToolCallAt: number;
  /** A turn is running: set when a user turn is sent, cleared by the CLI's `result` or the exit. */
  turnInFlight: boolean;
  /**
   * The running turn's failure message was tagged `authentication_failed`
   * (see `isAuthFailureMessage`) — the only sign of a login that expired and
   * could not be refreshed, which the turn's `result` cannot show. Read and
   * cleared by that `result`.
   */
  turnAuthFailed: boolean;
  /** Turns refused for a usage limit, and the prompts held until the account has room. */
  usage: UsageLimitHold;
  /**
   * Agents the CLI is running in the background, by task id — the
   * {@link AGENT_TASK_TYPES} entries of its latest `background_tasks_changed`
   * (the authoritative set). The turn that launched one reports its `result`
   * at once, and the stream stays silent while the agent works, so this is
   * the only account of that work. Emptied by the exit.
   */
  backgroundAgents: Set<string>;
  /** Follows a running `/goal` in the transcript (claudeSessions/goalTracker.ts); null for a mirror, whose follower already reads it. */
  goal: ClaudeGoalTracker | null;
  /** Why the server is closing the process, set by close() before the kill; null for a process that ends on its own. */
  closingReason: string | null;
  label: string;
  /** Bounded ring of recent events for replay on (re)connect. */
  eventLog: ClaudeStreamEvent[];
  /** Conversation bytes in the ring — pictures are counted separately below. */
  eventLogBytes: number;
  /** Base64 chars of the pictures the ring is still holding. */
  eventLogImageChars: number;
  /** The conversation id this process owns. Known from spawn, never null. */
  claudeSessionId: string;
  resumed: boolean;
  /** Key held in the attach registry, released on exit/close. */
  lockKey: string;
  sawInit: boolean;
  authRequired: boolean;
  /**
   * The prompts turns were refused on for want of a sign-in, while this
   * process lives — sent again by `retrySignInRefused` once the workspace's
   * Claude account pool has moved the sign-in to a working account.
   */
  signInRefused: Array<string | ClaudeUserContentBlock[]>;
  /** When `retrySignInRefused` last sent them (0: never). */
  lastSignInRetryAt: number;
  exited: boolean;
  /** Monotonic counter for stream-json `control_request` ids. */
  controlSeq: number;
  /**
   * Monotonic sequence stamped on every event, so a client can tell whether it
   * has already seen one. A client subscribes BEFORE asking for the replay (or
   * it would lose whatever streamed during the round trip), which means an
   * event emitted in that window arrives twice — once live, once in the replay.
   */
  nextSeq: number;
  /** See ClaudeSessionInfo.liveFromSeq. */
  liveFromSeq: number | null;
  /** Partial-line carry between stdout chunks. */
  stdoutCarry: string;
  /** Captured stderr (bounded) for diagnosing early exits. */
  stderrTail: string;
  /** In-flight control requests, keyed by request_id, awaiting the CLI's control_response. */
  pendingControls: Map<string, { resolve: (response: Record<string, unknown>) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>;
  /**
   * Questions the CLI is blocked on, keyed by `tool_use_id` — the handle the
   * chat renders against. The CLI waits forever for these (see questionAsk.ts),
   * so an entry here is a turn that cannot finish until someone answers or
   * interrupts.
   */
  pendingAsks: Map<string, ClaudeToolAsk>;
  settings: ClaudeSessionSettings;
  /** See {@link ClaudeSessionInfo.launchEffort}. */
  launchEffort: ClaudeEffortLevel | null;
  /**
   * The model chosen for this conversation — the `--model` it was launched
   * with, or the one switched to live since — or null for none (it runs on
   * what the CLI picked). As distinct from `settings.model`, which the CLI's
   * `init` overwrites with what it resolved: a fork carries THIS, for the
   * same reason a hand-off carries `launchEffort`.
   */
  chosenModel: string | null;
  /** Which CLI install this process was spawned from — see {@link ClaudeCodeSessionManager.modelsChanged}. */
  cliGeneration: number;
  /** The mode last written to the ledger for this process, so an unchanged one is not rewritten. */
  ledgeredMode?: string;
  /** A message has been written to this process (see {@link ClaudeSessionInfo.hasConversation}). */
  wroteMessage?: boolean;
  /** The slash commands the CLI lists (its `initialize` answer, then `commands_changed`); absent until it answers. */
  commands?: ClaudeSlashCommand[];
  /** Permission asks are held for a person (see CreateClaudeSessionOptions.approvals). */
  approvals: boolean;
  /** Launched with file checkpointing: `rewind_files` can put code back. */
  fileCheckpointing: boolean;
  /**
   * The rewind or fork this process took up and has not yet written a
   * message on — forgotten from the ledger when it does (see
   * conversationBranches.ts).
   */
  branch: ConversationBranch | null;
  /** For a side question: the session it was asked beside. Closed with it. */
  sideOf: string | null;
  /** What a side question beside this conversation is spawned with: the same place, the same sandbox. */
  spawnContext: { env?: Record<string, string>; confinement?: Pick<CoderConfinement, 'wrap' | 'adopt' | 'confinesAgent'>; appendSystemPrompt?: string };
  /** Called when the running turn ends (its `result`, or the exit) — what a rewind waits on after interrupting. */
  turnEndWaiters: Array<() => void>;
  /** Ended by the server to relaunch the conversation from an earlier point. */
  relaunching?: boolean;
}

const DEFAULT_CONTROL_TIMEOUT_MS = 15_000;

/** Raised when the CLI answers a control request with an error. */
export class ClaudeControlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClaudeControlError';
  }
}

/**
 * Why `claude` could not be started, in words a person can act on. A spawn in a
 * directory that does not exist fails with the same `ENOENT` as a missing
 * binary — "spawn claude ENOENT" — which names the wrong culprit.
 */
function describeSpawnFailure(err: NodeJS.ErrnoException, cwd: string): string {
  if (err.code === 'ENOENT' && !existsSync(cwd)) {
    return `Claude Code could not start: its working folder ${cwd} no longer exists.`;
  }
  return `Claude Code could not start: ${err.message}`;
}

/** How much history a rewound or forked conversation opens with — as a resumed one does (instances.ts). */
const BRANCH_HISTORY_BUDGET_BYTES = 600_000;
/** How long a rewind waits for the turn it interrupted to end. */
const REWIND_INTERRUPT_WAIT_MS = 15_000;

/** Which part of the past a rewind puts back. */
export type ClaudeRewindRestore = 'code' | 'conversation' | 'both';

export function isClaudeRewindRestore(value: unknown): value is ClaudeRewindRestore {
  return value === 'code' || value === 'conversation' || value === 'both';
}

/** What a process can do about its conversation's past, for the chat to offer. */
export interface ClaudeSessionCapabilities {
  /** Rewind the conversation and fork it (a branch ledger is configured). */
  branches: boolean;
  /** Put the code back (`rewind_files`): launched with file checkpointing. */
  rewindCode: boolean;
  /** Ask a side question beside it. */
  sideQuestions: boolean;
}

/** `rewind_files`' account of the files, in the outcome's shape. */
function filesSummary(response: Record<string, unknown>): NonNullable<ClaudeRewindOutcome['code']> {
  return {
    filesChanged: Array.isArray(response.filesChanged) ? response.filesChanged.filter((f): f is string => typeof f === 'string') : [],
    insertions: typeof response.insertions === 'number' ? response.insertions : 0,
    deletions: typeof response.deletions === 'number' ? response.deletions : 0,
  };
}

/** A fork's name: what its conversation was first about, so the list tells it from the original. */
function forkName(records: TranscriptRecord[], at: string | null): string {
  const chain = activeChain(records, at);
  const first = records.find((r) => isHumanPrompt(r) && (!chain || chain.has(String(r.uuid))));
  return first ? `Fork: ${promptToTitle(userText(first), 60)}` : 'Fork';
}

/**
 * Manages multiple Claude Code (stream-json) subprocess sessions.
 *
 * Events:
 * - 'event': (instanceId: string, event: ClaudeStreamEvent) — a parsed stream
 *   event, or a synthetic `runhq:*` lifecycle event.
 * - 'exit':  (instanceId: string, end: ClaudeSessionEnd) — the subprocess exited.
 * - 'usage-limited':   (instanceId, ClaudeUsageLimitedNotice) — a turn was refused for a usage limit; its prompt is held.
 * - 'usage-reported':  (instanceId, ClaudeUsageWindow[]) — the account's usage, as the CLI's last reply reported it.
 * - 'sign-in-refused': (instanceId) — a turn was refused for want of a working sign-in.
 */
/**
 * How a held ask is announced (`runhq:ask`). A question is only its handle —
 * the questions are already on the stream, in the `tool_use` block it belongs
 * to; an approval carries its whole card (see approvalAnnouncement). A
 * subagent's ask names the subagent (`agentId`, its task id), so a viewer
 * can say which piece of background work is waiting on the person.
 */
function askAnnouncement(ask: ClaudeToolAsk): ClaudeStreamEvent {
  const agentId = ask.details.agentId ? { agentId: ask.details.agentId } : {};
  return isApprovalAsk(ask)
    ? { type: 'runhq:ask', toolUseId: ask.toolUseId, toolName: ask.toolName, ...agentId, approval: approvalAnnouncement(ask) }
    : { type: 'runhq:ask', toolUseId: ask.toolUseId, toolName: ask.toolName, ...agentId };
}

/**
 * Whether an ask outlives the main thread's turn: it was raised by a subagent
 * the CLI still lists as running in the background. Such a subagent keeps
 * waiting for the answer after the turn that launched it has reported its
 * `result` (verified on 2.1.347: a background Agent's Bash ask sat unanswered
 * for over an hour while the main thread finished turn after turn), so the
 * ask is settled by its answer, the CLI withdrawing it, the subagent leaving
 * the task list, or the process exiting — never by the main thread's turn.
 */
function heldByBackgroundAgent(ask: ClaudeToolAsk, backgroundAgents: ReadonlySet<string>): boolean {
  return !!ask.details.agentId && backgroundAgents.has(ask.details.agentId);
}

export class ClaudeCodeSessionManager extends EventEmitter {
  private sessions = new Map<string, ClaudeSession>();
  /** `cwd + SEP + claudeSessionId` → instanceId, enforcing one writer per conversation. */
  private attached = new Map<string, string>();
  private nextId = 1;
  private readonly claudeBin: string;
  private readonly defaultCwd: string;
  private readonly extraEnv: Record<string, string>;
  private readonly spawnFn: ClaudeSpawnFn;
  private readonly maxEventLogBytes: number;
  private readonly maxEventLogImageChars: number;
  private readonly newSessionId: () => string;
  private readonly newMessageId: () => string;
  private readonly followerFactory: TranscriptFollowerFactory;
  private readonly controlTimeoutMs: number;
  private readonly modeLedger: ConversationModeLedger | undefined;
  private readonly settingsLedger: ConversationSettingsLedger | undefined;
  private readonly transcripts: ClaudeTranscriptLocator | undefined;
  private readonly branchLedger: ConversationBranchLedger | undefined;
  private readonly coderSafety: CoderLaunchSafety;
  private readonly coderGateSettings: ClaudeCodeSessionManagerConfig['coderGateSettings'];
  /** Bumped each time a newer CLI is installed; `cliModels` is that CLI's list. */
  private cliGeneration = 0;
  private cliModels: ClaudeModelOption[] = [];
  /**
   * The commands the CLI lists that only its TUI can run, from the newest
   * `system/init` (`terminal_slash_commands`). Learned from any session, since
   * it is the CLI's, not the conversation's; `initialize` does not mark them.
   */
  private terminalOnlyCommands: ReadonlySet<string> = new Set();

  constructor(config: ClaudeCodeSessionManagerConfig = {}) {
    super();
    this.claudeBin = config.claudeBin ?? 'claude';
    this.defaultCwd = config.defaultCwd ?? process.cwd();
    this.extraEnv = config.extraEnv ?? {};
    this.spawnFn = config.spawnFn ?? defaultSpawn;
    this.maxEventLogBytes = config.maxEventLogBytes ?? DEFAULT_MAX_EVENT_LOG_BYTES;
    this.maxEventLogImageChars = config.maxEventLogImageChars ?? DEFAULT_MAX_EVENT_LOG_IMAGE_CHARS;
    this.newSessionId = config.newSessionId ?? randomUUID;
    this.newMessageId = config.newMessageId ?? randomUUID;
    this.followerFactory = config.followerFactory ?? ((file, startOffset) => new TranscriptTailer(file, { startOffset }));
    this.controlTimeoutMs = config.controlTimeoutMs ?? DEFAULT_CONTROL_TIMEOUT_MS;
    this.modeLedger = config.modeLedger;
    this.settingsLedger = config.settingsLedger;
    this.transcripts = config.transcripts;
    this.branchLedger = config.branchLedger;
    this.coderSafety = config.coderSafety ?? PASSTHROUGH_CODER_LAUNCH_SAFETY;
    this.coderGateSettings = config.coderGateSettings;
  }

  /** The mode RunHQ's process last ran this conversation in, if it ran it. */
  recordedPermissionMode(claudeSessionId: string): RecordedPermissionMode | null {
    return this.modeLedger?.get(claudeSessionId) ?? null;
  }

  /** The model chosen for the conversation (a launch flag or a live switch, conversationSettings.ts); null for none yet. */
  chosenModel(claudeSessionId: string): string | null {
    return this.settingsLedger?.get(claudeSessionId).model ?? null;
  }

  /** The conversation is leaving for a terminal `claude`, whose transcript records say its mode from here on. */
  forgetPermissionMode(claudeSessionId: string): void {
    this.modeLedger?.forget(claudeSessionId);
  }

  /** Build the argv for a claude stream-json session (exported shape for tests). */
  buildArgs(options: CreateClaudeSessionOptions & {
    sessionId: string;
    resumed: boolean;
    /** Continue from a rewind or fork point instead of the transcript's end (see conversationBranches.ts). */
    branch?: ConversationBranch | null;
    /** A side question: a throwaway fork of this history that writes nothing (`--no-session-persistence`). */
    sideFork?: boolean;
  }): string[] {
    const args = [
      '--print',
      '--verbose',
      '--output-format',
      'stream-json',
      '--input-format',
      'stream-json',
      '--include-partial-messages',
      '--replay-user-messages',
      // Not a permission feature: this is the switch that makes the CLI offer
      // `AskUserQuestion` at all in --print mode, and routes the ask to us as
      // a `can_use_tool` control request. See claudeSessions/questionAsk.ts.
      '--permission-prompt-tool',
      STDIO_PERMISSION_PROMPT_TOOL,
    ];
    // Resuming adopts the existing conversation; a new one is pinned to an id we
    // minted so the handoff command is available before the first turn.
    if (options.branch) args.push(...branchArgs(options.sessionId, options.branch));
    else if (options.resumed) args.push('--resume', options.sessionId);
    else args.push('--session-id', options.sessionId);
    // Nothing of a side question is kept: the person reads the answer and
    // closes it, and the conversation it was asked beside never hears of it.
    if (options.sideFork) args.push('--no-session-persistence');
    const name = options.branch?.name ?? options.name;
    if (name) args.push('--name', name);
    // Bypass only inside a sandbox, when the edition says so (coderLaunchSafety.ts).
    // Wrapped is not enough: only a sandbox that confines the CLI away from the
    // server's own data may unlock bypass (a container boundary does not).
    const confined = options.confinement?.confinesAgent === true;
    const permissionMode = this.coderSafety.claudePermissionMode(options.permissionMode, confined);
    if (permissionMode) args.push('--permission-mode', permissionMode);
    if (this.coderSafety.claudeBypassSwitchable(options.bypassPermissionsSwitchable !== false, confined)) {
      args.push('--allow-dangerously-skip-permissions');
    }
    // Approval gates on the coder's own tool calls (git push to a protected
    // branch, deploy commands) — a PreToolUse hook that makes the CLI ask —
    // and, unconfined, the CLI's own refusal of bypass mode.
    const gate = this.coderSafety.gatesCoderTools && this.coderGateSettings
      ? this.coderGateSettings({ cwd: options.cwd ?? this.defaultCwd, env: options.env })
      : null;
    const settings = this.coderSafety.claudeSettings(confined, gate);
    if (settings) args.push('--settings', settings);
    if (options.model) args.push('--model', options.model);
    if (options.effort) args.push('--effort', options.effort);
    // Single-value flags: safe anywhere before the variadic tail.
    if (options.appendSystemPrompt) args.push('--append-system-prompt', options.appendSystemPrompt);
    if (options.mcpServers) {
      // Inline JSON rather than a config FILE: nothing to write, nothing to
      // clean up, and the spawn stays a pure function of its options.
      args.push('--mcp-config', JSON.stringify({ mcpServers: options.mcpServers }), '--strict-mcp-config');
    }
    // `--disallowedTools`, `--allowedTools` and `--tools` are VARIADIC: each consumes every
    // following non-flag value. They are the LAST two flags, in this order,
    // so `--tools` is what terminates `--allowedTools` and nothing follows
    // `--tools` at all — placed anywhere else, either would swallow the next
    // positional-looking value (a model name, a session id) as a tool name
    // and the CLI would refuse to start. See headlessCoder's buildClaudeArgs.
    if (options.disallowedTools?.length) args.push('--disallowedTools', ...options.disallowedTools);
    if (options.allowedTools?.length) args.push('--allowedTools', ...options.allowedTools);
    if (options.tools) args.push('--tools', ...(options.tools.length ? options.tools : ['']));
    return args;
  }

  /**
   * Serialize a user turn for the claude stream-json stdin. Pure + exported so
   * the wire shape is unit-testable. Content is either plain text or the
   * blocks the chat composes (text plus base64 images). The `uuid` is ours:
   * the CLI keeps it on the message and echoes it back (`isReplay`) when the
   * turn takes the message up — verified on 2.1.267 — which is what pairs
   * that echo with the `runhq:queued` announcement made at send time.
   */
  static buildUserTurn(content: string | ClaudeUserContentBlock[], uuid: string): string {
    return JSON.stringify({ type: 'user', uuid, message: ClaudeCodeSessionManager.userMessage(content) }) + '\n';
  }

  private static userMessage(content: string | ClaudeUserContentBlock[]): { role: 'user'; content: ClaudeUserContentBlock[] } {
    const blocks = typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content;
    return { role: 'user', content: blocks };
  }

  /**
   * Serialize an interrupt for the claude stream-json stdin.
   *
   * The CLI advertises `interrupt_receipt_v1` and answers this with a
   * `control_response`, cancelling the in-flight turn and **keeping the process
   * alive** for the next one (verified against 2.1.252). Signalling the process
   * instead would end the session.
   */
  static buildInterrupt(requestId: string): string {
    return (
      JSON.stringify({
        type: 'control_request',
        request_id: requestId,
        request: { subtype: 'interrupt' },
      }) + '\n'
    );
  }

  /**
   * The ownership key of a conversation: (directory, session id). The
   * directory is the RESOLVED path — the one the CLI files the transcript
   * under — so the same conversation reached by two names (a job row's
   * `/root/worktrees/x`, the chat surface's `/app/data/home/worktrees/x`) has
   * one key, one writer, and is found by either name.
   */
  private static lockKey(cwd: string, claudeSessionId: string): string {
    return `${canonicalizeCwd(cwd)}${LOCK_KEY_SEP}${claudeSessionId}`;
  }

  /**
   * The identity of a conversation as this manager keys it — for callers that
   * need to dedupe their own work per conversation (in-flight launches) without
   * re-deriving what "the same directory" means.
   */
  static conversationKey(cwd: string, claudeSessionId: string): string {
    return ClaudeCodeSessionManager.lockKey(cwd, claudeSessionId);
  }

  /** The instance currently attached to a conversation, if any. */
  liveInstanceFor(cwd: string, claudeSessionId: string): string | undefined {
    return this.attached.get(ClaudeCodeSessionManager.lockKey(cwd, claudeSessionId));
  }

  /**
   * Process records of `claudeSessionId` in `cwd` whose process has exited but
   * which have not been closed — the replay a client may still be reading. A
   * relaunch of the conversation retires them first so one conversation is
   * listed once. Matched by identity, so the caller's name for the directory
   * need not be the one the record was created under.
   */
  exitedRecordsFor(cwd: string, claudeSessionId: string): string[] {
    const key = ClaudeCodeSessionManager.lockKey(cwd, claudeSessionId);
    return [...this.sessions.values()]
      .filter((s) => s.kind === 'process' && s.exited && s.lockKey === key)
      .map((s) => s.id);
  }

  /**
   * Spawn a new session and return its instance id.
   *
   * @throws {ClaudeSessionBusyError} when `resumeSessionId` names a conversation
   * this manager already has a live process for.
   */
  createSession(agentId: string, options: CreateClaudeSessionOptions): string {
    return this.spawnSession(agentId, options, null);
  }

  /**
   * `createSession`, and the side questions asked beside a conversation
   * (`side`: the session asked beside, and the history its throwaway fork
   * reads — null when the conversation has none on file yet).
   */
  private spawnSession(
    agentId: string,
    options: CreateClaudeSessionOptions,
    side: { parent: ClaudeSession; history: ConversationBranch | null } | null,
  ): string {
    // Held, spawned in, and reported as the directory the CLI sees — see lockKey.
    // A private browser job's coder runs only in its own tree.
    const cwd = canonicalizeCwd(cwdForJob(options.env?.RUNHQ_JOB_ID, options.cwd ?? this.defaultCwd) ?? this.defaultCwd);
    let resumed = typeof options.resumeSessionId === 'string' && options.resumeSessionId.length > 0;
    const claudeSessionId = resumed
      ? (options.resumeSessionId as string)
      : options.sessionId && options.sessionId.length > 0
        ? options.sessionId
        : this.newSessionId();

    // A rewind or fork not yet taken up continues from its point, whoever
    // relaunches the conversation (see conversationBranches.ts). Its history
    // is the branch's — the caller read the transcript's end, or nothing.
    const branch = side ? side.history : (this.branchLedger?.get(claudeSessionId) ?? null);
    let seedEvents = options.seedEvents;
    let seedTrimmed = options.seedTrimmed;
    let refusedForSignIn = options.refusedForSignIn;
    let heldForUsageLimit = options.heldForUsageLimit;
    if (branch && !side) {
      const seed = this.branchHistory(branch, cwd);
      seedEvents = seed.events;
      seedTrimmed = seed.trimmed;
      // What the transcript's end refused belongs to the turns cut away.
      refusedForSignIn = undefined;
      heldForUsageLimit = undefined;
      resumed = true;
    }

    const lockKey = ClaudeCodeSessionManager.lockKey(cwd, claudeSessionId);
    const holder = this.attached.get(lockKey);
    if (holder) throw new ClaudeSessionBusyError(claudeSessionId, holder);

    const id = `claude-${this.nextId++}`;

    // Inherit env but force the subscription-login path: drop any API key the
    // SERVER has so the child uses the user's cached `claude` login, not RunHQ's
    // Anthropic key. The server's own secrets (its cloud token, its database
    // path) are no business of a coder's; the login it needs is in HOME, not in
    // the environment. What the launch itself passes is kept: a job's env
    // carries its project's coder gateway (ANTHROPIC_BASE_URL + its token).
    const inherited: NodeJS.ProcessEnv = { ...stripServerSecrets(), ...this.extraEnv };
    delete inherited.ANTHROPIC_API_KEY;
    delete inherited.ANTHROPIC_AUTH_TOKEN;
    const env: NodeJS.ProcessEnv = { ...inherited, ...(options.env ?? {}) };
    delete env.ANTHROPIC_API_KEY;
    // What the process is for, over whatever headers it would send anyway (a job's own).
    Object.assign(env, callSourceEnv(options.callSource, env.ANTHROPIC_CUSTOM_HEADERS));

    // The model and effort chosen for this conversation: a relaunch that
    // names neither continues with what was last chosen, and a launch that
    // names one makes it the choice to continue with (see
    // conversationSettings.ts). Resolved here, where every relaunch passes —
    // the pane's Restart and Continue, a rewind's relaunch, a fork opened, a
    // re-open after a server restart, a take-over, a job's coder. A side
    // question is no conversation of its own: it is told its model, and its
    // throwaway id keeps nothing.
    const chosen = side ? null : (this.settingsLedger?.get(claudeSessionId) ?? null);
    const model = options.model ?? chosen?.model ?? undefined;
    const effort = options.effort ?? chosen?.effort ?? undefined;
    if (!side) this.settingsLedger?.record(claudeSessionId, { model: options.model, effort: options.effort });

    const args = this.buildArgs({ ...options, model, effort, sessionId: claudeSessionId, resumed, branch, sideFork: side !== null });
    // The option alone decides — the session records it (rewind relies on
    // it), so a value inherited from the server's own environment (a server
    // started by an SDK-launched Claude Code sets it) must not leak through.
    if (options.fileCheckpointing) env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING = 'true';
    else delete env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING;
    // Confined: the CLI runs in its job's sandbox, under the sandbox's name
    // for `cwd`; the session is still held and reported by the host's.
    // Throws (nothing registered yet) when the sandbox cannot be had.
    const spawn = options.confinement
      ? options.confinement.wrap({ command: this.claudeBin, args, cwd })
      : { command: this.claudeBin, args, cwd };
    const spawned = this.spawnFn(spawn.command, spawn.args, { cwd: spawn.cwd, env });
    // The child is then bwrap; close()'s SIGTERM has to reach `claude`.
    const child = options.confinement ? options.confinement.adopt(spawned) : spawned;

    const session: ClaudeSession = {
      id,
      agentId,
      cwd,
      kind: 'process',
      terminalId: options.terminalId ?? null,
      child,
      follower: null,
      transcriptFile: null,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      lastOutputAt: 0,
      lastToolCallAt: 0,
      turnInFlight: false,
      turnAuthFailed: false,
      usage: newUsageLimitHold(),
      signInRefused: [],
      lastSignInRetryAt: 0,
      backgroundAgents: new Set(),
      goal: null,
      closingReason: null,
      label: options.label ?? 'Claude Code',
      eventLog: [],
      eventLogBytes: 0,
      eventLogImageChars: 0,
      claudeSessionId,
      resumed,
      lockKey,
      sawInit: false,
      authRequired: false,
      exited: false,
      controlSeq: 0,
      nextSeq: 0,
      liveFromSeq: null,
      stdoutCarry: '',
      stderrTail: '',
      pendingControls: new Map(),
      pendingAsks: new Map(),
      settings: {
        model: model ?? null,
        permissionMode: options.permissionMode ?? null,
        effort: effort ?? null,
        models: [],
      },
      launchEffort: effort ?? null,
      chosenModel: model ?? null,
      cliGeneration: this.cliGeneration,
      approvals: options.approvals === true,
      fileCheckpointing: options.fileCheckpointing === true,
      branch: side ? null : branch,
      sideOf: side ? side.parent.id : null,
      spawnContext: { env: options.env, confinement: options.confinement, appendSystemPrompt: options.appendSystemPrompt },
      turnEndWaiters: [],
    };
    this.sessions.set(id, session);
    this.attached.set(lockKey, id);

    child.stdout?.on('data', (chunk) => this.onStdout(session, chunk.toString()));
    child.stderr?.on('data', (chunk) => {
      session.stderrTail = (session.stderrTail + chunk.toString()).slice(-4096);
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      // A child that never spawned (no pid) reports only `error` and `close` —
      // never `exit`. Left there, the session would stay registered as live:
      // holding the conversation's lock, so every later launch "reattaches" to
      // a process that does not exist and the chat shows nothing at all. It is
      // an exit, and is finished as one, with the cause as its error.
      if (child.pid === undefined) {
        session.stderrTail = describeSpawnFailure(err, cwd);
        this.onExit(session, null, null);
        return;
      }
      this.pushSynthetic(session, { type: 'runhq:error', message: err.message });
    });
    child.on('exit', (code, signal) => this.onExit(session, code, signal ?? null));

    session.goal = new ClaudeGoalTracker({
      locate: () => this.transcripts?.locate(session.claudeSessionId, session.cwd) ?? null,
      emit: (event) => {
        if (this.sessions.get(id) === session && !session.exited) this.pushSynthetic(session, event);
      },
    });
    session.goal.begin(options.seedEvents);

    // Announce the conversation identity up front. A client connecting later
    // replays this and can offer "continue in the terminal" immediately, without
    // waiting for the first turn's `system/init`.
    this.pushSynthetic(session, {
      type: 'runhq:session',
      claudeSessionId,
      cwd,
      resumed,
      kind: 'process',
      terminalId: session.terminalId,
      capabilities: this.capabilitiesOf(session),
      ...(session.sideOf ? { side: true } : {}),
    });

    // Then the conversation so far, closed by a marker so a client knows where
    // history stops and live output begins (and does not leave a "working…"
    // spinner up for a turn that finished on another device).
    if (seedEvents?.length) {
      for (const event of seedEvents) this.recordAndEmit(session, event);
    }
    if (seedEvents !== undefined) {
      this.pushSynthetic(session, { type: 'runhq:history', trimmed: !!seedTrimmed });
    }
    // Everything from here on is this process's own output.
    session.liveFromSeq = session.nextSeq;
    this.pushSettings(session);

    // Ask the CLI what it is running with. The answer (model list, current
    // permission mode) is what the composer's controls are built from — not
    // a list typed into the client. The effort it resolved is a second
    // question (`initialize` does not carry it). Each answer is applied the
    // moment it lands, touching only its own fields: the CLI answers in
    // order, so a change the user makes meanwhile (`set_permission_mode`
    // between the two) is answered — and written — after the first and
    // before the second, and neither answer can overwrite it.
    void this.control(id, { subtype: 'initialize', ...(options.promptSuggestions ? { promptSuggestions: true } : {}) })
      .then((response) => {
        const live = this.sessions.get(id);
        if (live !== session) return;
        session.commands = slashCommandsFrom(response.commands);
        const reported = Array.isArray(response.models) ? (response.models as ClaudeModelOption[]) : [];
        const mode = typeof response.current_permission_mode === 'string' ? response.current_permission_mode : session.settings.permissionMode;
        // Spawned just before the CLI's list changed: offer the new list, as modelsChanged does.
        const stale = session.cliGeneration < this.cliGeneration;
        session.settings = { ...session.settings, models: stale ? this.cliModels : reported, permissionMode: mode, ...(stale ? { modelsNeedRestart: true } : {}) };
        this.pushSettings(session);
        return this.queryAppliedEffort(session);
      })
      .then((effort) => {
        if (effort === undefined || this.sessions.get(id) !== session || effort === session.settings.effort) return;
        session.settings = { ...session.settings, effort };
        this.pushSettings(session);
      })
      .catch((err: Error) => {
        console.warn(`[ClaudeCode] initialize failed for ${id}: ${err.message}`);
      });

    // Reopening a conversation whose last message was refused for want of a
    // sign-in (the sign-in panel's restart, a job's Resume): deliver it now.
    // The gate opens in this process's stream, after the replayed refusal.
    const refused = resumed ? (refusedForSignIn ?? []) : [];
    if (refused.length > 0) {
      this.pushSynthetic(session, { type: 'runhq:auth_ok' });
      for (const content of refused) this.write(id, content);
    }

    // Reopening a conversation whose last message was refused for a usage
    // limit: hold it until the account has room (announced, so whoever asks
    // can see it is waiting and the pool can check now).
    const heldForLimit = resumed ? (heldForUsageLimit ?? []) : [];
    if (heldForLimit.length > 0) this.holdForUsageLimit(session, heldForLimit, null);

    return id;
  }

  /**
   * The effort the CLI is running at, from `get_settings` → `applied.effort`.
   *
   * `undefined` when it cannot say — an older CLI without the request, a
   * timeout, or an answer with no level in it. That is not an error worth a
   * client's attention: the spawn-time value (or none) stays announced, as
   * it was before the CLI could be asked at all, and the warning names it.
   */
  private async queryAppliedEffort(session: ClaudeSession): Promise<ClaudeEffortLevel | null | undefined> {
    try {
      return appliedEffortFrom(await this.control(session.id, { subtype: 'get_settings' }));
    } catch (err) {
      console.warn(`[ClaudeCode] get_settings failed for ${session.id}; effort stays as spawned: ${(err as Error).message}`);
      return undefined;
    }
  }

  /**
   * Send a control request and resolve with the CLI's `response` payload.
   * Rejects with {@link ClaudeControlError} when the CLI answers with an
   * error, and on timeout or exit.
   */
  control(instanceId: string, request: Record<string, unknown>): Promise<Record<string, unknown>> {
    const session = this.sessions.get(instanceId);
    if (!session || session.exited || !session.child?.stdin) {
      return Promise.reject(new ClaudeControlError('Session is not running'));
    }
    session.controlSeq += 1;
    const requestId = `${session.id}-ctl-${session.controlSeq}`;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        session.pendingControls.delete(requestId);
        reject(new ClaudeControlError(`Claude did not answer ${String(request.subtype)} in time`));
      }, this.controlTimeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();
      session.pendingControls.set(requestId, { resolve, reject, timer });
      try {
        session.child!.stdin!.write(JSON.stringify({ type: 'control_request', request_id: requestId, request }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        session.pendingControls.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Change the permission mode of a running session; the CLI is the authority on what it accepts. */
  async setPermissionMode(instanceId: string, mode: string): Promise<ClaudeSessionSettings> {
    const session = this.requireProcess(instanceId);
    if (mode === CLAUDE_BYPASS_MODE && !this.coderSafety.claudeMayEnterBypass(session.spawnContext?.confinement?.confinesAgent === true)) {
      throw new Error('Bypass permissions is only available when this job runs in a sandbox.');
    }
    await this.control(instanceId, { subtype: 'set_permission_mode', mode });
    session.settings = { ...session.settings, permissionMode: mode };
    this.pushSettings(session);
    return session.settings;
  }

  /**
   * Change the model of a running session. The effort is re-read with it:
   * a model without effort levels (Haiku) drops the level, and one with them
   * picks its own default back up.
   */
  async setModel(instanceId: string, model: string): Promise<ClaudeSessionSettings> {
    const session = this.requireProcess(instanceId);
    await this.control(instanceId, { subtype: 'set_model', model });
    // The person's choice from here on — including for a relaunch before the
    // new model has answered once, which a flagless resume would not keep.
    session.chosenModel = model;
    if (session.sideOf === null) this.settingsLedger?.record(session.claudeSessionId, { model });
    const effort = await this.queryAppliedEffort(session);
    session.settings = { ...session.settings, model, ...(effort !== undefined ? { effort } : {}) };
    this.pushSettings(session);
    return session.settings;
  }

  /**
   * The models the CLI offers changed: a newer CLI was installed
   * (ClaudeCliUpdater), or the rows an earlier sign-in cached were dropped
   * (RunhqInference). A running process keeps the list it answered
   * `initialize` with — the one the composer offers — so a conversation
   * started before would never see the change. Each such process now offers
   * the new list, marked `modelsNeedRestart`: the composer restarts the
   * conversation with the chosen model (history kept) instead of asking the
   * old process to `set_model` to something it resolves differently, or not at
   * all.
   */
  modelsChanged(models: ClaudeModelOption[]): void {
    if (models.length === 0) return;
    this.cliGeneration += 1;
    this.cliModels = models;
    for (const session of this.sessions.values()) {
      if (session.kind !== 'process' || session.exited || session.cliGeneration >= this.cliGeneration) continue;
      session.settings = { ...session.settings, models, modelsNeedRestart: true };
      this.pushSettings(session);
    }
  }

  private requireProcess(instanceId: string): ClaudeSession {
    const session = this.sessions.get(instanceId);
    if (!session || session.kind !== 'process') throw new ClaudeControlError('Session is not a live process');
    return session;
  }

  private pushSettings(session: ClaudeSession): void {
    // Every mode a process reports — at start, and on each live change —
    // passes through here. A live change is recorded nowhere else: the
    // transcript only learns it with the next prompt.
    const mode = session.settings.permissionMode;
    if (this.modeLedger && session.kind === 'process' && mode && mode !== session.ledgeredMode) {
      this.modeLedger.record(session.claudeSessionId, mode, Date.now());
      session.ledgeredMode = mode;
    }
    this.pushSynthetic(session, { type: 'runhq:settings', ...session.settings });
  }

  /**
   * Open a read-only mirror of a conversation a terminal's `claude` owns.
   *
   * Takes no lock — it is not a writer — and spawns nothing: it seeds the
   * history it was given, then follows the transcript file and emits each new
   * record as the event a live process would have produced. The composer is
   * closed on the client because `runhq:session` says `kind: 'mirror'`.
   */
  createMirror(agentId: string, options: CreateClaudeMirrorOptions): string {
    const id = `claude-${this.nextId++}`;
    const cwd = canonicalizeCwd(options.cwd); // see lockKey
    const follower = this.followerFactory(options.transcriptFile, options.seedOffset);
    const session: ClaudeSession = {
      id,
      agentId,
      cwd,
      kind: 'mirror',
      terminalId: options.terminalId,
      child: null,
      follower,
      transcriptFile: options.transcriptFile,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      lastOutputAt: 0,
      lastToolCallAt: 0,
      turnInFlight: false,
      turnAuthFailed: false,
      usage: newUsageLimitHold(),
      signInRefused: [],
      lastSignInRetryAt: 0,
      backgroundAgents: new Set(),
      goal: null,
      closingReason: null,
      label: 'Claude Code',
      eventLog: [],
      eventLogBytes: 0,
      eventLogImageChars: 0,
      claudeSessionId: options.claudeSessionId,
      resumed: true,
      lockKey: ClaudeCodeSessionManager.lockKey(cwd, options.claudeSessionId),
      sawInit: true,
      authRequired: false,
      exited: false,
      // A mirror writes nothing, so it can have nothing refused.
      controlSeq: 0,
      nextSeq: 0,
      liveFromSeq: null,
      stdoutCarry: '',
      stderrTail: '',
      pendingControls: new Map(),
      pendingAsks: new Map(),
      settings: { model: null, permissionMode: null, effort: null, models: [] },
      launchEffort: null,
      chosenModel: null,
      cliGeneration: this.cliGeneration,
      approvals: false,
      fileCheckpointing: false,
      branch: null,
      sideOf: null,
      spawnContext: {},
      turnEndWaiters: [],
    };
    this.sessions.set(id, session);

    this.pushSynthetic(session, {
      type: 'runhq:session',
      claudeSessionId: options.claudeSessionId,
      cwd,
      resumed: true,
      kind: 'mirror',
      terminalId: options.terminalId,
    });
    for (const event of options.seedEvents) this.recordAndEmit(session, event);
    // `inFlight` keeps the working indicator up when the terminal's turn is
    // still running — the history marker otherwise clears it, which is right
    // for a process that will emit its own `result` but wrong for a watcher.
    this.pushSynthetic(session, { type: 'runhq:history', trimmed: options.seedTrimmed, inFlight: options.inFlight });
    // Everything from here on is a record the terminal's `claude` wrote since.
    session.liveFromSeq = session.nextSeq;

    follower.on('records', (records) => {
      if (this.sessions.get(id) !== session) return;
      session.lastActivityAt = Date.now();
      for (const record of records) {
        const event = recordToEvent(record);
        if (event) this.recordAndEmit(session, event);
      }
    });
    follower.on('error', (err) => {
      console.warn(`[ClaudeCode] mirror ${id} transcript read failed: ${err.message}`);
    });
    follower.start();
    return id;
  }

  /** Every mirror of `claudeSessionId` in `cwd` — to retire when a process takes the conversation over. */
  mirrorsOf(cwd: string, claudeSessionId: string): string[] {
    const key = ClaudeCodeSessionManager.lockKey(cwd, claudeSessionId);
    return [...this.sessions.values()].filter((s) => s.kind === 'mirror' && s.lockKey === key).map((s) => s.id);
  }

  /**
   * Send a user message into the running session. Returns false if unavailable.
   *
   * The CLI says nothing about a message until its turn takes it up: one sent
   * mid-turn is queued silently until the next tool boundary, and even an idle
   * session echoes it (`isReplay`) only after a round trip. So the send is
   * announced on the stream here, as `runhq:queued` under the uuid the echo
   * will carry, and a renderer shows it at once and pairs the two by uuid.
   *
   * `messageId`: the uuid the sender named the message by (the chat's, see
   * claudeSessions/sendLedger) — the conversation then carries the sender's
   * own name for it, so the sender can find it there.
   */
  write(instanceId: string, content: string | ClaudeUserContentBlock[], options: { retry?: boolean; messageId?: string } = {}): boolean {
    const session = this.sessions.get(instanceId);
    if (!session || session.exited || !session.child?.stdin) return false;
    session.lastActivityAt = Date.now();
    const uuid = options.messageId ?? this.newMessageId();
    try {
      session.child.stdin.write(ClaudeCodeSessionManager.buildUserTurn(content, uuid));
    } catch {
      return false;
    }
    session.turnInFlight = true;
    session.wroteMessage = true;
    // Kept by uuid so a turn the CLI refuses for a usage limit knows its prompt.
    rememberSent(session.usage, uuid, content);
    // A new message from the person (or the job) supersedes what was held: the
    // held prompt is still in the conversation, and this turn reads it there.
    if (!options.retry) session.signInRefused = [];
    if (!options.retry && session.usage.held.length > 0) {
      session.usage.held = [];
      session.usage.hit = null;
      this.pushSynthetic(session, { type: 'runhq:usage_released' });
    }
    this.pushSynthetic(session, {
      type: 'runhq:queued',
      uuid,
      message: ClaudeCodeSessionManager.userMessage(content),
      timestamp: new Date().toISOString(),
    });
    return true;
  }

  /**
   * Take back a message `write` sent mid-turn that the CLI has not taken up
   * yet — the composer's ↑, as in the terminal. The CLI holds such a message
   * in its command queue and, asked by the uuid it was sent under, drops it
   * (`cancel_async_message` → `cancelled: true`; verified on 2.1.300). Once a
   * turn has taken it in, the answer is `false` and the message stays in the
   * conversation: the CLI decides, so the two can never disagree. A
   * withdrawal is announced (`runhq:withdrawn`) so every viewer, and the
   * replay, drops it from the queue.
   */
  async withdraw(instanceId: string, uuid: string): Promise<boolean> {
    const session = this.sessions.get(instanceId);
    if (!session || session.kind !== 'process' || session.exited) return false;
    const response = await this.control(instanceId, { subtype: 'cancel_async_message', message_uuid: uuid });
    if (response.cancelled !== true) return false;
    session.usage.sent.delete(uuid);
    if (this.sessions.get(instanceId) === session) this.pushSynthetic(session, { type: 'runhq:withdrawn', uuid });
    return true;
  }

  /**
   * The end of a background shell's or Monitor's output — the last 8 KiB it
   * wrote, escape sequences included — the tail the terminal's task detail
   * shows (`get_task_output`, verified on 2.1.337). Read-only, no model
   * turn; the chat polls it while the task runs. The CLI refuses an id that
   * is not one of this session's shell or Monitor tasks.
   */
  async taskOutput(instanceId: string, taskId: string): Promise<ClaudeTaskOutput> {
    this.requireProcess(instanceId);
    const response = await this.control(instanceId, { subtype: 'get_task_output', task_id: taskId });
    return {
      output: typeof response.output === 'string' ? response.output : '',
      totalBytes: typeof response.total_bytes === 'number' ? response.total_bytes : 0,
      truncated: response.truncated === true,
    };
  }

  /**
   * Stop one background task — a shell, a Monitor, a subagent — the way the
   * terminal's task list stops it (`stop_task`). The CLI's next
   * `background_tasks_changed` takes it off the list.
   */
  async stopTask(instanceId: string, taskId: string): Promise<void> {
    this.requireProcess(instanceId);
    await this.control(instanceId, { subtype: 'stop_task', task_id: taskId });
  }

  /**
   * Send again what a session holds for a usage limit — the chat's "Retry
   * now". False when it holds nothing (or cannot be written to).
   */
  retryHeld(instanceId: string): boolean {
    const session = this.sessions.get(instanceId);
    if (!session || session.kind !== 'process' || session.exited || session.usage.held.length === 0) return false;
    const prompts = session.usage.held;
    session.usage.held = [];
    session.usage.hit = null;
    session.usage.lastAutoRetryAt = Date.now();
    let sent = true;
    for (const content of prompts) sent = this.write(instanceId, content, { retry: true }) && sent;
    return sent;
  }

  /**
   * The workspace's Claude account has room again (the pool switched to one
   * that does, or the limit reset): send every held prompt again. A session
   * retried in the last {@link USAGE_AUTO_RETRY_MIN_MS} is left for the next
   * call — if the account still refuses, the retry is refused and held again,
   * and asking every few seconds would only spam the conversation. Given a
   * `model`, the room is that model's only: sessions on another model stay
   * held. Returns how many sessions were retried.
   */
  retryUsageLimited(now = Date.now(), model?: string | null): number {
    let retried = 0;
    for (const session of this.sessions.values()) {
      if (session.usage.held.length === 0 || session.kind !== 'process' || session.exited) continue;
      if (model !== undefined && (session.settings.model ?? null) !== model) continue;
      if (now - session.usage.lastAutoRetryAt < USAGE_AUTO_RETRY_MIN_MS) continue;
      if (this.retryHeld(session.id)) retried++;
    }
    return retried;
  }

  /**
   * The workspace's Claude sign-in moved to a working account by itself (the
   * account pool's automatic switch): every live process refused for want of
   * a sign-in has its gate opened (`runhq:auth_ok`) and its refused prompts
   * sent again. A running CLI picks up the replaced credential at its next
   * request (verified on 2.1.308: a turn refused on a blanked sign-in, the
   * file replaced, the next turn on the same process answers). Paced like
   * `retryUsageLimited`, so an account that refuses too is not asked in a
   * loop. Returns how many sessions were retried.
   */
  retrySignInRefused(now = Date.now()): number {
    let retried = 0;
    for (const session of this.sessions.values()) {
      if (!session.authRequired || session.signInRefused.length === 0 || session.kind !== 'process' || session.exited) continue;
      if (now - session.lastSignInRetryAt < USAGE_AUTO_RETRY_MIN_MS) continue;
      const prompts = session.signInRefused;
      session.signInRefused = [];
      session.authRequired = false;
      session.lastSignInRetryAt = now;
      this.pushSynthetic(session, { type: 'runhq:auth_ok' });
      let sent = true;
      for (const content of prompts) sent = this.write(session.id, content, { retry: true }) && sent;
      if (sent) retried++;
    }
    return retried;
  }

  /** How many sessions hold prompts refused for a usage limit. */
  usageLimitedCount(): number {
    let n = 0;
    for (const session of this.sessions.values()) if (session.usage.held.length > 0 && !session.exited) n++;
    return n;
  }

  /**
   * Hold `prompts` (refused for `hit`) until the account has room. Announced on
   * the stream (`runhq:usage_held` — the chat's card) and as `usage-limited`
   * (the account pool, which may switch now).
   */
  private holdForUsageLimit(session: ClaudeSession, prompts: Array<string | ClaudeUserContentBlock[]>, hit: ClaudeUsageLimitHit | null): void {
    const known = new Set(session.usage.held.map((p) => JSON.stringify(p)));
    for (const prompt of prompts) {
      if (!known.has(JSON.stringify(prompt))) session.usage.held.push(prompt);
    }
    session.usage.hit = hit ?? session.usage.hit;
    this.pushSynthetic(session, {
      type: 'runhq:usage_held',
      held: session.usage.held.length,
      ...(session.usage.hit && { limit: session.usage.hit }),
    });
    const notice: ClaudeUsageLimitedNotice = { agentId: session.agentId, model: session.settings.model ?? null, hit: session.usage.hit };
    this.emit('usage-limited', session.id, notice);
  }

  /**
   * Cancel the in-flight turn, leaving the session usable. The CLI answers with
   * a `control_response` and emits `[Request interrupted by user]` on the stream.
   */
  interrupt(instanceId: string): boolean {
    const session = this.sessions.get(instanceId);
    if (!session || session.exited || !session.child?.stdin) return false;
    session.lastActivityAt = Date.now();
    try {
      session.controlSeq += 1;
      session.child.stdin.write(
        ClaudeCodeSessionManager.buildInterrupt(`${session.id}-interrupt-${session.controlSeq}`),
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Terminate and forget a session, releasing its conversation so another
   * surface (a terminal running `claude --resume`) can attach.
   *
   * The bookkeeping is synchronous — the conversation is free the moment this
   * returns — but the returned promise resolves only once the child has
   * actually exited. That matters for a handoff: `SIGTERM` is asynchronous, so
   * responding before the process is gone would let a terminal's
   * `claude --resume` start while the old process is still holding the
   * transcript open. Callers that do not need that ordering can ignore it.
   */
  close(instanceId: string, reason: string, graceMs = DEFAULT_CLOSE_GRACE_MS): Promise<void> {
    const session = this.sessions.get(instanceId);
    if (!session) return Promise.resolve();

    // Recorded before the kill, so the exit that follows can say it was ours.
    session.closingReason = reason;
    this.releaseLock(session);
    this.sessions.delete(instanceId);
    this.closeSides(session, 'the conversation it was asked beside closed');

    // A mirror owns nothing but a file watcher.
    if (session.kind === 'mirror' || !session.child) {
      session.follower?.stop();
      return Promise.resolve();
    }
    const child = session.child;

    if (session.exited) {
      try {
        child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      child.on('exit', finish);
      // A child that ignores SIGTERM must not hold a request open forever.
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
        finish();
      }, graceMs);
      // Never keep the process (or a test run) alive just to wait on this.
      (timer as unknown as { unref?: () => void }).unref?.();

      try {
        child.kill('SIGTERM');
      } catch {
        finish();
      }
    });
  }

  getSession(instanceId: string): ClaudeSessionInfo | undefined {
    const s = this.sessions.get(instanceId);
    return s ? this.toInfo(s) : undefined;
  }

  /** The agent (a job's channel) a live Claude conversation (`claudeSessionId`) belongs to, if one runs it. */
  agentOfConversation(claudeSessionId: string): string | null {
    for (const s of this.sessions.values()) if (s.claudeSessionId === claudeSessionId) return s.agentId;
    return null;
  }

  /**
   * The agent's conversations. Not the side questions asked beside them:
   * those are a pane's own throwaway forks, never a chat to list, attach or
   * take for the job's coder (see openSide).
   */
  getSessionsForAgent(agentId: string): ClaudeSessionInfo[] {
    return [...this.sessions.values()].filter((s) => s.agentId === agentId && s.sideOf === null).map((s) => this.toInfo(s));
  }

  /**
   * The page of the replay before sequence `before` — what a viewer that read
   * the tail first ({@link getReplay} with a page) fetches next. Undefined when
   * the session is gone.
   */
  getHistory(instanceId: string, before: number, maxBytes: number): ReplayPage | undefined {
    const s = this.sessions.get(instanceId);
    return s ? replayPage(s.eventLog, { before, maxBytes }) : undefined;
  }

  /**
   * The conversation from before what the replay holds, read from the CLI's
   * transcript: the page ending at `cursor` — first just before the oldest
   * event the reader holds, then where the previous page started. What a
   * reader at the top of a trimmed replay reads next. Undefined when the
   * session is gone.
   */
  getArchive(instanceId: string, cursor: TranscriptArchiveCursor, maxBytes: number): ClaudeArchiveRead | undefined {
    const s = this.sessions.get(instanceId);
    if (!s) return undefined;
    const file = s.transcriptFile ?? this.transcripts?.locate(s.claudeSessionId, s.cwd) ?? null;
    if (!file) return { kind: 'unavailable' };
    let page: TranscriptArchivePage | null;
    try {
      page = readTranscriptArchive(file, cursor, { maxBytes });
    } catch (err) {
      // Gone between locating and reading (the CLI prunes old transcripts).
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'unavailable' };
      throw err;
    }
    return page ? { kind: 'page', page } : { kind: 'unavailable' };
  }

  /**
   * The person's messages from before `cursor` — the part of the conversation
   * a reader holding the replay has not drawn — read from the same transcript
   * as {@link getArchive}, for the chat view's jump rail (conversationOutline).
   */
  async getOutline(instanceId: string, cursor: TranscriptArchiveCursor): Promise<ConversationOutlineRead | undefined> {
    const s = this.sessions.get(instanceId);
    if (!s) return undefined;
    const file = s.transcriptFile ?? this.transcripts?.locate(s.claudeSessionId, s.cwd) ?? null;
    if (!file) return { kind: 'unavailable' };
    return conversationOutlines.read(file, 'claude', cursor);
  }

  /**
   * A subagent's own conversation — its prompt, tool calls, text — read from
   * the transcript the CLI files it in beside the session's (see
   * claudeSessions/subagentTranscript.ts): the newest page (`after` null), or
   * what it has done since offset `after`. `agentId` is the `local_agent`
   * task's id. A file read, so it serves a mirror of a terminal session as
   * well as a process, and an agent that has ended as well as a running one.
   * Undefined when the session is gone.
   */
  getAgentTranscript(instanceId: string, agentId: string, after: number | null): ClaudeAgentTranscriptRead | undefined {
    const s = this.sessions.get(instanceId);
    if (!s) return undefined;
    if (!isValidAgentId(agentId)) throw new Error('Not an agent id');
    const file = s.transcriptFile ?? this.transcripts?.locate(s.claudeSessionId, s.cwd) ?? null;
    if (!file) return { kind: 'unavailable' };
    return { kind: 'read', read: readSubagentTranscript(subagentTranscriptPath(file, agentId), after) };
  }

  /** Buffered events for replay on connect, plus the session's identity and flags. */
  getReplay(instanceId: string, page?: { maxBytes: number }):
    | {
        events: ClaudeStreamEvent[];
        /** More is held before `events` (a paged read): pass to {@link getHistory}. */
        earlier: number | null;
        authRequired: boolean;
        exited: boolean;
        claudeSessionId: string;
        cwd: string;
        resumed: boolean;
        kind: ClaudeSessionKind;
        terminalId: string | null;
        settings: ClaudeSessionSettings;
        capabilities: ClaudeSessionCapabilities;
      }
    | undefined {
    const s = this.sessions.get(instanceId);
    if (!s) return undefined;
    const replay = page ? replayPage(s.eventLog, page) : { events: [...s.eventLog], earlier: null };
    // An ask still waiting is part of the session's state, not only of its
    // history: one whose announcement the ring has dropped, or that a paged
    // read starts after, is announced again — first, since nothing has
    // settled it, and unstamped, so a viewer's sequence gate takes it.
    const announced = new Set(replay.events.flatMap((e) => (e.type === 'runhq:ask' && typeof e.toolUseId === 'string' ? [e.toolUseId] : [])));
    const missing = [...s.pendingAsks.values()].filter((ask) => !announced.has(ask.toolUseId)).map(askAnnouncement);
    return {
      events: missing.length > 0 ? [...missing, ...replay.events] : replay.events,
      earlier: replay.earlier,
      authRequired: s.authRequired,
      exited: s.exited,
      claudeSessionId: s.claudeSessionId,
      cwd: s.cwd,
      resumed: s.resumed,
      kind: s.kind,
      terminalId: s.terminalId,
      settings: s.settings,
      capabilities: this.capabilitiesOf(s),
    };
  }

  /**
   * What the session is doing, for the job monitor: a job whose coder is
   * this process has no terminal screen to watch, so this is the stream's
   * own account of it. See JobActivityMonitor's `coderChats`.
   */
  activity(instanceId: string): ClaudeSessionActivity | undefined {
    const session = this.sessions.get(instanceId);
    if (!session) return undefined;
    return {
      lastOutputAt: session.lastOutputAt,
      inFlight: session.turnInFlight,
      backgroundAgents: session.backgroundAgents.size,
      lastToolCallAt: session.lastToolCallAt,
      // What the turn is blocked on: its questions, and the calls it waits to
      // be allowed to make, each put as a question to the person.
      openQuestions: [...session.pendingAsks.values()].flatMap((ask) => (isApprovalAsk(ask) ? [approvalPrompt(ask)] : questionTexts(ask))),
      recentTurns: conversationTurns(session.eventLog, RECENT_TURNS),
    };
  }

  /**
   * The slash commands this conversation can run, for the composer's `/`
   * menu: what the CLI lists, less the TUI-only ones. Undefined for an
   * unknown session; empty until the CLI has answered `initialize`, and for a
   * mirror (its terminal's TUI has its own menu).
   */
  slashCommands(instanceId: string): ClaudeSlashCommand[] | undefined {
    const session = this.sessions.get(instanceId);
    if (!session) return undefined;
    return (session.commands ?? []).filter((c) => !this.terminalOnlyCommands.has(c.name));
  }

  /**
   * Paths for the composer's `@` menu, from the CLI's own file index (the
   * TUI's `@` completion): relative to the session's folder, best first,
   * folders ending in `/`. Rejects when the process is not running.
   */
  async fileSuggestions(instanceId: string, query: string): Promise<string[]> {
    this.requireProcess(instanceId);
    return fileSuggestionPathsFrom(await this.control(instanceId, { subtype: 'file_suggestions', query: query.slice(0, MAX_FILE_QUERY_LENGTH) }));
  }

  /** The session's current settings, for a caller that needs them without a replay. */
  getSettings(instanceId: string): ClaudeSessionSettings | undefined {
    return this.sessions.get(instanceId)?.settings;
  }

  // --- internals ---------------------------------------------------------

  private toInfo(s: ClaudeSession): ClaudeSessionInfo {
    return {
      id: s.id,
      agentId: s.agentId,
      cwd: s.cwd,
      label: s.label,
      claudeSessionId: s.claudeSessionId,
      resumed: s.resumed,
      hasConversation: s.resumed || s.wroteMessage === true,
      kind: s.kind,
      terminalId: s.terminalId,
      createdAt: s.createdAt,
      lastActivityAt: s.lastActivityAt,
      exited: s.exited,
      launchEffort: s.launchEffort,
      liveFromSeq: s.liveFromSeq,
    };
  }

  /** Release the attach lock, but only if this session still holds it. */
  private releaseLock(session: ClaudeSession): void {
    if (this.attached.get(session.lockKey) === session.id) this.attached.delete(session.lockKey);
  }

  private onStdout(session: ClaudeSession, text: string): void {
    session.lastActivityAt = Date.now();
    const combined = session.stdoutCarry + text;
    const lines = combined.split('\n');
    // Last element is an incomplete line (or '' if text ended with a newline).
    session.stdoutCarry = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let event: ClaudeStreamEvent;
      try {
        event = JSON.parse(trimmed) as ClaudeStreamEvent;
      } catch {
        // Malformed line — skip, never throw into the stream. Surface once for
        // diagnosis without flooding.
        console.warn(`[ClaudeCode] skipping unparseable line for ${session.id}: ${trimmed.slice(0, 120)}`);
        continue;
      }
      // Answers to our own control requests are consumed here, never
      // replayed: the initialize payload alone is tens of KB of command
      // descriptions no client renders.
      if (event.type === 'control_response') {
        this.settleControl(session, event);
        continue;
      }
      // The CLI's command list changed (a skill found mid-session): it replaces
      // the one `initialize` gave. The composer's `/` menu reads it on demand;
      // no viewer renders the raw list, and it is too big to replay.
      if (event.type === 'system' && event.subtype === 'commands_changed') {
        session.commands = slashCommandsFrom(event.commands);
        continue;
      }
      // The CLI's guess at what the person will say next, made after the
      // turn's `result`. It goes to viewers (the composer offers it), but it
      // is not the coder at work: stamping it as output would read to the job
      // monitor as activity seconds after every turn ended.
      if (event.type === 'prompt_suggestion') {
        this.recordAndEmit(session, event);
        continue;
      }
      // Output is the CLI saying something of its own, which an answer to our
      // request is not. Every launch sends `initialize` (and `get_settings`),
      // so stamping those answers made merely opening a job's chat read to
      // the job monitor as the coder at work — and a job leaving rest drops a
      // sweep's archive, so opening an archived job un-archived it.
      session.lastOutputAt = session.lastActivityAt;
      // The CLI asking US something. Today that is only `can_use_tool`, and
      // the raw request is plumbing no client renders — it is answered here
      // (everything but a question) or announced as a `runhq:ask` the chat can
      // draw against the tool card it already has.
      if (event.type === 'control_request') {
        this.onControlRequest(session, event);
        continue;
      }
      // The CLI withdrawing an ask it no longer needs answered (the turn was
      // interrupted, or another client answered it): stop offering it.
      if (event.type === 'control_cancel_request') {
        if (typeof event.request_id === 'string') this.withdrawAsk(session, event.request_id);
        continue;
      }
      // A loaded skill's body and the like: the CLI's own context, which no
      // surface draws as a message from the person and which would otherwise
      // spend the replay budget on kilobytes of instructions. The seeded
      // history drops the same records (`isMeta`) in recordToEvent.
      if (isCliInjectedUserEvent(event)) continue;
      if (event.type === 'system' && event.subtype === 'init') {
        session.sawInit = true;
        this.terminalOnlyCommands = terminalOnlyCommandsFrom(event) ?? this.terminalOnlyCommands;
        // The CLI is authoritative about which conversation it opened; if it
        // ever disagrees with the id we asked for, follow the CLI and move the
        // lock rather than holding a stale one.
        if (typeof event.session_id === 'string' && event.session_id !== session.claudeSessionId) {
          this.relock(session, event.session_id);
        }
        const model = typeof event.model === 'string' ? event.model : session.settings.model;
        const mode = typeof event.permissionMode === 'string' ? event.permissionMode : session.settings.permissionMode;
        if (model !== session.settings.model || mode !== session.settings.permissionMode) {
          session.settings = { ...session.settings, model, permissionMode: mode };
          this.pushSettings(session);
        }
      }
      // A turn cannot end with a question still open: either it was answered,
      // or it was interrupted (the CLI files its own rejection and ends the
      // turn — verified on 2.1.267). Either way nothing here is actionable
      // any more, so the chat is told to stop offering it.
      if (isAuthFailureMessage(event)) session.turnAuthFailed = true;
      // The first message after a rewind or fork is what makes it real: the
      // CLI files it at the branch point, and the transcript says where the
      // conversation goes on from then (see conversationBranches.ts).
      if (session.branch && event.type === 'user' && event.isReplay === true) {
        this.branchLedger?.forget(session.claudeSessionId);
        session.branch = null;
      }
      // The turn took up a message `write` sent: that is its prompt.
      if (event.type === 'user' && event.isReplay === true && typeof event.uuid === 'string') {
        const prompt = session.usage.sent.get(event.uuid);
        if (prompt !== undefined) {
          session.usage.sent.delete(event.uuid);
          const batch = batchedEchoContent(event, prompt);
          if (batch) {
            // Messages still queued when a turn ends are taken up together
            // as ONE turn (verified on 2.1.318): each but the last is echoed
            // alone, then the last is echoed carrying the whole batch. The
            // earlier ones are already in the conversation from their own
            // echoes, so this echo shows what was sent under it — and the
            // turn's prompt, should a limit refuse it, is the whole batch.
            session.usage.turnPrompt = batch;
            event = { ...event, message: { ...(event.message as object), content: ClaudeCodeSessionManager.userMessage(prompt).content } };
          } else {
            session.usage.turnPrompt = prompt;
          }
        }
      }
      if (startsToolCall(event)) session.lastToolCallAt = session.lastOutputAt;
      if (isUsageLimitMessage(event)) session.usage.turnRefused = usageLimitHit(event);
      else if (event.type === 'assistant') session.usage.turnProgressed = true;
      // The account's usage as this coder's last API response reported it —
      // real-time and free, where Anthropic's usage endpoint throttles a busy
      // account. Every process runs on the workspace's live sign-in.
      if (event.type === 'rate_limit_event') {
        const windows = usageWindowsFromRateLimitEvent(event);
        if (windows.length > 0) this.emit('usage-reported', session.id, windows);
      }
      if (event.type === 'result') {
        session.turnInFlight = false;
        this.abandonAsks(session, (ask) => !heldByBackgroundAgent(ask, session.backgroundAgents));
        this.endTurnWaiters(session);
        const limited = session.usage.turnRefused;
        const prompt = session.usage.turnPrompt;
        const progressed = session.usage.turnProgressed;
        // Refused for want of a sign-in: the transcript now ends with the
        // prompt and its refusal, which is what a resume reads to send it
        // again. This process keeps it too, for the account pool's switch.
        const signInRefused = isSignInRefusalResult(event, session.turnAuthFailed);
        if (signInRefused) {
          session.authRequired = true;
          if (prompt !== null && !session.signInRefused.some((p) => JSON.stringify(p) === JSON.stringify(prompt))) session.signInRefused.push(prompt);
          // Asynchronous for every listener (the pool reads Anthropic), so the
          // refusal below reaches viewers before anything it sets off.
          this.emit('sign-in-refused', session.id);
        }
        session.turnAuthFailed = false;
        session.usage.turnRefused = null;
        session.usage.turnPrompt = null;
        session.usage.turnProgressed = false;
        if (limited) {
          // Recorded first, so the result itself reaches viewers after it.
          this.recordAndEmit(session, stripToolUseResult(stripThinkingSignatures(event)) as ClaudeStreamEvent);
          // Refused on its prompt: send the prompt again. Refused with no
          // prompt of ours (the CLI started it — a task notification) or
          // partway through: carry the conversation on, never start it over.
          this.holdForUsageLimit(session, [prompt !== null && !progressed ? prompt : USAGE_LIMIT_CONTINUATION], limited);
          continue;
        }
      }
      if (event.type === 'system' && event.subtype === 'background_tasks_changed') {
        const before = session.backgroundAgents;
        session.backgroundAgents = backgroundAgentIds(event);
        // A background subagent that has stopped no longer waits on anything
        // it asked. Only those: the main thread's asks, and a foreground
        // subagent's, are settled by the turn they belong to.
        this.abandonAsks(session, (ask) => heldByBackgroundAgent(ask, before) && !heldByBackgroundAgent(ask, session.backgroundAgents));
      }
      // A queued message becomes the next turn with no write() of its own:
      // the CLI taking it up (its echo) is what starts the turn, and anything
      // the assistant emits is a turn in progress.
      if ((event.type === 'user' && event.isReplay === true) || event.type === 'assistant') {
        session.turnInFlight = true;
      }
      // The CLI reports a mode change it made itself (a `/plan`, say) as a
      // status line; keep the announced settings truthful.
      if (event.type === 'system' && event.subtype === 'status' && typeof event.permissionMode === 'string' && event.permissionMode !== session.settings.permissionMode) {
        session.settings = { ...session.settings, permissionMode: event.permissionMode };
        this.pushSettings(session);
      }
      session.goal?.observe(event);
      this.recordAndEmit(session, stripToolUseResult(stripThinkingSignatures(event)) as ClaudeStreamEvent);
    }
  }

  /**
   * A `can_use_tool` request from the CLI.
   *
   * A question is held and announced; anything else is refused on the spot.
   * Refusing is not a policy choice — it is what the CLI itself did before
   * `--permission-prompt-tool` was passed (it has no approval surface in
   * --print mode). Silence is the one thing that must not happen: the CLI
   * waits for a `control_response` forever and the turn never finishes.
   */
  private onControlRequest(session: ClaudeSession, event: ClaudeStreamEvent): void {
    const ask = parseToolAsk(event as Record<string, unknown>);
    if (!ask) return;
    if (isApprovalAsk(ask)) {
      // Nobody to ask: refused, as the CLI itself does in a non-interactive run.
      if (!session.approvals) {
        this.writeControlResponse(session, buildRefusalResponse(ask, noApprovalSurfaceMessage(ask.toolName)));
        return;
      }
      // Held until a person answers on the chat's card. Unlike a question,
      // the card's content (why it asked, what "always" would allow) is only
      // on this request, and a subagent's call is not drawn in the main
      // thread at all — so the announcement carries it.
      session.pendingAsks.set(ask.toolUseId, ask);
      this.pushSynthetic(session, askAnnouncement(ask));
      return;
    }
    session.pendingAsks.set(ask.toolUseId, ask);
    this.pushSynthetic(session, askAnnouncement(ask));
  }

  /** The CLI no longer needs the ask it sent as `requestId` answered (`control_cancel_request`). */
  private withdrawAsk(session: ClaudeSession, requestId: string): void {
    for (const [toolUseId, ask] of session.pendingAsks) {
      if (ask.requestId !== requestId) continue;
      session.pendingAsks.delete(toolUseId);
      this.pushSynthetic(session, { type: 'runhq:ask_resolved', toolUseId });
    }
  }

  /**
   * Answer a held approval: run the call, run it and stop asking about calls
   * like it ("Always allow" — the CLI's own suggestions, sent back), or refuse
   * it. A refusal with `feedback` tells the model what to do instead and lets
   * the turn go on; without, the turn stops and waits for the person, as the
   * terminal's No does.
   *
   * `toolUseId` may be null to answer the one approval open. Resolved on the
   * stream at once (`runhq:ask_resolved`): the call's own line shows it
   * running, and the card has nothing left to ask.
   */
  answerApproval(
    instanceId: string,
    toolUseId: string | null,
    decision: ClaudeApprovalDecision,
    feedback?: string,
  ): { ok: true } | { ok: false; error: string } {
    const session = this.sessions.get(instanceId);
    if (!session || session.kind !== 'process') return { ok: false, error: 'This conversation has no Claude process' };
    const approvals = [...session.pendingAsks.values()].filter(isApprovalAsk);
    const ask = toolUseId ? session.pendingAsks.get(toolUseId) : approvals.length === 1 ? approvals[0] : undefined;
    if (!ask || !isApprovalAsk(ask)) return { ok: false, error: 'That request is no longer waiting' };
    if (decision === 'allowAlways' && !alwaysAllowSuggestions(ask)) {
      return { ok: false, error: `${ask.toolName} cannot be allowed always from here` };
    }
    const message = buildApprovalResponse(ask, decision, feedback);
    // Dropped first: a second answer for the same call must not reach the CLI.
    session.pendingAsks.delete(ask.toolUseId);
    const written = this.writeControlResponse(session, message);
    this.pushSynthetic(session, { type: 'runhq:ask_resolved', toolUseId: ask.toolUseId, decision });
    session.lastActivityAt = Date.now();
    return written ? { ok: true } : { ok: false, error: 'Claude Code is not running' };
  }

  /** Serialize a control_response onto the CLI's stdin. */
  private writeControlResponse(session: ClaudeSession, message: Record<string, unknown>): boolean {
    if (session.exited || !session.child?.stdin) return false;
    try {
      session.child.stdin.write(JSON.stringify(message) + '\n');
      return true;
    } catch (err) {
      console.warn(`[ClaudeCode] control_response write failed for ${session.id}: ${String(err)}`);
      return false;
    }
  }

  /**
   * Stop offering open asks — whatever raised them is over. `which` narrows
   * it to the asks nothing can answer any more; without it, every one goes.
   */
  private abandonAsks(session: ClaudeSession, which: (ask: ClaudeToolAsk) => boolean = () => true): void {
    for (const [toolUseId, ask] of session.pendingAsks) {
      if (!which(ask)) continue;
      session.pendingAsks.delete(toolUseId);
      this.pushSynthetic(session, { type: 'runhq:ask_resolved', toolUseId });
    }
  }

  /** Is a question from this conversation waiting on an answer? */
  hasPendingAsk(instanceId: string, toolUseId?: string): boolean {
    const session = this.sessions.get(instanceId);
    if (!session) return false;
    return toolUseId ? session.pendingAsks.has(toolUseId) : session.pendingAsks.size > 0;
  }

  /**
   * Answer an open question, or dismiss it.
   *
   * `toolUseId` is optional so a composer can answer "the question on screen"
   * without tracking ids: with one open ask that is unambiguous, and with none
   * this returns false and the caller sends an ordinary message instead.
   */
  answerAsk(instanceId: string, toolUseId: string | null, answer: ClaudeQuestionAnswer | 'dismiss'): boolean {
    const session = this.sessions.get(instanceId);
    if (!session || session.kind !== 'process') return false;
    const id = toolUseId ?? (session.pendingAsks.size === 1 ? [...session.pendingAsks.keys()][0] : null);
    if (!id) return false;
    const ask = session.pendingAsks.get(id);
    if (!ask) return false;
    // An approval answered the way a question is (a client that knows only
    // questions): closing it refuses the call, and what was typed is the
    // person saying what to do instead.
    if (isApprovalAsk(ask)) {
      const feedback = answer === 'dismiss' ? undefined : answer.response;
      return this.answerApproval(instanceId, id, 'deny', feedback).ok;
    }
    const dismissed = answer === 'dismiss';
    const message = dismissed
      ? buildRefusalResponse(ask, QUESTION_DISMISSED_MESSAGE)
      : buildAnswerResponse(ask, answer);
    // Drop it first: a write that fails leaves nothing answerable behind, and
    // a second answer for the same question must not reach the CLI.
    session.pendingAsks.delete(id);
    const written = this.writeControlResponse(session, message);
    // An ANSWER is announced by the conversation itself: the CLI runs the tool
    // and files its `tool_result`, which every client folds in the same way.
    // Saying "resolved" ahead of that would leave a beat where the question is
    // neither answerable nor answered, and it would render as abandoned.
    // A dismissal has no answer to wait for, so it is announced here.
    if (dismissed) this.pushSynthetic(session, { type: 'runhq:ask_resolved', toolUseId: id });
    session.lastActivityAt = Date.now();
    return written;
  }

  // --- rewind, fork, side questions --------------------------------------

  /** What this process can do about its conversation's past — announced to every viewer. */
  private capabilitiesOf(session: ClaudeSession): ClaudeSessionCapabilities {
    const live = session.kind === 'process' && session.sideOf === null;
    return {
      branches: live && this.branchLedger !== undefined,
      rewindCode: live && session.fileCheckpointing,
      sideQuestions: live,
    };
  }

  private endTurnWaiters(session: ClaudeSession): void {
    const waiters = session.turnEndWaiters.splice(0);
    for (const done of waiters) done();
  }

  /** Resolves true when the running turn has ended (or there is none), false after `ms`. */
  private waitForTurnEnd(session: ClaudeSession, ms: number): Promise<boolean> {
    if (!session.turnInFlight || session.exited) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        session.turnEndWaiters = session.turnEndWaiters.filter((w) => w !== done);
        resolve(false);
      }, ms);
      (timer as unknown as { unref?: () => void }).unref?.();
      const done = () => {
        clearTimeout(timer);
        resolve(true);
      };
      session.turnEndWaiters.push(done);
    });
  }

  private closeSides(parent: ClaudeSession, reason: string): void {
    for (const s of [...this.sessions.values()]) {
      if (s.sideOf === parent.id) void this.close(s.id, reason);
    }
  }

  /** The newest records of a conversation's transcript, or null when none is on file. */
  private readHistory(claudeSessionId: string, cwd: string): { records: TranscriptRecord[]; truncated: boolean } | null {
    const file = this.transcripts?.locate(claudeSessionId, cwd) ?? null;
    return file ? readTranscriptTail(file) : null;
  }

  /**
   * The history a relaunch onto `branch` opens with: the source's transcript,
   * walked back from the branch point — exactly what the CLI resumes into.
   */
  private branchHistory(branch: ConversationBranch, cwd: string): { events: ClaudeStreamEvent[]; trimmed: boolean } {
    const read = this.readHistory(branch.source, cwd);
    if (!read) return { events: [], trimmed: true };
    const history = transcriptToEvents(read.records, { leaf: branch.at, maxBytes: BRANCH_HISTORY_BUDGET_BYTES });
    return { events: history.events, trimmed: history.trimmed || read.truncated };
  }

  /**
   * Where the conversation goes back to so that the person's message
   * `userMessageId`, and everything after it, are gone — read from the
   * transcript the process's history comes from.
   */
  private pointBefore(session: ClaudeSession, userMessageId: string): string {
    const source = session.branch?.source ?? session.claudeSessionId;
    const read = this.readHistory(source, session.cwd);
    const point = read ? branchPointBefore(read.records, userMessageId) : null;
    if (!point) throw new ClaudeBranchError('That message is not in the saved conversation yet.');
    if (point.at === null) throw new ClaudeBranchError('Nothing comes before this message — start a new conversation instead.');
    return point.at;
  }

  /** `rewind_files`: put the code back to how it was when `userMessageId` was sent (or, on a dry run, say what that changes). */
  private async rewindFiles(session: ClaudeSession, userMessageId: string, dryRun: boolean): Promise<Record<string, unknown>> {
    const response = await this.control(session.id, { subtype: 'rewind_files', user_message_id: userMessageId, ...(dryRun ? { dry_run: true } : {}) });
    if (response.canRewind !== true) {
      throw new ClaudeBranchError(typeof response.error === 'string' && response.error ? response.error : 'Claude has no copy of the code from that message.');
    }
    return response;
  }

  /**
   * Go back to before the person's message `userMessageId`, as the terminal's
   * /rewind does: the code (`rewind_files` — the files Claude's own edits
   * changed since; a shell command's changes are not tracked), the
   * conversation (the message and everything after it are cut away), or both.
   *
   * A dry run changes nothing and says what the code half would put back.
   *
   * A turn in progress is interrupted first. The conversation half records
   * the point (see conversationBranches.ts) and ends this process — the
   * conversation must be relaunched to continue from it, which the asking
   * pane does at once (and anyone else watching is offered, as for any
   * process that ended). Code first: if it cannot be put back, nothing is
   * cut either.
   */
  async rewind(
    instanceId: string,
    request: { userMessageId: string; restore: ClaudeRewindRestore; dryRun?: boolean },
  ): Promise<ClaudeRewindOutcome> {
    const session = this.sessions.get(instanceId);
    if (!session || session.kind !== 'process' || session.sideOf !== null) throw new ClaudeBranchError('Only a conversation running here can be rewound.');
    const code = request.restore !== 'conversation';
    const conversation = request.restore !== 'code';
    if (conversation && !this.branchLedger) throw new ClaudeBranchError('Rewinding the conversation is not available on this server.');
    if (code && (!session.fileCheckpointing || session.exited)) {
      throw new ClaudeBranchError(session.exited ? 'Continue the conversation first — the code is put back by its running Claude.' : 'This conversation was started without code checkpoints.');
    }
    // Both halves name the same moment; find it before touching anything.
    const at = conversation ? this.pointBefore(session, request.userMessageId) : null;

    const outcome: ClaudeRewindOutcome = {};
    if (request.dryRun) {
      if (code) outcome.code = filesSummary(await this.rewindFiles(session, request.userMessageId, true));
      if (conversation) outcome.conversation = true;
      return outcome;
    }

    if (session.turnInFlight && !session.exited) {
      this.interrupt(instanceId);
      if (!(await this.waitForTurnEnd(session, REWIND_INTERRUPT_WAIT_MS))) {
        throw new ClaudeBranchError('Claude did not stop the running turn in time — try again.');
      }
    }
    if (code) {
      // The real rewind reports only that it worked; the dry run says what.
      const preview = filesSummary(await this.rewindFiles(session, request.userMessageId, true));
      const done = await this.rewindFiles(session, request.userMessageId, false);
      outcome.code = { ...preview, ...(typeof done.skippedLinks === 'number' && done.skippedLinks > 0 ? { skippedLinks: done.skippedLinks } : {}) };
    }
    if (conversation) {
      const source = session.branch?.source ?? session.claudeSessionId;
      this.branchLedger!.record(session.claudeSessionId, { source, at, ...(session.branch?.name ? { name: session.branch.name } : {}) });
      outcome.conversation = true;
      if (!session.exited) this.retire(session, 'rewound to an earlier message; the conversation continues in a new process');
    }
    return outcome;
  }

  /** End the process for a relaunch of its own conversation (see ClaudeSessionEnd.relaunch). */
  private retire(session: ClaudeSession, reason: string): void {
    session.relaunching = true;
    session.closingReason = reason;
    try {
      session.child?.kill('SIGTERM');
    } catch {
      /* already gone */
    }
  }

  /**
   * Fork the conversation into a new one, which is listed as its own and
   * leaves this one as it is: the whole of it, or — given the person's
   * message `userMessageId` — up to just before that message (the fork
   * starts where it was sent, for it to be said again differently).
   *
   * Nothing runs yet. The fork is recorded under a new id (see
   * conversationBranches.ts) that any relaunch takes up — the pane opens it
   * by that id like any conversation — and carries this conversation's
   * permission mode, chosen model and effort. `{ empty: true }`: the message is the
   * conversation's first, so the fork would hold nothing — a new
   * conversation is what was asked for.
   */
  prepareFork(instanceId: string, request: { userMessageId?: string } = {}): { claudeSessionId: string } | { empty: true } {
    const session = this.sessions.get(instanceId);
    if (!session || session.sideOf !== null) throw new ClaudeBranchError('This conversation cannot be forked from here.');
    if (!this.branchLedger) throw new ClaudeBranchError('Forking is not available on this server.');
    // A rewind or fork this process has not yet written to is still where its history is.
    const base: ConversationBranch = session.branch ?? { source: session.claudeSessionId, at: null };
    const read = this.readHistory(base.source, session.cwd);
    if (!read) throw new ClaudeBranchError('Nothing of this conversation is saved yet — send a message first.');
    let at = base.at;
    if (request.userMessageId) {
      const point = branchPointBefore(read.records, request.userMessageId);
      if (!point) throw new ClaudeBranchError('That message is not in the saved conversation yet.');
      if (point.at === null) return { empty: true };
      at = point.at;
    }
    const claudeSessionId = this.newSessionId();
    this.branchLedger.record(claudeSessionId, { source: base.source, at, name: forkName(read.records, at) });
    // A fork goes on as the conversation was going: same mode, model and effort.
    const mode = session.settings.permissionMode;
    if (mode && this.modeLedger) this.modeLedger.record(claudeSessionId, mode, Date.now());
    this.settingsLedger?.record(claudeSessionId, { model: session.chosenModel ?? undefined, effort: session.launchEffort ?? undefined });
    return { claudeSessionId };
  }

  /**
   * Ask something beside the conversation without adding to it — the
   * terminal's /btw. A throwaway fork of the conversation so far, kept
   * nowhere (`--no-session-persistence`) and given no tools (it answers from
   * what was said, as /btw does), spawned where the conversation runs and in
   * its sandbox. Its instance is the side panel's to write to and close; it
   * is never listed among the agent's chats, and it ends with the
   * conversation it was asked beside.
   */
  openSide(parentInstanceId: string): string {
    const parent = this.sessions.get(parentInstanceId);
    if (!parent || parent.kind !== 'process' || parent.exited || parent.sideOf !== null) {
      throw new ClaudeBranchError('Side questions are asked beside a running conversation.');
    }
    const onFile = parent.branch ?? (this.transcripts?.locate(parent.claudeSessionId, parent.cwd) ? { source: parent.claudeSessionId, at: null } : null);
    const ctx = parent.spawnContext;
    return this.spawnSession(
      parent.agentId,
      {
        callSource: 'side_question',
        cwd: parent.cwd,
        env: ctx.env,
        confinement: ctx.confinement,
        appendSystemPrompt: ctx.appendSystemPrompt,
        model: parent.settings.model ?? undefined,
        tools: [],
        mcpServers: {},
        bypassPermissionsSwitchable: false,
        label: 'Side question',
      },
      // Only the history matters: a fork of a fork-to-be reads the same place.
      { parent, history: onFile ? { source: onFile.source, at: onFile.at } : null },
    );
  }

  /** Close a side question (see openSide); false when `instanceId` is not one. */
  async closeSide(instanceId: string): Promise<boolean> {
    if (this.sessions.get(instanceId)?.sideOf == null) return false;
    await this.close(instanceId, 'side question closed');
    return true;
  }

  /** The conversation leaves RunHQ (handed to a terminal, whose `claude --resume` cannot take a branch up): forget any pending one. */
  forgetBranch(claudeSessionId: string): void {
    this.branchLedger?.forget(claudeSessionId);
  }

  private settleControl(session: ClaudeSession, event: ClaudeStreamEvent): void {
    const payload = (event.response ?? {}) as { request_id?: unknown; subtype?: unknown; error?: unknown; response?: unknown };
    const requestId = typeof payload.request_id === 'string' ? payload.request_id : null;
    if (!requestId) return;
    const pending = session.pendingControls.get(requestId);
    if (!pending) return;
    session.pendingControls.delete(requestId);
    clearTimeout(pending.timer);
    if (payload.subtype === 'error') {
      pending.reject(new ClaudeControlError(typeof payload.error === 'string' ? payload.error : 'Claude refused the request'));
    } else {
      pending.resolve((payload.response && typeof payload.response === 'object' ? payload.response : {}) as Record<string, unknown>);
    }
  }

  private failPendingControls(session: ClaudeSession, reason: string): void {
    for (const [, pending] of session.pendingControls) {
      clearTimeout(pending.timer);
      pending.reject(new ClaudeControlError(reason));
    }
    session.pendingControls.clear();
  }

  private relock(session: ClaudeSession, claudeSessionId: string): void {
    this.releaseLock(session);
    session.claudeSessionId = claudeSessionId;
    session.lockKey = ClaudeCodeSessionManager.lockKey(session.cwd, claudeSessionId);
    this.attached.set(session.lockKey, session.id);
    this.pushSynthetic(session, {
      type: 'runhq:session',
      claudeSessionId,
      cwd: session.cwd,
      resumed: session.resumed,
      kind: session.kind,
      terminalId: session.terminalId,
    });
  }

  private onExit(session: ClaudeSession, code: number | null, signal: NodeJS.Signals | null): void {
    if (session.exited) return;
    session.exited = true;
    session.turnInFlight = false;
    session.backgroundAgents.clear();
    session.goal?.stop();
    this.endTurnWaiters(session);
    // A side question lives as long as the conversation it was asked beside.
    this.closeSides(session, 'the conversation it was asked beside ended');
    const end: ClaudeSessionEnd = {
      agentId: session.agentId,
      claudeSessionId: session.claudeSessionId,
      code,
      signal,
      reason: session.closingReason,
      stderr: session.stderrTail.trim(),
      ...(session.relaunching ? { relaunch: true } : {}),
    };
    this.failPendingControls(session, 'Claude Code exited');
    // Nothing can answer a question whose process is gone.
    this.abandonAsks(session);
    // A dead process no longer owns the conversation — free it so the user can
    // pick it up in a terminal (or a fresh chat tab) without a restart.
    this.releaseLock(session);
    // If the process died before ever initializing, the most common cause is a
    // missing/expired login. Classify via stderr so the client can show the
    // "Connect your Claude account" card rather than a dead chat.
    if (!session.sawInit) {
      if (AUTH_HINT_RE.test(session.stderrTail)) {
        session.authRequired = true;
        this.pushSynthetic(session, {
          type: 'runhq:auth_required',
          message: session.stderrTail.trim() || 'Claude Code is not logged in.',
        });
      } else {
        this.pushSynthetic(session, {
          type: 'runhq:error',
          message: session.stderrTail.trim() || 'Claude Code exited unexpectedly.',
        });
      }
    }
    this.pushSynthetic(session, { type: 'runhq:exited', code, signal, reason: end.reason });
    this.emit('exit', session.id, end);
  }

  private pushSynthetic(session: ClaudeSession, event: ClaudeStreamEvent): void {
    this.recordAndEmit(session, event);
  }

  private recordAndEmit(session: ClaudeSession, raw: ClaudeStreamEvent): void {
    // Stamped here, at the single point every event passes through, so the
    // replay and the live stream carry the same numbering — and the same
    // clock: `runhqAt` is when the server saw the event, which is what a
    // renderer times background work from (the CLI's own events carry none).
    const event: ClaudeStreamEvent = { ...raw, runhqSeq: session.nextSeq++, runhqAt: Date.now() };

    // What is BUFFERED is bounded; what is EMITTED is faithful. The ring drops
    // whole events to stay in budget but always keeps the newest one, so a
    // single huge tool result (a big file read, a long test run) would
    // otherwise evict the entire conversation and then be replayed in full to
    // the next client to connect.
    const buffered = boundReplayedImages(truncateReplayedContent(event));
    const size = this.textSize(buffered);
    // The preview of a streamed reply (its deltas) is kept only until the
    // reply itself is filed: a viewer connecting mid-reply needs it, one
    // connecting afterwards reads the same screen from the message alone.
    // Dropping it here keeps the replay — and the ring's budget — for what
    // was said.
    if (endsStreamPreview(buffered)) this.evictStreamPreview(session);
    session.eventLog.push(buffered);
    session.eventLogBytes += size;
    session.eventLogImageChars += replayedImageChars(buffered);
    // Trim from the front when over budget; mark the trim so the client can show
    // a "scrollback trimmed" notice rather than silently losing context.
    let trimmed = false;
    /**
     * The newest main-thread message the ring has dropped: where the
     * transcript picks up what the ring lost. The last trim's marker, oldest
     * in the ring, goes first and hands on what it named.
     */
    let filedThrough: string | null = null;
    while (session.eventLogBytes > this.maxEventLogBytes && session.eventLog.length > 1) {
      const dropped = session.eventLog.shift();
      if (dropped) {
        session.eventLogBytes -= this.textSize(dropped);
        session.eventLogImageChars -= replayedImageChars(dropped);
        if (isFiledMainMessage(dropped)) filedThrough = dropped.uuid;
        else if (dropped.type === 'runhq:trimmed' && typeof dropped.filedThrough === 'string') filedThrough = dropped.filedThrough;
      }
      trimmed = true;
    }
    // Pictures are budgeted apart from the conversation, and the OLDEST ones
    // give way first — by losing their bytes, not their turn. Charging them to
    // the byte budget above would let a handful of screenshots evict every
    // message in the ring, which is the opposite of what a reader wants back.
    for (let i = 0; i < session.eventLog.length && session.eventLogImageChars > this.maxEventLogImageChars; i++) {
      const before = replayedImageChars(session.eventLog[i]);
      if (before === 0) continue;
      session.eventLog[i] = transformImageBlocks(session.eventLog[i], () => false);
      session.eventLogImageChars -= before;
    }
    if (trimmed && session.eventLog[0]?.type !== 'runhq:trimmed') {
      // It names the last main-thread message the ring has dropped: a reader
      // whose replay holds none — subagents' turns filled the ring — reads
      // the transcript through it (see transcriptArchive's `through`).
      const marker: ClaudeStreamEvent = filedThrough ? { type: 'runhq:trimmed', filedThrough } : { type: 'runhq:trimmed' };
      session.eventLog.unshift(marker);
      // Track the marker's bytes so a later re-trim that drops it keeps the
      // running total consistent (otherwise eventLogBytes drifts low and the
      // buffer grows unbounded).
      session.eventLogBytes += this.textSize(marker);
    }
    this.emit('event', session.id, event);
  }

  private evictStreamPreview(session: ClaudeSession): void {
    const kept: ClaudeStreamEvent[] = [];
    for (const event of session.eventLog) {
      if (!isStreamPreviewEvent(event)) {
        kept.push(event);
        continue;
      }
      session.eventLogBytes -= this.textSize(event);
      session.eventLogImageChars -= replayedImageChars(event);
    }
    if (kept.length !== session.eventLog.length) session.eventLog = kept;
  }

  private approxSize(event: ClaudeStreamEvent): number {
    try {
      return JSON.stringify(event).length;
    } catch {
      return 256;
    }
  }

  /** An event's size with its image payloads excluded — see the trim above. */
  private textSize(event: ClaudeStreamEvent): number {
    return Math.max(0, this.approxSize(event) - replayedImageChars(event));
  }
}
