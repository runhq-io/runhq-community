/**
 * CodexChatSessionManager — the Formatted view's Codex backend.
 *
 * The coder pane's chat view was built on one backend: a long-lived
 * `claude --input-format stream-json` process per conversation
 * (ClaudeCodeSessionManager). Codex has the same thing now: `codex
 * app-server`, the JSON-RPC server its own TUI and desktop app drive
 * (appServer/protocol.ts). A Codex chat session here is a thread id (null
 * until the first turn starts one), a replay buffer, and one `codex
 * app-server` process that is started for the first turn, runs every turn on
 * the thread, and is stopped when the session closes — or after it has sat
 * idle a while, since a resting one holds ~150 MB (measured on 0.174.0); the
 * next message starts it again and resumes the thread.
 *
 * Everything a client sees is the SAME contract the Claude backend offers —
 * the same synthetic `runhq:*` events, the same replay shape, the same
 * `claude:*` frames — so the one Formatted view renders either coder. The
 * server's notifications are mapped into that vocabulary by
 * `CodexAppServerMapper`; a resumed thread's history comes from its rollout
 * file (codexRolloutReplay.ts), seeded in front of the live stream so a
 * client has ONE ordered stream. History stays the rollout's — not the
 * server's `thread/turns/list` — because the page-back, the outline and the
 * terminal mirror all address the conversation by the rollout's ids, and a
 * session can show its history without starting a process.
 *
 * Settings — the sandbox mode (Codex's permission mode), the model, the
 * reasoning effort and the approval policy — change LIVE: each turn states
 * them, so a change applies from the next message with no restart. The model
 * list is the CLI's own catalog (codexModelCatalog.ts).
 *
 * One turn runs at a time, as codex itself has it; a message sent mid-turn
 * waits its turn (and can be taken back until then). An interrupt is
 * `turn/interrupt`: the turn ends, the process and the thread stay, and so
 * does what was written of a reply it stopped (see `fileUnfinished`).
 *
 * ## What the protocol adds, and where it surfaces
 *
 * - **Asks.** With an approval policy other than `never`, codex stops a turn
 *   to ask whether a command may run or a patch be applied; in plan mode it
 *   asks questions. Each is held as a pending ask and announced with the
 *   Claude backend's own `runhq:ask` (appServer/codexAsks.ts): answered with
 *   {@link CodexChatSessionManager.answerApproval} / `answerAsk`. The policy
 *   defaults to `never` — what `codex exec` ran with — so nothing asks until
 *   a surface that can answer turns it on.
 * - **Plan.** `turn/plan/updated` is filed as the checklist tool the view
 *   knows (TodoWrite) and kept as {@link CodexChatSessionManager.getPlan}.
 * - **Fork / rollback / goal / background terminals / usage** — see the
 *   methods of those names. None has a client surface yet.
 *
 * ## Mirrors: watching a terminal's Codex
 *
 * A thread the `codex` TUI in a terminal is driving has a writer already. It
 * can still be watched, exactly as a terminal's `claude` can: a **mirror**
 * session spawns nothing and runs no turns; it seeds the thread's history
 * from the rollout the TUI is writing, then follows that file and emits each
 * new record as the event a live turn would have produced. The client renders
 * it with the composer closed (`kind: 'mirror'`). Taking the thread over —
 * stopping the TUI, then continuing it here — is a separate, explicit step
 * (see codexTerminalTakeover.ts).
 *
 * Sign-in: the CLI's login lives in `$CODEX_HOME/auth.json`. A session
 * created without one announces `runhq:auth_required` at once, the way a
 * Claude process that dies at startup does, so the pane shows its sign-in
 * panel (CodexLoginService drives `codex login --device-auth` behind it)
 * instead of a turn that fails.
 *
 * A message sent while signed out is HELD, not run: a job's kickoff arrives
 * the moment the job starts, which on a new workspace is before anyone has
 * signed in. Run anyway, codex starts a thread, fails the turn with a 401, and
 * the prompt is gone. The job's pinned thread then reads as "already started",
 * so nothing ever sends it again and the person has to type "continue". Held
 * turns stay queued behind the sign-in gate, and `resumeAfterSignIn` (called
 * when a sign-in completes) opens the gate and runs them. A turn that fails
 * on its credentials (expired or revoked) goes back to the head of the queue
 * the same way.
 *
 * ## When the process dies
 *
 * A crash ends the turn in flight with codex's own last words, withdraws
 * whatever it was asking, and leaves the session where it was: the thread is
 * on disk, and the next message starts a process and resumes it.
 */
import { JOB_NOTE_ENV } from '../coder/jobNote.js';
import { cwdForJob } from '../principals/isolationRegistry.js';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ClaudeStreamEvent } from '../ClaudeCodeSessionManager.js';
import type { ClaudeUserContentBlock } from '../claudeSessions/sessionSettings.js';
import { boundReplayedImages, conversationTurns, startsToolCall, truncateReplayedContent, type ConversationTurn } from '../claudeSessions/transcriptRecords.js';
import { replayPage, type ReplayPage } from '../claudeSessions/replayPage.js';
import { subscriptionEnv } from '../headlessCoder.js';
import { isStreamPreviewEvent, endsStreamPreview } from '../claudeSessions/transcriptRecords.js';
import type { ClaudeQuestionAnswer } from '../claudeSessions/questionAsk.js';
import { CodexAppServer, CodexTooOldError, describeCodexExit, type CodexAppServerExit, type CodexAppServerSpawn } from './appServer/CodexAppServer.js';
import { CodexAppServerMapper, CODEX_INTERRUPT_MARKER, failedTurnEvent, interruptedTurnEvents, toolResultEvent, type CodexPlan, type CodexSignal, type CodexUnfinishedReply } from './appServer/CodexAppServerMapper.js';
import { CodexRpcClosedError, CodexRpcError, NO_RESPONSE, type CodexRpcId } from './appServer/CodexRpcClient.js';
import {
  DISMISSED_QUESTION_RESPONSE,
  approvalResponse,
  askFromRequest,
  questionResponse,
  questionResultText,
  refusalFor,
  type CodexApprovalDecision,
  type CodexPendingAsk,
} from './appServer/codexAsks.js';
import {
  codexAssistantMessageItem,
  isCodexApprovalPolicy,
  isCodexAuthError,
  isCodexUsageLimitError,
  type CodexApprovalPolicy,
  type CodexBackgroundTerminal,
  type CodexGoalStatus,
  type CodexRateLimitSnapshot,
  type CodexThreadGoal,
  type CodexThreadOpened,
  type CodexThreadTokenUsage,
  type CodexTurn,
  type CodexUserInput,
} from './appServer/protocol.js';
import { defaultRolloutRoot } from '../../workflow/codexSession.js';
import { JsonlTailer } from '../claudeSessions/TranscriptTailer.js';
import { findCodexRollout, mapCodexRolloutRecord, parseCodexRolloutLines, readCodexRolloutCwd, replayCodexRollout } from './codexRolloutReplay.js';
import { readCodexRolloutArchive } from './codexRolloutArchive.js';
import type { ClaudeArchiveCursor } from '@runhq/server-protocol';
import { conversationOutlines, type ConversationOutlineRead } from '../conversationOutline.js';
import type { TranscriptArchivePage } from '../claudeSessions/transcriptArchive.js';
import type { ClaudeArchiveRead } from '../ClaudeCodeSessionManager.js';
import { codexHomeFor } from './CodexLoginService.js';
import { defaultEffortFor, readCodexModelCatalog, resolvedModelOf, type CodexModelCatalog } from './codexModelCatalog.js';
import { isCodexEffortLevel, isCodexSandboxMode, type CodexEffortLevel, type CodexSandboxMode } from '@runhq/server-protocol';
import type { ClaudeModelOption } from '../claudeSessions/sessionSettings.js';
import type { CoderConfinement } from '../coderSandbox.js';
import { PASSTHROUGH_CODER_LAUNCH_SAFETY, type CoderLaunchSafety } from '../agentSafety/coderLaunchSafety.js';

export { CODEX_INTERRUPT_MARKER };
export type { CodexApprovalDecision, CodexPendingAsk, CodexPlan, CodexApprovalPolicy, CodexThreadGoal };

export interface CodexChatSessionManagerConfig {
  /** Path/name of the codex binary. Defaults to `codex` (resolved on PATH). */
  codexBin?: string;
  /** Injectable spawn for tests. Defaults to a real child process. */
  spawn?: CodexAppServerSpawn;
  /** How long one turn may run. Coding turns are long; this is a backstop, not a budget. */
  turnTimeoutMs?: number;
  /** How long a session's process may sit with nothing to do before it is stopped. 0: never. */
  idleShutdownMs?: number;
  /** How long codex gets to end a turn it was asked to interrupt before its process is stopped instead. */
  interruptGraceMs?: number;
  /** How long codex gets to answer a request that should be immediate (starting a thread, a turn). */
  requestTimeoutMs?: number;
  /** Replay buffer cap (bytes). */
  maxEventLogBytes?: number;
  /** Bytes of a rollout read for a resumed thread's history. */
  historyBudgetBytes?: number;
  /** Where rollouts live — enumerated per resume (coder homes appear lazily). */
  rolloutRoots?: () => string[];
  /** Is the CLI signed in? Default: `~/.codex/auth.json` exists under the account home. */
  loggedIn?: () => boolean;
  /**
   * Does Codex run on the RunHQ pool's model provider? Then a turn refused on its
   * credentials was refused the workspace's gateway token, which the workspace
   * renews itself (`sign-in-refused`); no one is asked to sign in to Codex.
   */
  onGateway?: () => boolean;
  /** How often a held turn is sent again by itself at most (`retrySignInRefused`). Default {@link SIGN_IN_AUTO_RETRY_MIN_MS}. */
  signInRetryMinMs?: number;
  /** How often a turn held for the pool's capacity is sent again by itself at most (`retryUsageLimited`). Default {@link USAGE_AUTO_RETRY_MIN_MS}. */
  usageRetryMinMs?: number;
  /** Where images sent with a message are written for codex to read. */
  tmpDir?: string;
  /** Injectable minter for the uuid a sent message carries. */
  newMessageId?: () => string;
  /** The account's model catalog. Default: the CLI's own `models_cache.json` + `config.toml`. */
  catalog?: () => CodexModelCatalog;
  /** Injectable rollout follower for mirrors. Defaults to a real JSONL tailer. */
  followerFactory?: RolloutFollowerFactory;
  /**
   * The edition's coder-launch rules (agentSafety/coderLaunchSafety.ts): under
   * Community's, a session that is not confined never runs `danger-full-access`
   * — it gets codex's own `workspace-write` sandbox with `on-request`
   * approvals. Default: pass everything through (Cloud).
   */
  coderSafety?: CoderLaunchSafety;
}

/** What a mirror needs from a follower — so tests can drive one by hand. */
export interface RolloutFollower {
  on(event: 'records', cb: (records: unknown[]) => void): unknown;
  on(event: 'error', cb: (err: Error) => void): unknown;
  start(): void;
  stop(): void;
}

export type RolloutFollowerFactory = (file: string, startOffset: number) => RolloutFollower;

export interface CreateCodexMirrorOptions {
  cwd: string;
  threadId: string;
  /** The terminal whose `codex` owns the thread. */
  terminalId: string;
  /** The rollout the TUI writes the thread to. */
  rolloutFile: string;
}

