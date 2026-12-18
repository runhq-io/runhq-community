/** Operator turn lifecycle phases (D10). M5 ships understand/execute/report; verify is M6; plan is M8 (D17). */
export type OperatorPhase =
  | 'understand'
  | 'plan'                 // M8 D17 — non-trivial turns must call `set_plan` here before any state mutation
  | 'execute'
  | 'verify'               // M6 — auto-injected after a successful patch application
  | 'report'
  | 'awaiting_user'        // M8 (ask_user)
  | 'awaiting_approval'    // M6 (approval gate)
  | 'completed'
  | 'failed'
  | 'cancelled';

export type OperatorTurnStatus =
  | 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

/** Metadata key written on system messages emitted by phase transitions. */
export interface OperatorPhaseMessageMetadata {
  operatorPhase: {
    turnId: string;
    phase: OperatorPhase;
    occurredAt: number;
  };
}

/** Metadata key for the (single) collapsible thinking block per turn (D21). */
export interface OperatorThinkingMessageMetadata {
  operatorThinking: {
    turnId: string;
    totalTokens: number;
  };
}

/**
 * Metadata key written on the per-tool-call activity message the streaming
 * loop posts while the operator works. One message is posted the moment a
 * tool is dispatched (`status: 'running'`) and patched in place once the
 * dispatch resolves (`status: 'ok' | 'error'`), so the user can watch each
 * step — `graph_inspect`, `propose_graph_patch`, `graph_validate`, … —
 * instead of staring at a silent gap between the phase header and the final
 * answer.
 *
 * The `toolName` / `toolInput` / `toolResult` fields deliberately mirror the
 * legacy agent-chat tool-message shape so the existing collapsible tool-line
 * renderer surfaces operator tool calls with no new client component.
 *
 * These messages are presentational only: the context builder excludes them
 * from the model's reconstructed cross-turn history (the in-turn `tool_use` /
 * `tool_result` blocks already carry that information to the model).
 */
export interface OperatorToolMessageMetadata {
  operatorTool: {
    turnId: string;
    /** Anthropic tool_use block id this activity line tracks. */
    toolUseId: string;
    status: 'running' | 'ok' | 'error';
  };
  toolName: string;
  toolInput?: Record<string, unknown>;
  toolResult?: {
    success: boolean;
    /** Bounded, human-readable rendering of the tool's payload. */
    output?: string;
    error?: string;
    summary?: string;
  };
}

/**
 * MCP-shaped tool definition exposed to the model and to introspection.
 * Spec D18: name, description, JSON Schema input. M5 ships the read-only catalog.
 */
export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
  /** Hint to the SDK / UI; unrelated to streaming the assistant text. */
  streaming?: boolean;
}

export type ToolResult =
  | { ok: true; result: unknown }
  | { ok: false; error: string; details?: unknown };

/** Image content block accepted on user input (D22). */
export interface MultimodalImageInput {
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  base64: string;
}
export interface MultimodalUserInput {
  text: string;
  images?: MultimodalImageInput[];
}

/**
 * Compact summary row returned by the read-only run inspection tools
 * (`run_history`, `run_inspect`). Mirrors the persisted `WorkflowRun` shape
 * but flattens to the fields useful for Operator reasoning + UI rendering.
 */
export interface RunSummary {
  id: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  /** Trigger kind (e.g. 'job-started', 'cron', 'webhook'). */
  triggerKind: string;
  startedAt: number;
  endedAt?: number;
  /** Convenience: `endedAt - startedAt` when the run is terminal. */
  durationMs?: number;
  /** Set when status === 'failed' to point at the failing node. */
  errorNodeId?: string;
}

/**
 * Result of `run_inspect`. The `events` window is bounded by `eventLimit`
 * starting at `eventOffset` (forward, ASC by seq); `eventTotal` and
 * `hasMore` let callers page without re-counting.
 */
export interface RunInspectResult {
  run: RunSummary;
  events: Array<{
    seq: number;
    type: string;
    nodeId: string | null;
    payload: unknown;
    occurredAt: number;
  }>;
  eventOffset: number;
  eventLimit: number;
  eventTotal: number;
  hasMore: boolean;
}

/* ------------------------------------------------------------------ */
/* M8 cooperation primitives: plans, user questions, summaries        */
/* ------------------------------------------------------------------ */

/**
 * A single step inside an OperatorPlan. Step ids are stable for the lifetime
 * of the plan (used by `plan_update` to target specific entries).
 */
export interface OperatorPlanStep {
  id: string;
  description: string;
  status: 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';
  /** Free-form note attached when the step is completed/skipped/failed. */
  evidence?: string;
}

/**
 * A persistent plan posted by Operator into a channel. The `messageId`
 * points at the chat message that renders the plan card, so subsequent
 * `plan_update` calls can edit it in place.
 */
export interface OperatorPlan {
  id: string;
  turnId: string;
  channelId: string;
  goal: string;
  steps: OperatorPlanStep[];
  messageId: string;
  /** ISO-8601 timestamps. */
  createdAt: string;
  updatedAt: string;
}

/**
 * A question Operator has asked the user. While `status === 'pending'` the
 * owning turn is parked in the `awaiting_user` phase (D10) and the turn
 * lock is held on `pendingToolUseId`.
 */
export interface OperatorUserQuestion {
  id: string;
  turnId: string;
  channelId: string;
  question: string;
  /** Optional multiple-choice options. Free-text when omitted. */
  options?: string[];
  multiselect: boolean;
  /** Reserved — V1 questions always block the turn. */
  blocking: boolean;
  /** Chat message id of the rendered question card. */
  cardMessageId: string;
  status: 'pending' | 'answered' | 'expired';
  /** Populated when `status === 'answered'`. */
  answer?: string | string[] | null;
  /** ISO-8601 timestamps. */
  createdAt: string;
  resolvedAt?: string;
  expiresAt: string;
}

/**
 * A rolled-up summary of older channel history. Newer summaries supersede
 * older ones via `supersededBy`; the chat message at `messageId` renders
 * the active summary card.
 */
export interface OperatorSummary {
  id: string;
  channelId: string;
  messageId: string;
  /** Highest chat-message seq covered by this summary (inclusive). */
  coversUntilSeq: number;
  summaryText: string;
  /** ISO-8601 timestamp. */
  generatedAt: string;
  /** Id of a newer summary that replaces this one, when present. */
  supersededBy?: string;
  /** True when a user has manually edited the summary text. */
  editedByUser: boolean;
}

/**
 * Result of `run_inspect_node`: the executor step row plus all events
 * scoped to that node (small enough to return un-paged).
 */
export interface RunInspectNodeResult {
  step: {
    id: string;
    nodeId: string;
    status: string;
    startedAt: number;
    endedAt: number | null;
    output: unknown;
    error: string | null;
  } | null;
  events: Array<{
    seq: number;
    type: string;
    payload: unknown;
    occurredAt: number;
  }>;
}
