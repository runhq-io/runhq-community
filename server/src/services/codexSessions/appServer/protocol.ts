/**
 * The slice of Codex's `app-server` protocol the chat driver speaks.
 *
 * `codex app-server` is the JSON-RPC server Codex's own TUI and desktop app
 * drive: one process, newline-delimited JSON over stdio, requests both ways.
 * The authoritative schema is the CLI's own
 * (`codex app-server generate-ts --experimental --out <dir>`); these types are
 * that schema's shapes for the methods used here, read from codex-cli 0.174.0
 * and checked against 0.155.0, the oldest version that has all of them
 * ({@link MIN_CODEX_APP_SERVER_VERSION}). Fields the driver never reads are
 * left out: the wire carries more, and a reader must not assume otherwise.
 *
 * Methods used —
 *   client → server: initialize, thread/start, thread/resume, thread/fork,
 *     thread/revert, thread/unsubscribe, thread/turns/list, turn/start,
 *     turn/interrupt, thread/inject_items, thread/goal/get|set|clear,
 *     thread/backgroundTerminals/list|terminate, account/rateLimits/read
 *   server → client requests: item/commandExecution/requestApproval,
 *     item/fileChange/requestApproval, item/tool/requestUserInput,
 *     item/permissions/requestApproval, mcpServer/elicitation/request
 *   notifications read: thread/started, turn/started, turn/completed,
 *     item/started, item/completed, item/agentMessage/delta,
 *     item/commandExecution/outputDelta, turn/plan/updated, error,
 *     serverRequest/resolved, thread/tokenUsage/updated,
 *     account/rateLimits/updated, thread/goal/updated, thread/goal/cleared,
 *     thread/reverted
 */

/**
 * The oldest codex the driver runs on. `thread/revert` and `thread/fork`'s
 * `lastTurnId` first appear in 0.155.0 (0.140.0 has neither); everything else
 * used here is older. A workspace boot updates a codex below this
 * (`server/ensure-codex.sh`, MIN_VERSION there — one number, held together
 * by src/scripts/ensureCodex.test.ts).
 */
export const MIN_CODEX_APP_SERVER_VERSION = '0.155.0';

export type CodexSandboxPolicyMode = 'read-only' | 'workspace-write' | 'danger-full-access';

/** When codex asks before acting. `never` is what `codex exec` ran with: nothing is ever asked. */
export type CodexApprovalPolicy = 'untrusted' | 'on-request' | 'never';

export const CODEX_APPROVAL_POLICIES: readonly CodexApprovalPolicy[] = ['untrusted', 'on-request', 'never'];

export function isCodexApprovalPolicy(value: unknown): value is CodexApprovalPolicy {
  return typeof value === 'string' && (CODEX_APPROVAL_POLICIES as readonly string[]).includes(value);
}

export type CodexUserInput =
  | { type: 'text'; text: string; text_elements: [] }
  | { type: 'localImage'; path: string };

export interface CodexThread {
  id: string;
  /** The rollout file. Changes when the thread is reverted (a new revision file). */
  path: string | null;
  forkedFromId?: string | null;
  cwd?: string;
}

export interface CodexThreadOpened {
  thread: CodexThread;
  model: string;
  /** The model provider the opened thread runs on — for a resumed one, the provider it was created on. */
  modelProvider?: string;
  reasoningEffort: string | null;
}

export type CodexTurnStatus = 'completed' | 'interrupted' | 'failed' | 'inProgress';

/** `codexErrorInfo`: a bare tag, or one tag keyed over its detail (`{ httpConnectionFailed: { httpStatusCode } }`). */
export type CodexErrorInfo = string | Record<string, { httpStatusCode?: number | null } | null | undefined>;

export interface CodexTurnError {
  message: string;
  codexErrorInfo?: CodexErrorInfo | null;
  additionalDetails?: string | null;
}

export interface CodexTurn {
  id: string;
  status: CodexTurnStatus;
  error?: CodexTurnError | null;
  items?: CodexThreadItem[];
  startedAt?: number | null;
  completedAt?: number | null;
}

/** A thread item; everything past `id`/`type` depends on the type. */
export interface CodexThreadItem {
  id: string;
  type: string;
  [key: string]: unknown;
}

/**
 * A reply as a raw Responses API item — the form `thread/inject_items` takes
 * (appended to the thread's model-visible history, and filed in its rollout
 * as a `response_item`; both checked on 0.155.0 and 0.174.0). Filed under the
 * item id codex streamed it as, so the rollout names it as the live view did.
 */
export function codexAssistantMessageItem(id: string, text: string): Record<string, unknown> {
  return { type: 'message', role: 'assistant', id, content: [{ type: 'output_text', text }] };
}