export interface CreateCodexSessionOptions {
  cwd: string;
  /** The terminal pane this session was opened from, when it was. */
  terminalId?: string;
  /** Resume this thread; its history is seeded from the rollout. */
  resumeThreadId?: string;
  label?: string;
  /** Extra environment for the process (a job's `RUNHQ_*` variables). */
  env?: Record<string, string>;
  /**
   * `-c key=value` overrides for the process: the project's coder gateway
   * (coderGateway/coderGatewayLaunch.ts codexGatewayConfigArgs), its key in `env`.
   */
  configOverrides?: string[];
  /**
   * Its model calls go to the project's coder gateway (`configOverrides`),
   * which takes no ChatGPT sign-in: the session never waits for one, and a 401
   * is the gateway's answer (a wrong key), shown as the turn's error.
   */
  modelGateway?: boolean;
  /** The job whose coder this session is — a chat-owned launch. */
  jobId?: string;
  /** Called the moment codex names the thread (first turn of a fresh session). */
  onThread?: (threadId: string) => void;
  /**
   * Called when a thread `onThread` announced is abandoned: its first turn was
   * refused for want of a sign-in, so it holds only that unanswered prompt.
   */
  onThreadDropped?: (threadId: string) => void;
  model?: string;
  /** What the coder may touch. Default: full access — the job's own coder runs that way in its PTY. */
  sandbox?: CodexSandboxMode;
  effort?: CodexEffortLevel;
  /** When codex asks before acting. Default `never`: nothing is asked, as under `codex exec`. */
  approvalPolicy?: CodexApprovalPolicy;
  /**
   * The sandbox the session's codex runs in, when the job/project runs
   * confined — the one its terminal runs in (see coderSandbox.ts). Absent: it
   * runs as the account itself.
   */
  confinement?: Pick<CoderConfinement, 'wrap' | 'scratchDir' | 'confinesAgent'>;
}

/** What a Codex session runs with — in the shape the Formatted view's settings frame carries for either coder. */
export interface CodexSessionSettings {
  /** The model slug, or null for the CLI's configured default. */
  model: string | null;
  /** The sandbox mode — carried in the frame's `permissionMode` slot. */
  permissionMode: CodexSandboxMode;
  /** The effort in force: the one set here, else the CLI's configured default. */
  effort: CodexEffortLevel | null;
  models: ClaudeModelOption[];
  /** When codex asks before acting. */
  approvalPolicy: CodexApprovalPolicy;
}

/**
 * The same fields `ClaudeSessionInfo` carries, so every consumer that lists
 * "the chat sessions of this channel" reads both coders alike. The thread
 * id is reported as `claudeSessionId` — the field's meaning is "the durable
 * conversation id a terminal can resume", which for Codex is the thread.
 */
export interface CodexSessionInfo {
  id: string;
  agentId: string;
  cwd: string;
  label: string;
  /** The thread id, or '' until codex has announced one. */
  claudeSessionId: string;
  threadId: string | null;
  resumed: boolean;
  /** A session that runs turns, or a read-only mirror of a thread a terminal's `codex` owns. */
  kind: 'process' | 'mirror';
  terminalId: string | null;
  createdAt: number;
  lastActivityAt: number;
  exited: boolean;
  launchEffort: null;
  coder: 'codex';
  /** The job this session was launched as the coder of, or null for an ad-hoc chat. */
  jobId: string | null;
  /**
   * Whether this session holds a conversation: it is on a thread, or it has
   * been handed a turn (which mints one). A session opened and never written
   * to has neither — it is a chat waiting for its first word.
   */
  hasConversation: boolean;
  /**
   * The `runhqSeq` live output starts at: every event numbered below it is the
   * conversation's seeded history (a resume's replay), every event at or above
   * it was produced after the session opened. Null until the seed is through —
   * an observer must treat events emitted while it is null as history.
   */
  liveFromSeq: number | null;
}

export interface CodexSessionEnd {
  agentId: string;
  claudeSessionId: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  reason: string | null;
  stderr: string;
}

export interface CodexSessionActivity {
  lastOutputAt: number;
  inFlight: boolean;
  backgroundAgents: number;
  lastToolCallAt: number;
  openQuestions: string[];
  recentTurns: ConversationTurn[];
}

interface QueuedTurn {
  uuid: string;
  text: string;
  images: Array<{ mediaType: string; data: string }>;
  /** The message as it was sent — what the conversation shows when codex takes it up. */
  blocks: ClaudeUserContentBlock[];
}

/** One turn of a thread, as `listTurns` reports it — what a fork or a rollback is addressed by. */
export interface CodexTurnSummary {
  turnId: string;
  status: CodexTurn['status'];
  /** Epoch seconds. */
  startedAt: number | null;
  completedAt: number | null;
  /** What the person said to start it ('' for a turn codex started on its own). */
  userText: string;
  /** The id the message was sent under from here (`runhq:queued`'s uuid), when it was. */
  clientMessageId: string | null;
}

/** A shell command codex ran, with its output so far. */
export interface CodexCommandInfo {
  /** The command's card (`tool_use` id). */
  itemId: string;
  turnId: string;
  command: string;
  cwd: string | null;
  /** Codex's handle on the terminal; what a terminate names. Null until it has one. */
  processId: string | null;
  running: boolean;
  exitCode: number | null;
  startedAt: number;
  /** True once its turn ended with it still running — a background terminal. */
  background: boolean;
}

export interface CodexCommandOutput extends CodexCommandInfo {
  /** The output so far — its tail, when it outgrew the buffer. */
  output: string;
  truncated: boolean;
}

export interface CodexSessionUsage {
  /** The thread's token use; null until codex has reported it. */
  tokens: CodexThreadTokenUsage | null;
  /** The account's limits as codex last reported them. */
  rateLimits: CodexRateLimitSnapshot | null;
}

interface CommandRecord extends CodexCommandInfo {
  output: string;
  truncated: boolean;
}

interface HeldAsk {
  ask: CodexPendingAsk;
  requestId: CodexRpcId;
  /** Answers codex. `NO_RESPONSE` when the request is no longer waiting for one. */
  settle(response: unknown): void;
}

/** The turn codex is on. */
interface ActiveTurn {
  /** The message it runs, or null for a turn codex started on its own (a goal continuing). */
  turn: QueuedTurn | null;
  /** Codex's id for it — known once the turn has started. */
  turnId: string | null;
  /** The thread the session was on before this turn (null: this turn starts it). */
  threadBefore: string | null;
  interruptRequested: boolean;
  timedOut: boolean;
  ended: boolean;
  /** Resolves when the turn is over, however it ended. */
  over: Promise<void>;
  end(): void;
  /** Settles when everything the turn started here has been cleaned up. */
  done: Promise<void>;
  timers: NodeJS.Timeout[];
  images: string[];
  /** The process the turn runs in, once it has one. */
  server?: CodexAppServer;
}

interface CodexSession {
  id: string;
  agentId: string;
  kind: 'process' | 'mirror';
  /** The rollout follower, for a mirror; null for a process. */
  follower: RolloutFollower | null;
  cwd: string;
  label: string;
  terminalId: string | null;
  jobId: string | null;
  threadId: string | null;
  resumed: boolean;
  model: string | null;
  sandbox: CodexSandboxMode;
  effort: CodexEffortLevel | null;
  approvalPolicy: CodexApprovalPolicy;
  env: Record<string, string>;
  /** `-c` overrides the process starts with (`CreateCodexSessionOptions.configOverrides`). */
  configOverrides: string[];
  /** `CreateCodexSessionOptions.modelGateway`: no CLI sign-in needed. */
  modelGateway: boolean;
  confinement: Pick<CoderConfinement, 'wrap' | 'scratchDir' | 'confinesAgent'> | null;
  /** The session's `codex app-server`, while one runs. */
  server: CodexAppServer | null;
  /** The manager's `providerGeneration` when `server` was started: what model provider its config named then. */
  serverGeneration: number;
  /** …and while one is being started. */
  starting: Promise<CodexAppServer> | null;
  /** What the thread is loaded under in `server`; null when it is not loaded there. */
  loaded: { sandbox: CodexSandboxMode } | null;
  /** The thread's rollout file, as codex last named it (a rollback moves it). */
  rolloutPath: string | null;
  mapper: CodexAppServerMapper;
  /**
   * Replies a turn ended in the middle of, not yet filed into the thread. On
   * screen already; codex keeps none of a reply it did not finish, so each is
   * filed (`thread/inject_items`) — once the thread is loaded, and before the
   * next turn starts, so it stays where it was said. See {@link fileUnfinished}.
   */
  unfiled: CodexUnfinishedReply[];
  /** The filing in progress — filings run one at a time, in order. */
  filing: Promise<void> | null;
  /** Asks codex is blocked on, by the card each is about. */
  asks: Map<string, HeldAsk>;
  plan: CodexPlan | null;
  goal: CodexThreadGoal | null;
  tokens: CodexThreadTokenUsage | null;
  rateLimits: CodexRateLimitSnapshot | null;
  /** Commands codex ran, newest last — bounded (see MAX_COMMANDS). */
  commands: Map<string, CommandRecord>;
  idleTimer: NodeJS.Timeout | null;
  onThread?: (threadId: string) => void;
  onThreadDropped?: (threadId: string) => void;
  createdAt: number;
  lastActivityAt: number;
  /**
   * When codex last wrote something — a turn's output, or (for a mirror) the
   * TUI's rollout growing. Not the history seeded on open nor our own
   * synthetic frames: the job monitor reads this as the coder at work.
   */
  lastOutputAt: number;
  /** When a turn last started a tool call (0: never) — see {@link startsToolCall}. */
  lastToolCallAt: number;
  eventLog: ClaudeStreamEvent[];
  eventLogBytes: number;
  nextSeq: number;
  /** See CodexSessionInfo.liveFromSeq. */
  liveFromSeq: number | null;
  /** The sign-in gate: while set, queued turns are held, not run. */
  authRequired: boolean;
  /** When `retrySignInRefused` last opened the gate by itself (0: never). */
  lastSignInRetryAt: number;
  /** A held turn's retry, due when its pacing window ends ({@link SIGN_IN_AUTO_RETRY_MIN_MS}). */
  signInRetryTimer: NodeJS.Timeout | null;
  /**
   * The capacity gate: the RunHQ pool refused a turn for want of room (every
   * ChatGPT account at its limit). While set, queued turns are held, not run;
   * `retryUsageLimited` opens it once the pool has room.
   */
  usageHeld: boolean;
  /** When the capacity gate last opened by itself (0: never). */
  lastUsageRetryAt: number;
  /** A capacity-held turn's retry, due when its pacing window ends. */
  usageRetryTimer: NodeJS.Timeout | null;
  exited: boolean;
  closingReason: string | null;
  /** The turn codex is on. */
  inFlight: ActiveTurn | null;
  queue: QueuedTurn[];
  /** Turns this session has accepted — counted on `write`, never reset. */
  turnsAccepted: number;
}

const DEFAULT_TURN_TIMEOUT_MS = 2 * 60 * 60_000;
const DEFAULT_MAX_EVENT_LOG_BYTES = 2 * 1024 * 1024;
const DEFAULT_HISTORY_BUDGET_BYTES = 600_000;
const RECENT_TURNS = 10;
const DEFAULT_IDLE_SHUTDOWN_MS = 10 * 60_000;
const DEFAULT_INTERRUPT_GRACE_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
/** Commands remembered per session, and the tail of output kept for each. */
const MAX_COMMANDS = 40;
const MAX_COMMAND_OUTPUT_CHARS = 256 * 1024;

/** Why the pane is asking for a sign-in — the panel it shows offers the sign-in itself. */
export const CODEX_SIGN_IN_HINT = 'Codex is not signed in on this workspace.';
/** Why the pane is waiting when the RunHQ pool's gateway refused its token: the workspace is getting a new one. */
export const CODEX_GATEWAY_REFUSED_HINT = 'RunHQ pool refused this workspace’s token. Getting a new one.';
/**
 * A turn held after its credentials were refused is sent again by
 * `retrySignInRefused` at most this often, so a gateway that keeps refusing
 * fresh tokens costs a turn a minute, not a loop.
 */
export const SIGN_IN_AUTO_RETRY_MIN_MS = 60_000;
/**
 * A turn held for the pool's capacity is sent again by `retryUsageLimited` at
 * most this often: the pool saying it has room and its relay still refusing
 * (another workspace took the room first) costs a turn every two minutes, not a loop.
 * As Claude Code's (`USAGE_AUTO_RETRY_MIN_MS` in ClaudeCodeSessionManager).
 */
export const USAGE_AUTO_RETRY_MIN_MS = 2 * 60_000;
/** What the chat's card says while a turn waits for the pool's capacity. */
export const CODEX_POOL_AT_CAPACITY_HINT = 'RunHQ pool’s ChatGPT accounts are at capacity.';

/** A turn refused for a usage limit: what a listener of `usage-limited` is told. */
export interface CodexUsageLimitedNotice {
  agentId: string;
  /** The model the session runs on; null for the CLI's default. */
  model: string | null;
}

/** Codex's own sign-in: `auth.json` under the account's CODEX_HOME. */
export function codexAuthFilePresent(): boolean {
  try { return fs.existsSync(path.join(codexHomeFor(process.env), 'auth.json')); } catch { return false; }
}

const EXT_BY_MEDIA: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

export class CodexChatSessionManager extends EventEmitter {
  private readonly sessions = new Map<string, CodexSession>();
  private nextId = 1;
  private readonly codexBin: string;
  private readonly spawnFn: CodexAppServerSpawn | undefined;
  private readonly turnTimeoutMs: number;
  private readonly idleShutdownMs: number;
  private readonly interruptGraceMs: number;
  private readonly requestTimeoutMs: number;
  private readonly maxEventLogBytes: number;
  private readonly historyBudgetBytes: number;
  private readonly rolloutRoots: () => string[];
  private readonly loggedIn: () => boolean;
  private readonly onGateway: () => boolean;
  private readonly signInRetryMinMs: number;
  private readonly usageRetryMinMs: number;
  private readonly tmpDir: string;
  private readonly newMessageId: () => string;
  private readonly catalog: () => CodexModelCatalog;
  private readonly followerFactory: RolloutFollowerFactory;
  private readonly coderSafety: CoderLaunchSafety;
  /** Moves each time Codex's model provider changes (`providerChanged`). */
  private providerGeneration = 0;

  constructor(config: CodexChatSessionManagerConfig = {}) {
    super();
    this.codexBin = config.codexBin ?? 'codex';
    this.spawnFn = config.spawn;
    this.turnTimeoutMs = config.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    this.idleShutdownMs = config.idleShutdownMs ?? DEFAULT_IDLE_SHUTDOWN_MS;
    this.interruptGraceMs = config.interruptGraceMs ?? DEFAULT_INTERRUPT_GRACE_MS;
    this.requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxEventLogBytes = config.maxEventLogBytes ?? DEFAULT_MAX_EVENT_LOG_BYTES;
    this.historyBudgetBytes = config.historyBudgetBytes ?? DEFAULT_HISTORY_BUDGET_BYTES;
    this.rolloutRoots = config.rolloutRoots ?? (() => [defaultRolloutRoot()]);
    this.loggedIn = config.loggedIn ?? codexAuthFilePresent;
    this.onGateway = config.onGateway ?? (() => false);
    this.signInRetryMinMs = config.signInRetryMinMs ?? SIGN_IN_AUTO_RETRY_MIN_MS;
    this.usageRetryMinMs = config.usageRetryMinMs ?? USAGE_AUTO_RETRY_MIN_MS;
    this.tmpDir = config.tmpDir ?? os.tmpdir();
    this.newMessageId = config.newMessageId ?? randomUUID;
    this.catalog = config.catalog ?? (() => readCodexModelCatalog());
    this.followerFactory = config.followerFactory ?? ((file, startOffset) => new JsonlTailer(file, parseCodexRolloutLines, { startOffset }));
    this.coderSafety = config.coderSafety ?? PASSTHROUGH_CODER_LAUNCH_SAFETY;
  }

  /** A session's state before anything has happened in it. */
  private blankSession(init: Pick<CodexSession, 'id' | 'agentId' | 'kind' | 'cwd'> & Partial<CodexSession>): CodexSession {
    return {
      follower: null,
      label: 'Codex',
      terminalId: null,
      jobId: null,
      threadId: null,
      resumed: false,
      model: null,
      sandbox: 'danger-full-access',
      effort: null,
      approvalPolicy: 'never',
      env: {},
      configOverrides: [],
      modelGateway: false,
      confinement: null,
      server: null,
      serverGeneration: 0,
      starting: null,
      loaded: null,
      rolloutPath: null,
      mapper: new CodexAppServerMapper(),
      unfiled: [],
      filing: null,
      asks: new Map(),
      plan: null,
      goal: null,
      tokens: null,
      rateLimits: null,
      commands: new Map(),
      idleTimer: null,
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
      lastOutputAt: 0,
      lastToolCallAt: 0,
      eventLog: [],
      eventLogBytes: 0,
      nextSeq: 0,
      liveFromSeq: null,
      authRequired: false,
      lastSignInRetryAt: 0,
      signInRetryTimer: null,
      usageHeld: false,
      lastUsageRetryAt: 0,
      usageRetryTimer: null,
      exited: false,
      closingReason: null,
      inFlight: null,
      queue: [],
      turnsAccepted: 0,
      ...init,
    };
  }

  createSession(agentId: string, options: CreateCodexSessionOptions): string {
    const id = `codex-${this.nextId++}`;
    const resumed = !!options.resumeThreadId;
    const posture = this.coderSafety.codex(
      { sandbox: options.sandbox ?? 'danger-full-access', approvalPolicy: options.approvalPolicy ?? 'never' },
      options.confinement?.confinesAgent === true,
    );
    const session = this.blankSession({
      id,
      agentId,
      kind: 'process',
      // A private browser job's coder runs only in its own tree.
      cwd: cwdForJob(options.jobId, options.cwd) ?? options.cwd,
      label: options.label ?? 'Codex',
      terminalId: options.terminalId ?? null,
      jobId: options.jobId ?? null,
      threadId: options.resumeThreadId ?? null,
      resumed,
      model: options.model && options.model !== 'default' ? options.model : null,
      sandbox: posture.sandbox,
      effort: options.effort ?? null,
      approvalPolicy: posture.approvalPolicy,
      env: options.env ?? {},
      configOverrides: options.configOverrides ?? [],
      modelGateway: options.modelGateway ?? false,
      confinement: options.confinement ?? null,
      onThread: options.onThread,
      onThreadDropped: options.onThreadDropped,
    });
    this.sessions.set(id, session);

    this.pushSession(session);
    if (resumed) {
      this.seedHistory(session, (event) => this.recordAndEmit(session, event));
    }
    // Everything from here on is this thread's own output.
    session.liveFromSeq = session.nextSeq;
    // The settings frame every client expects — the model list from the
    // CLI's own catalog, the sandbox in the frame's permission-mode slot.
    this.pushSettings(session);
    if (this.needsSignIn(session)) {
      session.authRequired = true;
      this.pushSynthetic(session, { type: 'runhq:auth_required', message: CODEX_SIGN_IN_HINT });
    }
    return id;
  }

  /**
   * Open a read-only mirror of a thread a terminal's `codex` TUI owns.
   *
   * Runs nothing and holds nothing: it seeds the thread so far from the
   * rollout, then follows the file from where the seed ended. A turn running
   * in the terminal right now keeps the working indicator up (`inFlight`); the
   * rollout's own turn-end record takes it down.
   */
  createMirror(agentId: string, options: CreateCodexMirrorOptions): string {
    const id = `codex-${this.nextId++}`;
    let seed: ReturnType<typeof replayCodexRollout> = { events: [], inFlight: false, trimmed: false, readTo: 0 };
    try {
      seed = replayCodexRollout(options.rolloutFile, { maxBytes: this.historyBudgetBytes });
    } catch (err) {
      console.warn(`[CodexChat] could not replay ${options.rolloutFile}: ${(err as Error).message}`);
    }
    const follower = this.followerFactory(options.rolloutFile, seed.readTo);
    const session = this.blankSession({
      id,
      agentId,
      kind: 'mirror',
      follower,
      cwd: options.cwd,
      terminalId: options.terminalId,
      // A watcher is nobody's coder: the job's own chat is a process.
      threadId: options.threadId,
      resumed: true,
    });
    this.sessions.set(id, session);

    this.pushSession(session);
    for (const event of seed.events) this.recordAndEmit(session, event);
    this.pushSynthetic(session, { type: 'runhq:history', trimmed: seed.trimmed, inFlight: seed.inFlight });
    session.liveFromSeq = session.nextSeq;

    follower.on('records', (records) => {
      if (this.sessions.get(id) !== session) return;
      session.lastActivityAt = Date.now();
      session.lastOutputAt = session.lastActivityAt;
      for (const record of records) {
        for (const event of mapCodexRolloutRecord(record)) this.recordAndEmit(session, event);
      }
    });
    follower.on('error', (err) => {
      console.warn(`[CodexChat] mirror ${id} rollout read failed: ${err.message}`);
    });
    follower.start();
    return id;
  }

  /** Every mirror of `threadId` in `cwd` — to retire when a chat takes the thread over. */
  mirrorsOf(cwd: string, threadId: string): string[] {
    return [...this.sessions.values()]
      .filter((s) => s.kind === 'mirror' && s.threadId === threadId && path.resolve(s.cwd) === path.resolve(cwd))
      .map((s) => s.id);
  }

  /**
   * Where a thread lives: its rollout file and the directory codex recorded
   * for it. Null when no rollout under this server's roots names the thread
   * — a thread this machine does not hold (or never had).
   */
  locateThread(threadId: string): { file: string; cwd: string | null } | null {
    const file = findCodexRollout(this.rolloutRoots(), threadId);
    if (!file) return null;
    return { file, cwd: readCodexRolloutCwd(file) };
  }

  /**
   * The rollout a session's thread is in: where codex last said it is, else
   * found by the thread's id. Null when the thread has none on this machine.
   */
  private rolloutOf(session: CodexSession): string | null {
    if (session.rolloutPath && fs.existsSync(session.rolloutPath)) return session.rolloutPath;
    return session.threadId ? findCodexRollout(this.rolloutRoots(), session.threadId) : null;
  }

  /**
   * The thread so far, from its rollout, closed by the history marker so a
   * client knows where history stops and live output begins. A rollout that
   * cannot be found is announced as TRIMMED: the earlier turns are in codex's
   * context, just not on screen.
   */
  private seedHistory(session: CodexSession, file: (event: ClaudeStreamEvent) => void): void {
    const rollout = this.rolloutOf(session);
    let trimmed = true;
    if (rollout) {
      try {
        const replay = replayCodexRollout(rollout, { maxBytes: this.historyBudgetBytes });
        for (const event of replay.events) file(event);
        trimmed = replay.trimmed;
      } catch (err) {
        console.warn(`[CodexChat] could not replay ${rollout}: ${(err as Error).message}`);
      }
    }
    file({ type: 'runhq:history', trimmed });
  }

  /** The live session writing `threadId` in `cwd`, if this manager holds one. A mirror writes nothing. */
  liveInstanceFor(cwd: string, threadId: string): string | undefined {
    for (const s of this.sessions.values()) {
      if (s.kind === 'process' && !s.exited && s.threadId === threadId && s.cwd === cwd) return s.id;
    }
    return undefined;
  }

  /** The live session launched as `jobId`'s coder, if any. */
  liveForJob(jobId: string): CodexSessionInfo | undefined {
    for (const s of this.sessions.values()) {
      if (s.kind === 'process' && !s.exited && s.jobId === jobId) return this.toInfo(s);
    }
    return undefined;
  }