export interface CodexFileUpdateChange {
  path: string;
  kind: { type: 'add' | 'delete' | 'update'; move_path?: string | null };
  diff: string;
}

export type CodexPlanStepStatus = 'pending' | 'inProgress' | 'completed';

export interface CodexPlanStep {
  step: string;
  status: CodexPlanStepStatus;
}

export interface CodexTokenUsageBreakdown {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

export interface CodexThreadTokenUsage {
  total: CodexTokenUsageBreakdown;
  last: CodexTokenUsageBreakdown;
  modelContextWindow: number | null;
}

export interface CodexRateLimitWindow {
  usedPercent: number;
  windowDurationMins: number | null;
  /** Epoch seconds. */
  resetsAt: number | null;
}

export interface CodexRateLimitSnapshot {
  limitId: string | null;
  primary: CodexRateLimitWindow | null;
  secondary: CodexRateLimitWindow | null;
  planType?: string | null;
  rateLimitReachedType?: string | null;
}

export type CodexGoalStatus = 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete';

export interface CodexThreadGoal {
  threadId: string;
  objective: string;
  status: CodexGoalStatus;
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
}

export interface CodexBackgroundTerminal {
  itemId: string;
  processId: string;
  command: string;
  cwd: string;
}

export type CodexCommandApprovalDecision =
  | 'accept'
  | 'acceptForSession'
  | 'decline'
  | 'cancel'
  | { acceptWithExecpolicyAmendment: { execpolicy_amendment: string[] } }
  | { applyNetworkPolicyAmendment: { network_policy_amendment: unknown } };

export interface CodexCommandApprovalParams {
  kind?: 'command' | 'humanCommand' | 'writeStdin';
  threadId: string;
  turnId: string;
  itemId: string;
  /** Set when several approvals belong to one item (a subcommand, input to a terminal). */
  approvalId?: string | null;
  reason?: string | null;
  command?: string | null;
  cwd?: string | null;
  proposedExecpolicyAmendment?: string[] | null;
  availableDecisions?: CodexCommandApprovalDecision[] | null;
}

export interface CodexFileChangeApprovalParams {
  threadId: string;
  turnId: string;
  itemId: string;
  reason?: string | null;
  grantRoot?: string | null;
}

export interface CodexUserInputQuestion {
  id: string;
  header: string;
  question: string;
  isOther: boolean;
  isSecret: boolean;
  options: Array<{ label: string; description: string }> | null;
}

export interface CodexUserInputParams {
  threadId: string;
  turnId: string;
  itemId: string;
  questions: CodexUserInputQuestion[];
}

/** `a.b.c` versions compared numerically; anything unparseable is older than everything. */
export function compareCodexVersions(a: string, b: string): number {
  const parts = (v: string) => /^(\d+)\.(\d+)\.(\d+)/.exec(v)?.slice(1).map(Number) ?? [-1, -1, -1];
  const [pa, pb] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

/**
 * The CLI's version, from `initialize`'s `userAgent`
 * (`<client name>/<cli version> (<os>) …`). Null when it does not say.
 */
export function codexVersionFromUserAgent(userAgent: unknown): string | null {
  if (typeof userAgent !== 'string') return null;
  return /^[^/\s]+\/(\d+\.\d+\.\d+[^\s]*)/.exec(userAgent)?.[1] ?? null;
}

/**
 * Was this turn refused for want of a working login? Codex says so in
 * `codexErrorInfo`: the `unauthorized` tag, or an upstream HTTP 401 on
 * whichever transport failed (`httpConnectionFailed`,
 * `responseStreamDisconnected`, …) — read from 0.174.0 with no login and with
 * a revoked key.
 */
export function isCodexAuthError(error: CodexTurnError | null | undefined): boolean {
  const info = error?.codexErrorInfo;
  if (!info) return false;
  if (typeof info === 'string') return info === 'unauthorized';
  return Object.values(info).some((detail) => detail?.httpStatusCode === 401);
}

/**
 * Was this turn refused for a usage limit? Codex tags it `usageLimitExceeded`
 * — read from 0.174.0 with a custom provider answering 429
 * `usage_limit_reached` (the RunHQ pool's ChatGPT accounts all at capacity).
 * It carries no reset time; its message names one in the process's timezone.
 */
export function isCodexUsageLimitError(error: CodexTurnError | null | undefined): boolean {
  const info = error?.codexErrorInfo;
  if (!info) return false;
  return typeof info === 'string' ? info === 'usageLimitExceeded' : 'usageLimitExceeded' in info;
}