  /**
   * Send a message. Drawn at once as the next user turn (`runhq:queued`), the
   * way the Claude backend announces a send; run now, or after the turn in
   * flight — a thread runs one turn at a time, so a message sent mid-turn
   * waits its turn rather than being lost.
   */
  /** `messageId`: the uuid the sender named the message by (see claudeSessions/sendLedger). */
  write(instanceId: string, content: string | ClaudeUserContentBlock[], options: { messageId?: string } = {}): boolean {
    const session = this.sessions.get(instanceId);
    // A mirror's thread is the terminal's to write; taking it over is explicit.
    if (!session || session.exited || session.kind === 'mirror') return false;
    const blocks: ClaudeUserContentBlock[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    const text = blocks.filter((b): b is { type: 'text'; text: string } => b.type === 'text').map((b) => b.text).join('\n');
    const images = blocks
      .filter((b): b is { type: 'image'; source: { type: 'base64'; media_type: string; data: string } } => b.type === 'image')
      .map((b) => ({ mediaType: b.source.media_type, data: b.source.data }));
    if (!text.trim() && images.length === 0) return false;
    session.lastActivityAt = Date.now();
    const uuid = options.messageId ?? this.newMessageId();
    this.pushSynthetic(session, {
      type: 'runhq:queued',
      uuid,
      message: { role: 'user', content: blocks },
      timestamp: new Date().toISOString(),
    });
    session.queue.push({ uuid, text, images, blocks });
    this.cancelIdleShutdown(session);
    session.turnsAccepted += 1;
    if (!session.inFlight) this.runNext(session);
    return true;
  }

  /**
   * A sign-in completed: open every session's sign-in gate and run what was
   * held behind it — on a new workspace, the job's kickoff. Sessions stay
   * where they are; nothing is restarted, so a held message keeps its place
   * in the conversation. Mirrors never hold turns.
   */
  resumeAfterSignIn(): void {
    if (!this.loggedIn()) return;
    for (const session of this.sessions.values()) this.openSignInGate(session);
  }

  /**
   * The credentials Codex runs on may work now without anyone signing in: the
   * RunHQ pool's gateway token was renewed, or Codex went onto the pool or off
   * it onto the workspace's own sign-in. Opens each held gate as
   * `resumeAfterSignIn` does, but a session's at most once per
   * {@link SIGN_IN_AUTO_RETRY_MIN_MS}: a refused retry comes straight back here,
   * and one asked for too soon goes when its window ends.
   * Returns how many sessions it sent their held turns.
   */
  retrySignInRefused(now = Date.now()): number {
    let retried = 0;
    for (const session of this.sessions.values()) if (this.retrySignInHeld(session, now)) retried++;
    return retried;
  }

  /**
   * Open one held gate by itself, if its pacing window allows; otherwise when
   * the window ends (one timer per session, gone once the gate opens or the
   * session closes), so a refused retry recovers by itself, never faster than
   * once per window. True when the gate opened now.
   */
  private retrySignInHeld(session: CodexSession, now: number): boolean {
    if (!session.authRequired || session.exited || session.kind === 'mirror' || !this.loggedIn()) return false;
    const wait = session.lastSignInRetryAt + this.signInRetryMinMs - now;
    if (session.lastSignInRetryAt > 0 && wait > 0) {
      if (!session.signInRetryTimer) {
        session.signInRetryTimer = setTimeout(() => {
          session.signInRetryTimer = null;
          this.retrySignInHeld(session, Date.now());
        }, wait);
        session.signInRetryTimer.unref?.();
      }
      return false;
    }
    session.lastSignInRetryAt = now;
    this.openSignInGate(session);
    return true;
  }

  private cancelSignInRetry(session: CodexSession): void {
    if (!session.signInRetryTimer) return;
    clearTimeout(session.signInRetryTimer);
    session.signInRetryTimer = null;
  }

  /**
   * The RunHQ pool has room again — for `model` when given (a Codex chat on
   * another model stays held: the pool's accounts have per-model allowances),
   * or Codex left the pool. Opens each capacity gate, a session's at most once
   * per {@link USAGE_AUTO_RETRY_MIN_MS}; one asked for too soon goes when its
   * window ends. Returns how many sessions it sent their held turns.
   */
  retryUsageLimited(now = Date.now(), model?: string | null): number {
    let retried = 0;
    for (const session of this.sessions.values()) {
      if (model !== undefined && session.model !== model) continue;
      if (this.retryUsageHeldPaced(session, now)) retried++;
    }
    return retried;
  }

  /** The card's "Retry now": the person sends the held turn again, unpaced. True when it went. */
  retryUsageHeld(instanceId: string): boolean {
    const session = this.sessions.get(instanceId);
    if (!session || !session.usageHeld || session.exited || session.kind === 'mirror') return false;
    session.lastUsageRetryAt = Date.now();
    this.openUsageGate(session);
    return true;
  }

  private retryUsageHeldPaced(session: CodexSession, now: number): boolean {
    if (!session.usageHeld || session.exited || session.kind === 'mirror') return false;
    const wait = session.lastUsageRetryAt + this.usageRetryMinMs - now;
    if (session.lastUsageRetryAt > 0 && wait > 0) {
      if (!session.usageRetryTimer) {
        session.usageRetryTimer = setTimeout(() => {
          session.usageRetryTimer = null;
          this.retryUsageHeldPaced(session, Date.now());
        }, wait);
        session.usageRetryTimer.unref?.();
      }
      return false;
    }
    session.lastUsageRetryAt = now;
    this.openUsageGate(session);
    return true;
  }

  private openUsageGate(session: CodexSession): void {
    if (!session.usageHeld) return;
    this.cancelUsageRetry(session);
    session.usageHeld = false;
    this.pushSynthetic(session, { type: 'runhq:usage_released' });
    if (!session.inFlight) this.runNext(session);
  }

  private cancelUsageRetry(session: CodexSession): void {
    if (!session.usageRetryTimer) return;
    clearTimeout(session.usageRetryTimer);
    session.usageRetryTimer = null;
  }

  /**
   * What Codex runs on changed under the sessions: the RunHQ pool's provider
   * went into its config.toml, came out, or carries a new token. A process
   * keeps the provider it was started with for every thread it has loaded,
   * through an unload and resume as well (measured, codex-cli 0.174.0: only a
   * new process, or a thread started in it, reads the file again). So each
   * process goes: a resting one now, the others before their next turn
   * (`ensureServer`). The thread is on disk; the next turn resumes it in a
   * process on the new provider.
   */
  providerChanged(): void {
    this.providerGeneration++;
    for (const session of this.sessions.values()) {
      if (session.server && this.isIdle(session)) void session.server.stop();
    }
  }

  /**
   * The pane's "Already signed in? Try again": the person may have signed in
   * somewhere no completion event comes from (`codex login` in a terminal), so
   * the login itself is re-checked. True when the session's gate is open.
   */
  recheckSignIn(instanceId: string): boolean {
    const session = this.sessions.get(instanceId);
    if (!session || session.exited) return false;
    if (session.authRequired && this.loggedIn()) this.openSignInGate(session);
    return !session.authRequired;
  }

  private openSignInGate(session: CodexSession): void {
    if (!session.authRequired || session.exited || session.kind === 'mirror') return;
    this.cancelSignInRetry(session);
    session.authRequired = false;
    this.pushSynthetic(session, { type: 'runhq:auth_ok' });
    if (!session.inFlight) this.runNext(session);
  }

  /**
   * Take back a message still waiting behind the turn in flight — the
   * composer's ↑, as in the terminal. Only one codex has not been handed: the
   * queue is ours, so a message is withdrawn exactly when it is still in it.
   * Announced (`runhq:withdrawn`) so every viewer, and the replay, drops it.
   */
  withdraw(instanceId: string, uuid: string): boolean {
    const session = this.sessions.get(instanceId);
    if (!session || session.exited || session.kind === 'mirror') return false;
    const at = session.queue.findIndex((turn) => turn.uuid === uuid);
    if (at === -1) return false;
    session.queue.splice(at, 1);
    session.lastActivityAt = Date.now();
    this.pushSynthetic(session, { type: 'runhq:withdrawn', uuid });
    return true;
  }

  /**
   * Stop the turn in flight (`turn/interrupt`). The thread and its process
   * stay; the next message is the thread's next turn. A turn still being set
   * up is stopped before it reaches codex. Should codex not end the turn, its
   * process is stopped instead — the turn ends either way.
   */
  interrupt(instanceId: string): boolean {
    const session = this.sessions.get(instanceId);
    if (!session || session.exited || !session.inFlight || session.inFlight.ended) return false;
    session.lastActivityAt = Date.now();
    const active = session.inFlight;
    if (active.interruptRequested) return true;
    active.interruptRequested = true;
    if (active.turnId) this.sendInterrupt(session, active);
    return true;
  }

  private sendInterrupt(session: CodexSession, active: ActiveTurn): void {
    const server = session.server;
    if (!server || !session.threadId || !active.turnId || active.ended) return;
    const giveUp = (): void => {
      if (active.ended || session.server !== server) return;
      console.warn(`[CodexChat] ${session.id}: codex did not end the interrupted turn; stopping its process`);
      void server.stop();
    };
    active.timers.push(setTimeout(giveUp, this.interruptGraceMs));
    server
      .request('turn/interrupt', { threadId: session.threadId, turnId: active.turnId }, { timeoutMs: this.interruptGraceMs })
      // Refused because the turn is already over ("no active turn to interrupt"): its end is on its way.
      .catch((err: unknown) => { if (!(err instanceof CodexRpcError)) giveUp(); });
  }

  // --- asks: what codex is waiting on the person for ---------------------

  /** The asks a session's turn is blocked on, oldest first. */
  pendingAsks(instanceId: string): CodexPendingAsk[] {
    const session = this.sessions.get(instanceId);
    return session ? [...session.asks.values()].map((held) => held.ask) : [];
  }

  hasPendingAsk(instanceId: string, toolUseId?: string): boolean {
    const session = this.sessions.get(instanceId);
    if (!session) return false;
    return toolUseId ? session.asks.has(toolUseId) : session.asks.size > 0;
  }

  /**
   * Answer an approval — may this command run, may this patch be applied.
   * False when the ask is no longer open, is a question, or does not take
   * that decision (its `decisions` say which it takes).
   */
  answerApproval(instanceId: string, toolUseId: string, decision: CodexApprovalDecision): boolean {
    const session = this.sessions.get(instanceId);
    const held = session?.asks.get(toolUseId);
    if (!session || session.exited || !held) return false;
    const response = approvalResponse(held.ask, decision);
    if (!response) return false;
    session.lastActivityAt = Date.now();
    session.asks.delete(toolUseId);
    held.settle(response);
    // The card's own result follows from codex (the command's output, or that it did not run).
    this.pushSynthetic(session, { type: 'runhq:ask_resolved', toolUseId });
    return true;
  }

  /**
   * Answer a question (or dismiss it) — the Claude backend's `answerAsk`, for
   * the question tool codex has in plan mode. `toolUseId` may be null when
   * exactly one ask is open. Dismissing an approval declines it.
   */
  answerAsk(instanceId: string, toolUseId: string | null, answer: ClaudeQuestionAnswer | 'dismiss'): boolean {
    const session = this.sessions.get(instanceId);
    if (!session || session.exited) return false;
    const id = toolUseId ?? (session.asks.size === 1 ? [...session.asks.keys()][0] : null);
    const held = id ? session.asks.get(id) : undefined;
    if (!id || !held) return false;
    if (held.ask.kind !== 'question') return answer === 'dismiss' ? this.answerApproval(instanceId, id, 'decline') : false;
    session.lastActivityAt = Date.now();
    session.asks.delete(id);
    if (answer === 'dismiss') {
      held.settle(DISMISSED_QUESTION_RESPONSE);
      this.recordAndEmit(session, toolResultEvent(id, { content: 'Dismissed without an answer.', is_error: true }));
      this.pushSynthetic(session, { type: 'runhq:ask_resolved', toolUseId: id });
      return true;
    }
    const response = questionResponse(held.ask, answer);
    held.settle(response);
    // Codex files no item for an answered question; the card's result is filed here, which settles it on screen.
    this.recordAndEmit(session, toolResultEvent(id, { content: questionResultText(held.ask, response), is_error: false }));
    return true;
  }

  /** When codex asks before acting. Applies from the next turn. */
  async setApprovalPolicy(instanceId: string, policy: string): Promise<CodexSessionSettings> {
    const session = this.live(instanceId);
    if (!isCodexApprovalPolicy(policy)) throw new Error('Unknown approval policy');
    session.approvalPolicy = policy;
    this.pushSettings(session);
    return this.settingsOf(session);
  }

  /**
   * The sandbox mode — Codex's permission mode. Live: the thread is reloaded
   * under the new mode before the next turn, so the change applies from the
   * next message.
   */
  async setPermissionMode(instanceId: string, mode: string): Promise<CodexSessionSettings> {
    const session = this.live(instanceId);
    if (!isCodexSandboxMode(mode)) throw new Error('Unknown sandbox mode');
    if (mode === 'danger-full-access' && !this.coderSafety.claudeMayEnterBypass(session.confinement?.confinesAgent === true)) {
      throw new Error('Full access is only available when this job runs in a sandbox.');
    }
    session.sandbox = mode;
    this.pushSettings(session);
    return this.settingsOf(session);
  }

  /** The model, by catalog slug (`default` = the account's recommended model). Applies from the next message. */
  async setModel(instanceId: string, model: string): Promise<CodexSessionSettings> {
    const session = this.live(instanceId);
    const catalog = this.catalog();
    if (model !== 'default' && catalog.models.length > 0 && !catalog.models.some((m) => m.value === model)) {
      throw new Error('Codex does not list that model for this account');
    }
    session.model = model === 'default' ? null : model;
    // A level the new model does not take falls back to its default.
    if (session.effort && !this.effortLevelsFor(catalog, session.model).includes(session.effort)) session.effort = null;
    this.pushSettings(session);
    return this.settingsOf(session);
  }

  /** The reasoning effort. Applies from the next message — no restart, unlike Claude's. */
  async setEffort(instanceId: string, effort: string): Promise<CodexSessionSettings> {
    const session = this.live(instanceId);
    if (!isCodexEffortLevel(effort)) throw new Error('Unknown effort level');
    const levels = this.effortLevelsFor(this.catalog(), session.model);
    if (levels.length > 0 && !levels.includes(effort)) throw new Error('This model does not take that effort level');
    session.effort = effort;
    this.pushSettings(session);
    return this.settingsOf(session);
  }

  private live(instanceId: string): CodexSession {
    const session = this.sessions.get(instanceId);
    if (!session || session.exited) throw new Error('Session not found');
    if (session.kind === 'mirror') throw new Error("The terminal's codex owns this conversation; take it over to change its settings");
    return session;
  }

  private effortLevelsFor(catalog: CodexModelCatalog, model: string | null): string[] {
    const slug = resolvedModelOf(catalog, model);
    return (slug ? catalog.models.find((m) => m.value === slug)?.supportedEffortLevels : undefined) ?? [];
  }

  private settingsOf(session: CodexSession): CodexSessionSettings {
    const catalog = this.catalog();
    return {
      model: session.model,
      permissionMode: session.sandbox,
      effort: session.effort ?? defaultEffortFor(catalog, session.model),
      models: catalog.models,
      approvalPolicy: session.approvalPolicy,
    };
  }

  private pushSettings(session: CodexSession): void {
    this.pushSynthetic(session, { type: 'runhq:settings', ...this.settingsOf(session) });
  }

  /**
   * End and forget a session. Resolves once its process is gone, so a caller
   * about to resume the thread elsewhere (the PTY) does not race it for the
   * thread.
   */
  async close(instanceId: string, reason: string): Promise<void> {
    const session = this.sessions.get(instanceId);
    if (!session) return;
    session.closingReason = reason;
    this.sessions.delete(instanceId);
    session.follower?.stop();
    session.queue = [];
    this.cancelIdleShutdown(session);
    // A process still starting is stopped by its own start, which sees the session gone.
    await session.starting?.catch(() => undefined);
    await session.server?.stop();
    await session.inFlight?.done.catch(() => undefined);
    this.markExited(session, reason);
  }

  getSession(instanceId: string): CodexSessionInfo | undefined {
    const s = this.sessions.get(instanceId);
    return s ? this.toInfo(s) : undefined;
  }

  getSessionsForAgent(agentId: string): CodexSessionInfo[] {
    return [...this.sessions.values()].filter((s) => s.agentId === agentId).map((s) => this.toInfo(s));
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
   * The thread from before what the session holds, read from its rollout a page at a time — the Codex counterpart of
   * ClaudeCodeSessionManager.getArchive (same cursors, same answer). Undefined when the session is gone; unavailable
   * when it has no thread yet, its rollout is not on file, or the rollout does not hold the cursor — a ring trimmed past
   * everything it was seeded with may anchor on a live item the rollout files under another id (a tool call).
   */
  getArchive(instanceId: string, cursor: ClaudeArchiveCursor, maxBytes: number): ClaudeArchiveRead | undefined {
    const s = this.sessions.get(instanceId);
    if (!s) return undefined;
    if (!s.threadId) return { kind: 'unavailable' };
    const file = this.rolloutOf(s);
    if (!file) return { kind: 'unavailable' };
    let page: TranscriptArchivePage | null;
    try {
      page = readCodexRolloutArchive(file, cursor, { maxBytes });
    } catch (err) {
      // Gone between locating and reading.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'unavailable' };
      throw err;
    }
    return page ? { kind: 'page', page } : { kind: 'unavailable' };
  }

  /** The person's messages from before `cursor`, from the thread's rollout — {@link ClaudeCodeSessionManager.getOutline}'s Codex counterpart. */
  async getOutline(instanceId: string, cursor: ClaudeArchiveCursor): Promise<ConversationOutlineRead | undefined> {
    const s = this.sessions.get(instanceId);
    if (!s) return undefined;
    if (!s.threadId) return { kind: 'unavailable' };
    const file = this.rolloutOf(s);
    if (!file) return { kind: 'unavailable' };
    return conversationOutlines.read(file, 'codex', cursor);
  }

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
        kind: 'process' | 'mirror';
        terminalId: string | null;
        settings: CodexSessionSettings;
        coder: 'codex';
      }
    | undefined {
    const s = this.sessions.get(instanceId);
    if (!s) return undefined;
    const replay = page ? replayPage(s.eventLog, page) : { events: [...s.eventLog], earlier: null };
    return {
      events: replay.events,
      earlier: replay.earlier,
      authRequired: s.authRequired,
      exited: s.exited,
      claudeSessionId: s.threadId ?? '',
      cwd: s.cwd,
      resumed: s.resumed,
      kind: s.kind,
      terminalId: s.terminalId,
      settings: this.settingsOf(s),
      coder: 'codex',
    };
  }

  /** What the session is doing, for the job monitor (see JobActivityMonitor `coderChats`). */
  activity(instanceId: string): CodexSessionActivity | undefined {
    const s = this.sessions.get(instanceId);
    if (!s) return undefined;
    return {
      lastOutputAt: s.lastOutputAt,
      inFlight: s.inFlight !== null,
      // Codex's subagents run inside the turn; a terminal left running past it is a shell, not an agent at work.
      backgroundAgents: 0,
      lastToolCallAt: s.lastToolCallAt,
      openQuestions: [...s.asks.values()].flatMap((held) => (held.ask.questions ?? []).map((q) => q.question)),
      recentTurns: conversationTurns(s.eventLog, RECENT_TURNS),
    };
  }

  // --- what the protocol adds: plan, usage, goal, background terminals, fork, rollback ---

  /** The plan codex last posted for the thread (`turn/plan/updated`), or null. Also emitted as `plan`. */
  getPlan(instanceId: string): CodexPlan | null {
    return this.sessions.get(instanceId)?.plan ?? null;
  }

  /** Token use and account limits, as codex last reported them. Also emitted as `usage`. */
  usage(instanceId: string): CodexSessionUsage | undefined {
    const s = this.sessions.get(instanceId);
    return s ? { tokens: s.tokens, rateLimits: s.rateLimits } : undefined;
  }

  /** The thread's goal (`/goal`), or null when it has none — or no thread yet. */
  async getGoal(instanceId: string): Promise<CodexThreadGoal | null> {
    const session = this.live(instanceId);
    if (!session.threadId) return null;
    const server = await this.loadedServer(session);
    const { goal } = await server.request<{ goal: CodexThreadGoal | null }>('thread/goal/get', { threadId: session.threadId }, { timeoutMs: this.requestTimeoutMs });
    session.goal = goal ?? null;
    this.scheduleIdleShutdown(session);
    return session.goal;
  }

  /**
   * Set or change the thread's goal. An `active` goal makes codex keep taking
   * turns on its own until the goal is met, paused or cleared; those turns
   * stream like any other. A session with no thread yet gets one.
   */
  async setGoal(instanceId: string, goal: { objective?: string; status?: CodexGoalStatus; tokenBudget?: number | null }): Promise<CodexThreadGoal> {
    const session = this.live(instanceId);
    const server = await this.loadedServer(session, { startThread: true });
    const result = await server.request<{ goal: CodexThreadGoal }>(
      'thread/goal/set',
      { threadId: session.threadId, origin: 'user', ...goal },
      { timeoutMs: this.requestTimeoutMs },
    );
    this.noteGoal(session, result.goal);
    return result.goal;
  }

  /** Clear the thread's goal. False when it had none. */
  async clearGoal(instanceId: string): Promise<boolean> {
    const session = this.live(instanceId);
    if (!session.threadId) return false;
    const server = await this.loadedServer(session);
    const { cleared } = await server.request<{ cleared: boolean }>('thread/goal/clear', { threadId: session.threadId, origin: 'user' }, { timeoutMs: this.requestTimeoutMs });
    this.noteGoal(session, null);
    return cleared === true;
  }

  /** The commands codex ran here that are still running after their turn ended. */
  backgroundTerminals(instanceId: string): CodexCommandInfo[] {
    const s = this.sessions.get(instanceId);
    if (!s) return [];
    return [...s.commands.values()].filter((c) => c.background && c.running).map(({ output: _output, truncated: _truncated, ...info }) => info);
  }

  /** A command's output so far, by its card — running or finished, for as long as the session remembers it. */
  commandOutput(instanceId: string, itemId: string): CodexCommandOutput | undefined {
    const record = this.sessions.get(instanceId)?.commands.get(itemId);
    return record ? { ...record } : undefined;
  }

  /** Stop a background terminal. False when it is not running (any more). */
  async terminateBackgroundTerminal(instanceId: string, itemId: string): Promise<boolean> {
    const session = this.live(instanceId);
    const record = session.commands.get(itemId);
    const server = session.server;
    if (!record || !record.running || !server || !session.threadId) return false;
    // Codex names a terminal by its process id, which it may only have reported once the command was running.
    let processId = record.processId;
    if (!processId) {
      const listed = await server.request<{ data: CodexBackgroundTerminal[] }>('thread/backgroundTerminals/list', { threadId: session.threadId }, { timeoutMs: this.requestTimeoutMs });
      processId = listed.data.find((t) => t.itemId === itemId)?.processId ?? null;
    }
    if (!processId) return false;
    const { terminated } = await server.request<{ terminated: boolean }>(
      'thread/backgroundTerminals/terminate',
      { threadId: session.threadId, processId },
      { timeoutMs: this.requestTimeoutMs },
    );
    return terminated === true;
  }

  /** The thread's turns, newest first — the ids a fork or a rollback is addressed by. */
  async listTurns(instanceId: string, options: { limit?: number } = {}): Promise<CodexTurnSummary[]> {
    const session = this.live(instanceId);
    if (!session.threadId) return [];
    const server = await this.loadedServer(session);
    const page = await server.request<{ data: CodexTurn[] }>(
      'thread/turns/list',
      { threadId: session.threadId, limit: options.limit ?? 50, sortDirection: 'desc' },
      { timeoutMs: this.requestTimeoutMs },
    );
    this.scheduleIdleShutdown(session);
    return (page.data ?? []).map((turn) => {
      const message = (turn.items ?? []).find((item) => item.type === 'userMessage');
      const content = Array.isArray(message?.content) ? (message!.content as Array<{ type?: unknown; text?: unknown }>) : [];
      return {
        turnId: turn.id,
        status: turn.status,
        startedAt: turn.startedAt ?? null,
        completedAt: turn.completedAt ?? null,
        userText: content.filter((part) => part.type === 'text' && typeof part.text === 'string').map((part) => part.text as string).join('\n'),
        clientMessageId: typeof message?.clientId === 'string' && message.clientId ? message.clientId : null,
      };
    });
  }

  /**
   * Branch the conversation into a new session on a new thread: everything
   * through `lastTurnId` (default: the whole thread), under the same settings
   * and in the same place. The original is untouched. The new session is a
   * chat like any other — its own process, started by its first message.
   */
  async fork(instanceId: string, options: { lastTurnId?: string; terminalId?: string; label?: string } = {}): Promise<{ instanceId: string; threadId: string }> {
    const session = this.live(instanceId);
    if (!session.threadId) throw new Error('This conversation has nothing to fork yet');
    const server = await this.loadedServer(session);
    const forked = await server.request<CodexThreadOpened>(
      'thread/fork',
      { threadId: session.threadId, ...(options.lastTurnId ? { lastTurnId: options.lastTurnId } : {}), excludeTurns: true },
      { timeoutMs: this.requestTimeoutMs },
    );
    // A fork is loaded where it was made; the new session's own process is its one writer.
    await server.request('thread/unsubscribe', { threadId: forked.thread.id }, { timeoutMs: this.requestTimeoutMs }).catch(() => undefined);
    this.scheduleIdleShutdown(session);
    const id = this.createSession(session.agentId, {
      cwd: session.cwd,
      terminalId: options.terminalId,
      resumeThreadId: forked.thread.id,
      label: options.label ?? session.label,
      env: session.env,
      model: session.model ?? undefined,
      sandbox: session.sandbox,
      effort: session.effort ?? undefined,
      approvalPolicy: session.approvalPolicy,
      confinement: session.confinement ?? undefined,
    });
    return { instanceId: id, threadId: forked.thread.id };
  }

  /**
   * Rewind the conversation: drop `beforeTurnId` and every turn after it from
   * the thread (`thread/revert`). Conversation only — files the dropped turns
   * changed stay as they are. Refused while a turn is running.
   *
   * The session's replay is rebuilt from the thread as it now stands, and
   * `runhq:rewound` is announced: a viewer drops what it holds and reads the
   * replay again (`claude:connect`).
   */
  async rollback(instanceId: string, options: { beforeTurnId: string }): Promise<void> {
    const session = this.live(instanceId);
    if (!session.threadId) throw new Error('This conversation has nothing to rewind yet');
    if (session.inFlight) throw new Error('Stop the turn that is running before rewinding');
    const server = await this.loadedServer(session);
    const reverted = await server.request<{ thread: CodexThreadOpened['thread'] }>(
      'thread/revert',
      { threadId: session.threadId, beforeTurnId: options.beforeTurnId },
      { timeoutMs: this.requestTimeoutMs },
    );
    session.rolloutPath = reverted.thread.path ?? null;
    session.plan = null;
    // Rebuilt in place, unannounced: a viewer holding the old turns must not be handed the history again on top of them.
    session.eventLog = [];
    session.eventLogBytes = 0;
    const file = (event: ClaudeStreamEvent): void => this.record(session, event, { emit: false });
    file(this.sessionEvent(session));
    this.seedHistory(session, file);
    session.liveFromSeq = session.nextSeq;
    file({ type: 'runhq:settings', ...this.settingsOf(session) });
    this.pushSynthetic(session, { type: 'runhq:rewound', beforeTurnId: options.beforeTurnId });
    this.scheduleIdleShutdown(session);
  }

  // --- internals ---------------------------------------------------------

  private runNext(session: CodexSession): void {
    if (session.exited || session.inFlight || session.queue.length === 0) return;
    // Held behind the sign-in gate. Also closes it when the login went away
    // after the session started (a sign-out elsewhere), rather than running a
    // turn that can only fail.
    if (session.authRequired) return;
    // Held behind the pool's capacity: sent once it has room (`retryUsageLimited`).
    if (session.usageHeld) return;
    if (this.needsSignIn(session)) {
      this.requireSignIn(session, CODEX_SIGN_IN_HINT);
      return;
    }
    const turn = session.queue.shift()!;
    const active = this.beginTurn(session, turn);
    active.done = this.runTurn(session, active)
      .catch((err: unknown) => {
        // The process going away is reported where it is seen (onServerExit), with codex's own last words.
        if (err instanceof CodexRpcClosedError || active.ended) return;
        this.failTurn(session, err instanceof Error ? err.message : String(err));
        active.end();
      })
      .finally(() => this.finishTurn(session, active));
  }

  private beginTurn(session: CodexSession, turn: QueuedTurn | null): ActiveTurn {
    let end!: () => void;
    const over = new Promise<void>((resolve) => { end = resolve; });
    const active: ActiveTurn = {
      turn,
      turnId: null,
      threadBefore: session.threadId,
      interruptRequested: false,
      timedOut: false,
      ended: false,
      over,
      end: () => {
        if (active.ended) return;
        active.ended = true;
        end();
      },
      done: over,
      timers: [],
      images: [],
    };
    session.inFlight = active;
    this.cancelIdleShutdown(session);
    return active;
  }

  private finishTurn(session: CodexSession, active: ActiveTurn): void {
    for (const timer of active.timers) clearTimeout(timer);
    for (const file of active.images) { try { fs.unlinkSync(file); } catch { /* gone */ } }
    if (session.inFlight === active) session.inFlight = null;
    if (session.exited || this.sessions.get(session.id) !== session) return;
    this.runNext(session);
    this.scheduleIdleShutdown(session);
  }

  /**
   * One turn: a process if there is none, the thread loaded in it, then
   * `turn/start` — after which the turn is narrated by notifications and ends
   * with `turn/completed` (see {@link onSignal}).
   */
  private async runTurn(session: CodexSession, active: ActiveTurn): Promise<void> {
    const turn = active.turn!;
    // Stopped while it was still being set up: it never reaches codex.
    const stoppedEarly = (): boolean => {
      if (!active.interruptRequested || active.ended) return active.ended;
      for (const event of interruptedTurnEvents()) this.recordAndEmit(session, event);
      active.end();
      return true;
    };
    const server = await this.ensureServer(session);
    active.server = server;
    if (stoppedEarly()) return;
    await this.ensureThread(session, server, { startThread: true });
    // The last turn's unfinished reply goes in before this turn's message.
    await this.fileUnfinished(session, server);
    if (stoppedEarly()) return;

    active.images = this.writeImages(session, turn);
    const input: CodexUserInput[] = [];
    if (turn.text.trim()) input.push({ type: 'text', text: turn.text, text_elements: [] });
    for (const file of active.images) input.push({ type: 'localImage', path: file });

    active.timers.push(setTimeout(() => {
      if (active.ended) return;
      active.timedOut = true;
      void server.stop();
    }, this.turnTimeoutMs));

    const started = await server.request<{ turn: CodexTurn }>(
      'turn/start',
      { threadId: session.threadId, clientUserMessageId: turn.uuid, input, approvalPolicy: session.approvalPolicy, ...this.turnOverrides(session) },
      { timeoutMs: this.requestTimeoutMs },
    );
    active.turnId ??= started.turn.id;
    if (active.interruptRequested) this.sendInterrupt(session, active);
    await active.over;
  }

  /**
   * The model and effort to state on a turn: always both, as the chip shows
   * them. A turn that names none runs on whatever `config.toml` pins — the
   * CLI's own leftover from interactive use, not this conversation's Default
   * (codexModelCatalog.ts) — so nothing is left to it. While the catalog is
   * unknown only an explicit pick can be stated.
   */
  private turnOverrides(session: CodexSession): { model?: string; effort?: string } {
    const catalog = this.catalog();
    const out: { model?: string; effort?: string } = {};
    const model = resolvedModelOf(catalog, session.model);
    if (model) out.model = model;
    const effort = session.effort ?? defaultEffortFor(catalog, session.model);
    if (effort) out.effort = effort;
    return out;
  }

  /** The model a thread opens or resumes on: the one its turns will state (turnOverrides). */
  private threadModel(session: CodexSession): { model?: string } {
    const model = resolvedModelOf(this.catalog(), session.model);
    return model ? { model } : {};
  }

  /** The session's process, started if there is none. One start at a time. */
  private ensureServer(session: CodexSession): Promise<CodexAppServer> {
    // Never the process a turn is running in: that turn would never end. It is replaced before the next one.
    if (session.server?.running && session.serverGeneration !== this.providerGeneration && session.inFlight?.server !== session.server) this.retireServer(session);
    if (session.server?.running) return Promise.resolve(session.server);
    session.starting ??= this.startServer(session).finally(() => { session.starting = null; });
    return session.starting;
  }

  /** `server` was started on a model provider Codex has since left (`providerChanged`). */
  private isStale(server: CodexAppServer, session: CodexSession): boolean {
    return session.server !== server || session.serverGeneration !== this.providerGeneration;
  }

  /**
   * Let go of a process started on a model provider Codex no longer runs on,
   * before a turn or a thread request that must run on the new one. It is
   * dropped from the session first, so its exit ends nothing the session
   * still has going; what it was running in the background goes with it.
   */
  private retireServer(session: CodexSession): void {
    const server = session.server!;
    session.server = null;
    session.loaded = null;
    this.withdrawAsks(session);
    let hadBackground = false;
    for (const record of session.commands.values()) {
      if (!record.running) continue;
      hadBackground = hadBackground || record.background;
      record.running = false;
    }
    if (hadBackground) this.pushBackgroundTerminals(session);
    // A reply it was still writing stays as written, filed into the thread by the next process (as in onServerExit).
    const cut = session.mapper.closeUnfinished();
    for (const event of cut.events) this.recordAndEmit(session, event);
    session.unfiled.push(...cut.unfinished);
    void server.stop();
  }

  private async startServer(session: CodexSession): Promise<CodexAppServer> {
    const generation = this.providerGeneration;
    const args = ['app-server', ...session.configOverrides];
    // Confined: the process runs in the job's sandbox (a refusal to confine
    // throws out of here, failing the turn, rather than running it bare).
    const spawn = session.confinement
      ? session.confinement.wrap({ command: this.codexBin, args, cwd: session.cwd })
      : { command: this.codexBin, args, cwd: session.cwd };
    const server = await CodexAppServer.start({
      command: spawn.command,
      args: spawn.args,
      cwd: spawn.cwd,
      // The CLI's own login, never a metered key from the server's environment (see subscriptionEnv).
      env: { ...subscriptionEnv(), ...session.env },
      spawn: this.spawnFn,
      startTimeoutMs: this.requestTimeoutMs,
    });
    if (session.exited || this.sessions.get(session.id) !== session) {
      await server.stop();
      throw new CodexRpcClosedError('the session was closed');
    }
    session.server = server;
    session.serverGeneration = generation;
    session.loaded = null;
    server.setRequestHandler((method, params, id) => this.onServerRequest(session, method, params, id));
    server.on('notification', (method, params) => {
      if (session.server === server) this.onNotification(session, method, params);
    });
    server.on('exit', (exit) => this.onServerExit(session, server, exit));
    return server;
  }

  /** The session's process with its thread loaded — for a request about the thread outside a turn. */
  private async loadedServer(session: CodexSession, options: { startThread?: boolean } = {}): Promise<CodexAppServer> {
    this.cancelIdleShutdown(session);
    const server = await this.ensureServer(session);
    await this.ensureThread(session, server, options);
    // What is done with the thread (a fork, a rewind) is done with all of it.
    await this.fileUnfinished(session, server);
    return server;
  }

  /**
   * Have the session's thread loaded in `server`, under the session's sandbox
   * mode: resumed when the session has one, started when it does not (and
   * `startThread`), reloaded when the mode changed since it was loaded.
   *
   * A resume codex refuses for a thread this machine no longer has (no
   * rollout) starts the conversation over, and the session says so
   * (`resumed: false`). Any other refusal fails the caller: the conversation
   * is still there, and is not abandoned over an error.
   */
  private async ensureThread(session: CodexSession, server: CodexAppServer, options: { startThread?: boolean } = {}): Promise<void> {
    if (session.loaded && session.loaded.sandbox === session.sandbox) return;
    if (session.loaded && session.threadId) {
      // Unloaded, so the resume below loads it afresh under the new mode rather than rejoining it as it is.
      await server.request('thread/unsubscribe', { threadId: session.threadId }, { timeoutMs: this.requestTimeoutMs });
      session.loaded = null;
    }
    const sandbox = session.sandbox;
    const settings = {
      cwd: session.cwd,
      sandbox,
      approvalPolicy: session.approvalPolicy,
      // The job owner's browser note (services/coder/jobNote.ts).
      ...(session.env[JOB_NOTE_ENV] ? { developerInstructions: session.env[JOB_NOTE_ENV] } : {}),
      ...this.threadModel(session),
    };
    let opened: CodexThreadOpened | null = null;
    if (session.threadId) {
      try {
        opened = await server.request<CodexThreadOpened>('thread/resume', { threadId: session.threadId, ...settings, excludeTurns: true }, { timeoutMs: this.requestTimeoutMs });
        opened = await this.ontoConfiguredProvider(session, server, opened, settings);
      } catch (err) {
        if (!(err instanceof CodexRpcError) || this.rolloutOf(session) !== null) throw err;
        session.threadId = null;
        session.resumed = false;
        session.rolloutPath = null;
        this.pushSession(session);
      }
    }
    if (!opened) {
      if (!options.startThread) throw new Error('This conversation has not started yet');
      opened = await server.request<CodexThreadOpened>('thread/start', settings, { timeoutMs: this.requestTimeoutMs });
      session.threadId = opened.thread.id;
      this.pushSession(session);
      session.onThread?.(opened.thread.id);
    }
    session.rolloutPath = opened.thread.path ?? null;
    session.loaded = { sandbox };
  }

  /**
   * A resumed thread runs on the model provider it was CREATED on, whatever
   * config.toml says now, and Codex refuses to change it on resume (measured,
   * codex-cli 0.174.0: "Cannot change this thread's model provider from `a`
   * to `b` on resume"). So a conversation begun on the workspace's own
   * ChatGPT sign-in stayed there after Codex moved onto the RunHQ pool — or
   * the other way round. A fork may name the provider and keeps every turn:
   * the conversation goes on in a fork on the provider Codex is configured
   * for, and the task is pinned to the fork (`onThread`).
   */
  private async ontoConfiguredProvider(
    session: CodexSession,
    server: CodexAppServer,
    opened: CodexThreadOpened,
    settings: Record<string, unknown>,
  ): Promise<CodexThreadOpened> {
    const recorded = opened.modelProvider;
    const from = session.threadId;
    if (!recorded || !from) return opened;
    let configured: string;
    try {
      const read = await server.request<{ config?: { model_provider?: string | null } }>('config/read', { cwd: session.cwd }, { timeoutMs: this.requestTimeoutMs });
      // Unset is Codex's built-in provider.
      configured = read.config?.model_provider || 'openai';
    } catch (err) {
      // A CLI that cannot say what it is configured for keeps the thread where it is.
      if (err instanceof CodexRpcError) return opened;
      throw err;
    }
    if (configured === recorded) return opened;
    const forked = await server.request<CodexThreadOpened>(
      'thread/fork',
      { threadId: from, ...settings, modelProvider: configured, excludeTurns: true },
      { timeoutMs: this.requestTimeoutMs },
    );
    await server.request('thread/unsubscribe', { threadId: from }, { timeoutMs: this.requestTimeoutMs }).catch(() => undefined);
    console.log(`[Codex] thread ${from} was on model provider \`${recorded}\`; continuing in fork ${forked.thread.id} on \`${configured}\``);
    session.threadId = forked.thread.id;
    this.pushSession(session);
    session.onThread?.(forked.thread.id);
    return forked;
  }

  /**
   * One notification from the session's process. It narrates every thread it
   * has loaded — a fork made here, a subagent's — so anything that names
   * another thread is not this conversation's.
   */
  private onNotification(session: CodexSession, method: string, params: unknown): void {
    const threadId = (params as { threadId?: unknown } | null)?.threadId;
    if (typeof threadId === 'string' && threadId !== session.threadId) return;
    const mapped = session.mapper.map(method, params);
    if (mapped.events.length === 0 && mapped.signals.length === 0) return;
    // The turn's end is acted on before its events are filed (a refused login
    // holds the turn instead of failing it) and the next turn starts after.
    const ended = mapped.signals.find((s): s is Extract<CodexSignal, { kind: 'turnEnded' }> => s.kind === 'turnEnded');
    const active = ended ? this.activeTurnFor(session, ended.turnId) : null;
    // Not the turn this session is on (one it already gave up on): its end changes nothing here.
    if (ended && !active) return;
    let events = mapped.events;
    if (ended && active) events = this.onTurnEnded(session, active, ended, events);
    for (const signal of mapped.signals) if (signal.kind !== 'turnEnded') this.onSignal(session, signal);
    if (events.length > 0) session.lastOutputAt = Date.now();
    for (const event of events) {
      if (startsToolCall(event)) session.lastToolCallAt = session.lastOutputAt;
      this.recordAndEmit(session, event);
    }
    if (ended && active) {
      this.noteBackgroundTerminals(session, ended.turnId);
      // Started before the turn is let go, so the next turn's start waits on it.
      if (session.unfiled.length > 0 && session.server) void this.fileUnfinished(session, session.server);
      active.end();
    }
  }

  private activeTurnFor(session: CodexSession, turnId: string): ActiveTurn | null {
    const active = session.inFlight;
    if (!active || active.ended) return null;
    return active.turnId === null || active.turnId === turnId ? active : null;
  }

  /** What a turn's end is filed as: its own events, or — refused for want of a login — a held turn. */
  private onTurnEnded(
    session: CodexSession,
    active: ActiveTurn,
    ended: Extract<CodexSignal, { kind: 'turnEnded' }>,
    events: ClaudeStreamEvent[],
  ): ClaudeStreamEvent[] {
    // Whatever the turn was asking is moot now.
    this.withdrawAsks(session);
    if (ended.status === 'failed' && active.turn && !session.modelGateway && isCodexAuthError(ended.error)) {
      this.holdForSignIn(session, active.turn, active.threadBefore, ended.error?.message ?? 'not signed in');
      if (active.server && this.isStale(active.server, session)) {
        // Refused the credentials of a provider Codex has since left (a token renewed under a long turn): nothing
        // to renew. Sent again, paced, in a process on the current one (`ensureServer` replaces this).
        this.retrySignInHeld(session, Date.now());
      } else {
        // Refused what Codex runs on now: whoever holds those credentials may renew them (server.ts).
        this.emit('sign-in-refused', session.id);
      }
      return [];
    }
    // The RunHQ pool's ChatGPT accounts all at capacity: held until it has room,
    // not dropped. Off the pool the limit is the person's own plan's, which
    // nothing here watches; Codex's own message says when it resets. A session
    // on the project's own gateway (`modelGateway`) is not on the pool.
    if (ended.status === 'failed' && active.turn && !session.modelGateway && isCodexUsageLimitError(ended.error) && this.onGateway()) {
      this.holdForUsageLimit(session, active.turn, active.threadBefore, ended.error?.message ?? 'usage limit reached');
      return [];
    }
    session.unfiled.push(...ended.unfinished);
    return events;
  }

  private onSignal(session: CodexSession, signal: Exclude<CodexSignal, { kind: 'turnEnded' }>): void {
    switch (signal.kind) {
      case 'turnStarted': {
        const active = session.inFlight;
        if (active && !active.ended) {
          active.turnId ??= signal.turnId;
          return;
        }
        // A turn codex started on its own (an active goal continuing): the session is busy until it ends.
        const own = this.beginTurn(session, null);
        own.turnId = signal.turnId;
        own.done = own.over.finally(() => this.finishTurn(session, own));
        return;
      }
      case 'userMessage': {
        // Codex took the message up. Sent from here, it is shown as it was sent (its pictures included), under
        // the id it was announced with — so one waiting in the queue takes its place in the conversation.
        const sent = session.inFlight?.turn?.uuid === signal.clientId ? session.inFlight!.turn : null;
        const content: ClaudeUserContentBlock[] = sent?.blocks ?? [{ type: 'text', text: signal.text }];
        this.recordAndEmit(session, {
          type: 'user',
          uuid: signal.clientId ?? signal.itemId,
          codexTurnId: signal.turnId,
          message: { role: 'user', content },
        });
        return;
      }
      case 'plan':
        session.plan = signal.plan;
        this.emit('plan', session.id, signal.plan);
        return;
      case 'tokenUsage':
        session.tokens = signal.usage;
        this.emit('usage', session.id, { tokens: session.tokens, rateLimits: session.rateLimits } satisfies CodexSessionUsage);
        return;
      case 'rateLimits':
        // A rolling update is sparse: what it leaves out keeps its last value.
        session.rateLimits = { ...(session.rateLimits ?? {}), ...signal.rateLimits } as CodexRateLimitSnapshot;
        this.emit('usage', session.id, { tokens: session.tokens, rateLimits: session.rateLimits } satisfies CodexSessionUsage);
        return;
      case 'goal':
        this.noteGoal(session, signal.goal);
        return;
      case 'commandStarted': {
        session.lastOutputAt = Date.now();
        session.commands.set(signal.itemId, {
          itemId: signal.itemId,
          turnId: signal.turnId,
          command: signal.command,
          cwd: signal.cwd,
          processId: signal.processId,
          running: true,
          exitCode: null,
          startedAt: Date.now(),
          background: false,
          output: '',
          truncated: false,
        });
        // Bounded: the oldest finished commands are forgotten first; one still running is never dropped.
        for (const [id, record] of session.commands) {
          if (session.commands.size <= MAX_COMMANDS) break;
          if (!record.running) session.commands.delete(id);
        }
        return;
      }
      case 'commandOutput': {
        const record = session.commands.get(signal.itemId);
        if (!record) return;
        session.lastOutputAt = Date.now();
        const output = record.output + signal.delta;
        record.truncated = record.truncated || output.length > MAX_COMMAND_OUTPUT_CHARS;
        record.output = output.length > MAX_COMMAND_OUTPUT_CHARS ? output.slice(-MAX_COMMAND_OUTPUT_CHARS) : output;
        this.emit('commandOutput', session.id, { itemId: signal.itemId, delta: signal.delta });
        return;
      }
      case 'commandEnded': {
        const record = session.commands.get(signal.itemId);
        if (!record) return;
        record.running = false;
        record.exitCode = signal.exitCode;
        if (record.background) this.pushBackgroundTerminals(session);
        this.scheduleIdleShutdown(session);
        return;
      }
      case 'requestResolved': {
        for (const [toolUseId, held] of session.asks) {
          if (held.requestId !== signal.requestId) continue;
          session.asks.delete(toolUseId);
          held.settle(NO_RESPONSE);
          this.pushSynthetic(session, { type: 'runhq:ask_resolved', toolUseId });
        }
        return;
      }
      case 'retrying':
      case 'reverted':
        // A retry keeps the turn running, and a revert is answered where it was asked (rollback).
        return;
    }
  }

  private noteGoal(session: CodexSession, goal: CodexThreadGoal | null): void {
    session.goal = goal;
    this.emit('goal', session.id, goal);
    this.scheduleIdleShutdown(session);
  }

  /** Commands a turn left running are background terminals from its end on. */
  private noteBackgroundTerminals(session: CodexSession, turnId: string): void {
    let changed = false;
    for (const record of session.commands.values()) {
      if (record.turnId !== turnId || !record.running || record.background) continue;
      record.background = true;
      changed = true;
    }
    if (changed) this.pushBackgroundTerminals(session);
  }

  /** The list the view draws under the composer — the Claude backend's own frame for work running off to the side. */
  private pushBackgroundTerminals(session: CodexSession): void {
    const tasks = [...session.commands.values()]
      .filter((c) => c.background && c.running)
      .map((c) => ({ task_id: c.itemId, task_type: 'local_bash', description: c.command }));
    this.recordAndEmit(session, { type: 'system', subtype: 'background_tasks_changed', tasks });
  }

  /**
   * Codex asks. An ask a person can answer is held until they do (or the turn
   * moves on); anything else is refused at once so the turn is never left
   * waiting on a surface that is not there.
   */
  private onServerRequest(session: CodexSession, method: string, params: unknown, id: CodexRpcId): unknown | Promise<unknown> {
    const threadId = (params as { threadId?: unknown } | null)?.threadId;
    // Another thread's (a subagent's) ask has no card in this conversation to answer it on.
    if (typeof threadId === 'string' && threadId !== session.threadId) return refusalFor(method);
    const request = askFromRequest(method, params, Date.now());
    if (!request || session.asks.has(request.ask.toolUseId)) return refusalFor(method);
    session.lastActivityAt = Date.now();
    for (const event of request.open) this.recordAndEmit(session, event);
    return new Promise<unknown>((settle) => {
      session.asks.set(request.ask.toolUseId, { ask: request.ask, requestId: id, settle });
      this.pushSynthetic(session, {
        type: 'runhq:ask',
        toolUseId: request.ask.toolUseId,
        toolName: request.ask.toolName,
        kind: request.ask.kind,
        decisions: request.ask.decisions,
      });
      this.emit('ask', session.id, request.ask);
    });
  }

  /** Nothing is waiting on these any more: the turn ended, or the process did. */
  private withdrawAsks(session: CodexSession): void {
    if (session.asks.size === 0) return;
    const held = [...session.asks.entries()];
    session.asks.clear();
    for (const [toolUseId, ask] of held) {
      ask.settle(NO_RESPONSE);
      this.pushSynthetic(session, { type: 'runhq:ask_resolved', toolUseId });
    }
  }

  /**
   * The session's process is gone. Asked to go (closing, idle, an interrupt
   * codex would not honour) or not, the session is left as it was: the thread
   * is on disk and the next message starts a process and resumes it. A turn in
   * flight ends here — nothing else will end it.
   */
  private onServerExit(session: CodexSession, server: CodexAppServer, exit: CodexAppServerExit): void {
    if (session.server !== server) return;
    session.server = null;
    session.loaded = null;
    const closing = session.exited || this.sessions.get(session.id) !== session;
    if (!closing) this.withdrawAsks(session);
    else session.asks.clear();
    // Its terminals died with it.
    let hadBackground = false;
    for (const record of session.commands.values()) {
      if (!record.running) continue;
      hadBackground = hadBackground || record.background;
      record.running = false;
    }
    if (hadBackground && !closing) this.pushBackgroundTerminals(session);
    // A reply the process was writing when it went: what was written of it
    // stays, as an interrupted turn's does, and is filed into the thread once
    // a process has it loaded again.
    const cut = session.mapper.closeUnfinished();
    const active = session.inFlight;
    if (!active || active.ended) {
      if (!closing && !exit.requested) console.warn(`[CodexChat] ${session.id}: ${describeCodexExit(exit)}`);
      return;
    }
    if (!closing) {
      for (const event of cut.events) this.recordAndEmit(session, event);
      session.unfiled.push(...cut.unfinished);
      if (active.interruptRequested) {
        for (const event of interruptedTurnEvents()) this.recordAndEmit(session, event);
      } else if (active.timedOut) {
        this.failTurn(session, `codex did not finish within ${Math.round(this.turnTimeoutMs / 60_000)} min`);
      } else {
        this.failTurn(session, describeCodexExit(exit));
      }
    }
    active.end();
  }

  /**
   * Stop the process of a session with nothing going on, after a while: a
   * resting `codex app-server` still holds its memory, and a workspace keeps
   * many chats open. Nothing is lost — the thread is on disk, and the next
   * message starts a process and resumes it. Never while a turn runs, a
   * message waits, an ask is open, a terminal codex started is still running,
   * or a goal has codex taking turns on its own.
   */
  private scheduleIdleShutdown(session: CodexSession): void {
    this.cancelIdleShutdown(session);
    if (this.idleShutdownMs <= 0 || !session.server || !this.isIdle(session)) return;
    session.idleTimer = setTimeout(() => {
      session.idleTimer = null;
      if (!session.server || !this.isIdle(session)) return;
      void session.server.stop();
    }, this.idleShutdownMs);
    session.idleTimer.unref?.();
  }

  private cancelIdleShutdown(session: CodexSession): void {
    if (!session.idleTimer) return;
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
  }

  private isIdle(session: CodexSession): boolean {
    if (session.exited || session.inFlight || session.starting || session.queue.length > 0 || session.asks.size > 0) return false;
    if (session.goal?.status === 'active') return false;
    for (const record of session.commands.values()) if (record.running) return false;
    return true;
  }

  /**
   * A turn codex refused for lack of a working login did not happen: no model
   * ever saw it. It goes back to the head of the queue, behind the sign-in
   * gate, to run once the person has signed in (`requeueRefused`).
   */
  private holdForSignIn(session: CodexSession, turn: QueuedTurn, threadBefore: string | null, error: string): void {
    this.requeueRefused(session, turn, threadBefore);
    this.requireSignIn(session, `${this.onGateway() ? CODEX_GATEWAY_REFUSED_HINT : CODEX_SIGN_IN_HINT} (${error})`);
    // Ends the turn on screen. The held message is still drawn as the next
    // user turn (its `runhq:queued` stands); it runs after sign-in.
    this.recordAndEmit(session, { type: 'result', subtype: 'error_during_execution', is_error: true, result: error });
  }

  /**
   * A turn the RunHQ pool refused for want of capacity did not happen either:
   * back to the head of the queue, behind the capacity gate. Announced on the
   * stream (`runhq:usage_held` — the chat's card, which replaces the error)
   * and as `usage-limited` (the workspace watches the pool for room for this model).
   */
  private holdForUsageLimit(session: CodexSession, turn: QueuedTurn, threadBefore: string | null, error: string): void {
    this.requeueRefused(session, turn, threadBefore);
    session.usageHeld = true;
    this.recordAndEmit(session, { type: 'result', subtype: 'error_during_execution', is_error: true, result: error });
    this.pushSynthetic(session, { type: 'runhq:usage_held', held: session.queue.length, message: CODEX_POOL_AT_CAPACITY_HINT });
    const notice: CodexUsageLimitedNotice = { agentId: session.agentId, model: session.model };
    this.emit('usage-limited', session.id, notice);
  }

  /**
   * A refused turn goes back to the head of the queue. A thread it started
   * holds only that unanswered prompt, so it is dropped too: the retry starts
   * a fresh thread (and `onThread` re-pins the task to it) rather than
   * resuming one where the request already appears once, unanswered.
   */
  private requeueRefused(session: CodexSession, turn: QueuedTurn, threadBefore: string | null): void {
    if (threadBefore === null && session.threadId !== null) {
      const dropped = session.threadId;
      session.threadId = null;
      session.resumed = false;
      session.rolloutPath = null;
      session.loaded = null;
      // Unloaded from the process too; it is never resumed.
      void session.server?.request('thread/unsubscribe', { threadId: dropped }, { timeoutMs: this.requestTimeoutMs }).catch(() => undefined);
      this.pushSession(session);
      // Un-pinned too, so a later launch (a Resume, a restarted server) sees a
      // task with no conversation yet and sends its kickoff, rather than
      // resuming this one and treating the kickoff as already sent.
      session.onThreadDropped?.(dropped);
    }
    session.queue.unshift(turn);
  }

  /** Whether the session can run only once the CLI is signed in: not when its model calls go to a gateway. */
  private needsSignIn(session: CodexSession): boolean {
    return !session.modelGateway && !this.loggedIn();
  }

  private requireSignIn(session: CodexSession, message: string): void {
    if (session.authRequired) return;
    session.authRequired = true;
    this.pushSynthetic(session, { type: 'runhq:auth_required', message });
  }

  /**
   * File the replies turns ended in the middle of into the thread
   * (`thread/inject_items`), in `server`, where the thread is loaded. Codex
   * keeps nothing of a reply it did not finish — not in the model's history,
   * not in the rollout — so without this the model never knows what it had
   * said, and a reload shows a turn with no reply where the live view showed
   * one (Claude's transcript keeps a stopped reply; this is the same).
   *
   * One filing at a time, in order. A process that goes away first leaves
   * them to file once the thread is loaded again; a refusal (or no answer —
   * it may have been filed) is logged and not repeated: the reply stays on
   * screen, the thread goes on without it.
   */
  private fileUnfinished(session: CodexSession, server: CodexAppServer): Promise<void> {
    const file = async (): Promise<void> => {
      if (session.unfiled.length === 0 || session.server !== server || !session.loaded || !session.threadId) return;
      const replies = session.unfiled.splice(0);
      try {
        await server.request(
          'thread/inject_items',
          { threadId: session.threadId, items: replies.map((r) => codexAssistantMessageItem(r.itemId, r.text)) },
          { timeoutMs: this.requestTimeoutMs },
        );
      } catch (err) {
        if (err instanceof CodexRpcClosedError) {
          session.unfiled.unshift(...replies);
          return;
        }
        console.warn(`[CodexChat] ${session.id}: could not file an unfinished reply into the thread: ${(err as Error).message}`);
      }
    };
    const filing = (session.filing ?? Promise.resolve()).then(file);
    session.filing = filing;
    void filing.finally(() => { if (session.filing === filing) session.filing = null; });
    return filing;
  }

  private failTurn(session: CodexSession, error: string): void {
    // Codex's own end of a turn is filed by the mapper; a turn that ended
    // without one (it never started, its process died) gets it here, so the
    // view never waits.
    this.recordAndEmit(session, failedTurnEvent(error));
  }

  private writeImages(session: CodexSession, turn: QueuedTurn): string[] {
    const files: string[] = [];
    // A confined codex has a private /tmp; its images go where it can read them.
    const dir = session.confinement?.scratchDir ?? this.tmpDir;
    if (turn.images.length > 0 && session.confinement) {
      try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { /* the write below reports it */ }
    }
    for (const image of turn.images) {
      const ext = EXT_BY_MEDIA[image.mediaType] ?? 'bin';
      const file = path.join(dir, `runhq-codex-${turn.uuid}-${files.length}.${ext}`);
      try {
        fs.writeFileSync(file, Buffer.from(image.data, 'base64'), { mode: 0o600 });
        files.push(file);
      } catch (err) {
        console.warn(`[CodexChat] could not write an image for codex: ${(err as Error).message}`);
      }
    }
    return files;
  }

  private markExited(session: CodexSession, reason: string | null): void {
    if (session.exited) return;
    session.exited = true;
    this.cancelIdleShutdown(session);
    this.cancelSignInRetry(session);
    this.cancelUsageRetry(session);
    this.pushSynthetic(session, { type: 'runhq:exited', code: null, signal: null, reason });
    const end: CodexSessionEnd = { agentId: session.agentId, claudeSessionId: session.threadId ?? '', code: null, signal: null, reason, stderr: '' };
    this.emit('exit', session.id, end);
  }

  private pushSession(session: CodexSession): void {
    this.pushSynthetic(session, this.sessionEvent(session));
  }

  private sessionEvent(session: CodexSession): ClaudeStreamEvent {
    return {
      type: 'runhq:session',
      coder: 'codex',
      claudeSessionId: session.threadId ?? '',
      cwd: session.cwd,
      resumed: session.resumed,
      kind: session.kind,
      terminalId: session.terminalId,
    };
  }

  private pushSynthetic(session: CodexSession, event: ClaudeStreamEvent): void {
    this.recordAndEmit(session, event);
  }

  private recordAndEmit(session: CodexSession, raw: ClaudeStreamEvent): void {
    this.record(session, raw, { emit: true });
  }

  private record(session: CodexSession, raw: ClaudeStreamEvent, options: { emit: boolean }): void {
    const event: ClaudeStreamEvent = { ...raw, runhqSeq: session.nextSeq++, runhqAt: Date.now() };
    const buffered = boundReplayedImages(truncateReplayedContent(event));
    const size = JSON.stringify(buffered).length;
    // A reply's preview (its deltas) is kept only until the reply itself is
    // filed: a viewer connecting mid-reply needs it, one connecting after
    // reads the same screen from the message alone.
    if (endsStreamPreview(buffered)) this.evictStreamPreview(session);
    session.eventLog.push(buffered);
    session.eventLogBytes += size;
    let trimmed = false;
    while (session.eventLogBytes > this.maxEventLogBytes && session.eventLog.length > 1) {
      const dropped = session.eventLog.shift();
      if (dropped) session.eventLogBytes -= JSON.stringify(dropped).length;
      trimmed = true;
    }
    if (trimmed && session.eventLog[0]?.type !== 'runhq:trimmed') {
      session.eventLog.unshift({ type: 'runhq:trimmed' });
    }
    // Emitted only for a session still held: a closed one has no viewers.
    if (options.emit && (this.sessions.get(session.id) === session || raw.type === 'runhq:exited')) {
      this.emit('event', session.id, event);
    }
  }

  private evictStreamPreview(session: CodexSession): void {
    const kept: ClaudeStreamEvent[] = [];
    for (const event of session.eventLog) {
      if (isStreamPreviewEvent(event)) session.eventLogBytes -= JSON.stringify(event).length;
      else kept.push(event);
    }
    if (kept.length !== session.eventLog.length) session.eventLog = kept;
  }

  private toInfo(s: CodexSession): CodexSessionInfo {
    return {
      id: s.id,
      agentId: s.agentId,
      cwd: s.cwd,
      label: s.label,
      claudeSessionId: s.threadId ?? '',
      threadId: s.threadId,
      resumed: s.resumed,
      kind: s.kind,
      terminalId: s.terminalId,
      createdAt: s.createdAt,
      lastActivityAt: s.lastActivityAt,
      exited: s.exited,
      launchEffort: null,
      coder: 'codex',
      jobId: s.jobId,
      hasConversation: s.threadId !== null || s.turnsAccepted > 0,
      liveFromSeq: s.liveFromSeq,
    };
  }
}
