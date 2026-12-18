/**
 * AgentRun — public types
 *
 * One agent-loop entry point for every surface in RunHQ (chat, workflow tool
 * nodes, scheduled runs, webhook runs, template-editor). Surfaces differ only in:
 *
 *   1. The prompt layers composed in (capabilities, clarification policy,
 *      workflow topology, route policy, ...).
 *   2. The tool policy applied to the universal ServerToolExecutor registry.
 *   3. The subscribers attached to the unified event stream.
 */

import type { Tool, ToolResult, Message } from '@runhq/server-runtime';
import type { AgentLike } from '../services/agentLoopFactory.js';
import type { AgentChatPoster } from '../workflow/claudeTypes.js';
import type { WorkflowEngineRef } from '../workflow/executors/base.js';
import type { WorkflowEventBus } from '../workflow/eventBus.js';
import type { WorkflowEdge } from '@runhq/server-protocol';
import type { ActiveLoopHandle } from '../workflow/engine.js';
import type { WorkflowEditTarget } from '../workflow/editTarget.js';

/**
 * A surface-scoped tool definition with its dispatch handler. The schema is
 * what the LLM sees in its tool list; the handle is what runs when the LLM
 * calls it. Both must be present — a schema without a handler raises
 * "Unknown tool" at execution; a handler without a schema is invisible.
 */
export interface AdditionalTool {
  definition: Tool;
  handle: (input: Record<string, unknown>) => Promise<ToolResult>;
}

export type AgentRunSurface = 'chat' | 'workflow-node' | 'scheduled' | 'webhook' | 'template-editor';

export type AgentRunState = 'running' | 'awaiting_user' | 'error' | 'complete';

/**
 * Compositional prompt layers. Each is optional; the renderer drops null/empty
 * layers so callers can ignore the ones their surface doesn't need.
 *
 * The legacy 7-layer base prompt (server default, identity, context.md,
 * todo.md, assigned tasks, job-status guidance, step instructions) is
 * produced by `composeAgentSystemPrompt` and remains unchanged — these are
 * the *additional* layers AgentRun composes on top.
 */
export interface PromptLayers {
  /** High-level objective (from the job's task description). */
  mainObjective?: string;
  /**
   * Design-time environment grounding (template-editor surface): the job's
   * project name + folder and the EXISTING Secret Variable names, so the
   * design agent reuses real paths/names instead of inventing them. See
   * `workflow/designContext.ts` for the rationale and renderer.
   */
  environmentContext?: string;
  /** Outgoing edges + node purpose for workflow-node surfaces. */
  workflowTopology?: string;
  /** Per-node "instructions" field (workflow-node surfaces). */
  stepInstructions?: string;
  /** Explicit list of available + NOT-available tools (Phase 3). */
  capabilities?: string;
  /** When-to-call-ask_user policy (Phase 3). */
  clarificationPolicy?: string;
  /** Don't-fabricate-facts policy (Phase 3). */
  groundingPolicy?: string;
  /** How to call route() for workflow-node surfaces (Phase 2). */
  routePolicy?: string;
  /**
   * When to call modify_workflow to evolve the graph from a single
   * thinking-node into a multi-step pipeline (cron trigger → generator →
   * poster, deterministic-fork branches, etc.). Without this, the agent
   * has access to modify_workflow but no instruction on WHEN to reach
   * for it — and tends to do all the work inline rather than evolving
   * the graph.
   */
  graphEvolutionPolicy?: string;
  /**
   * How to respond to engine-injected `[REFLECTION:*]` / `[BAD_ROUTE]`
   * signals (stall, repeated tool failure, invalid route). Gated on the
   * same predicate as graphEvolutionPolicy (modify_workflow available) —
   * reflection guidance is only actionable when the agent can actually
   * change the graph / route in response.
   */
  reflectionPolicy?: string;
}

/**
 * Whitelist or blacklist filter over the universal ServerToolExecutor tool
 * registry. When neither is set, all tools the agent has access to are exposed.
 */
export interface ToolPolicy {
  /** Tool names to include. When set, only these names are exposed. */
  include?: readonly string[];
  /** Tool names to exclude. Applied after include. */
  exclude?: readonly string[];
}

/**
 * Optional hooks for surfaces that need to observe the run. The event stream
 * on the returned handle is the primary subscription surface — these hooks
 * exist for surfaces that interact with services outside the event system
 * (the live chat channel, the workflow engine's active-loop map, …).
 */
export interface AgentRunHooks {
  /** Posts assistant text + status notices to the job's backing chat channel. */
  chatPoster?: AgentChatPoster;
  /** Workflow engine event bus for run-drawer telemetry. */
  eventBus?: WorkflowEventBus;
  /**
   * Registers an active-loop handle with the workflow engine for the duration
   * of the run. Enables mid-run user-message injection and destructive-op
   * confirmation gates.
   */
  activeLoopRegistrar?: {
    register(handle: ActiveLoopHandle): void;
    deregister(): void;
  };
}

/**
 * Resource caps. Hit-cap behaviour is surface-specific and surfaces as a
 * `terminal.failure` event.
 */
export interface AgentRunCaps {
  /** Maximum loop iterations. Falls through to the agentLoopFactory default (100). */
  maxTurns?: number;
}

/**
 * Trigger payload — what kicked off this run. Shape is intentionally `unknown`;
 * the surface-specific composer turns it into a user message. Examples:
 *   - chat:           `{ message: string }`
 *   - workflow-node:  `{ startedAt: string }` (job-started) or webhook body
 *   - scheduled:      `{ fireTime: string }`
 *   - webhook:        the raw HTTP body
 */
export type AgentRunTrigger = unknown;

export interface AgentRunStartOptions {
  surface: AgentRunSurface;

  /** The agent's runtime identity (channel-scoped for workflow runs). */
  agent: AgentLike;

  /** Per-execution job id. Required for job/workflow/scheduled/webhook surfaces; omitted for template-editor. */
  jobId?: string;

  /**
   * Workflow edit target for modify_workflow dispatch. When omitted, defaults
   * are derived from jobId/agentEntityId. Required for `template-editor` surface.
   */
  target?: WorkflowEditTarget;

  /** Stable workspace task id, threaded for usage attribution. */
  taskId?: string;
  taskLabel?: string;

  /** Backing chat channel ID (when present). */
  channelId?: string;

  /** Per-call auth token for ClaudeApiService. */
  authToken?: string;

  /**
   * AgentEntity ID, used to match assigned tasks. Workflow path passes
   * channel ID as `agent.id` (for tool-execution scope) but tasks live under
   * entity ID, hence the separate field.
   */
  agentEntityId?: string;

  /** Surface-independent prompt layers. */
  promptLayers?: PromptLayers;

  /** Tool filter over the universal registry. */
  toolPolicy?: ToolPolicy;

  /**
   * Existing Secret Variable NAMES for the run's project — forwarded through
   * createAgentLoop to ServerToolExecutor so `modify_workflow` can warn about
   * referenced secrets that don't exist. Names only, never values.
   */
  listSecretNames?: () => readonly string[];

  /**
   * Workflow-node surface only: outgoing edges. Drives the dynamic `route()`
   * tool the agent uses to advance the workflow.
   */
  outgoingEdges?: readonly WorkflowEdge[];

  /**
   * Surface-scoped tools beyond the universal registry — typically node-local
   * tools that pre-bind context the agent shouldn't have to supply
   * (terminalId, sandbox root, ...). Each entry provides a schema (for the
   * LLM) and a handle (for the executor). The dynamic `route(edgeId)` tool
   * for workflow-node surfaces is built and injected internally — callers do
   * not need to provide it.
   */
  additionalTools?: readonly AdditionalTool[];

  /**
   * Prior conversation messages, in chronological order, to seed `this.messages`
   * before the current turn's user message is appended.
   *
   * Without this, each new `startAgentRun` is amnesiac: the model has no
   * record of past turns and answers "do you remember the old messages?" with
   * "no, each job starts fresh" — even though the platform retained them.
   * The chat-driven surfaces in `AgentConversationService` populate this from
   * the channel store the UI persists into (chat-channel store for `['chat']`
   * channels, agent-conversation store for job-backing `['agent']` channels).
   *
   * Must NOT include the just-delivered user message for this turn — that is
   * supplied via `userMessage` and re-appended by `loop.start`. Omitted on
   * the first turn / fresh seed.
   */
  existingMessages?: readonly Message[];

  /** Trigger payload — turned into the user message by the surface composer. */
  trigger: AgentRunTrigger;

  /** Template context (ctx.$job, ctx.nodes, …) for trigger composition. */
  ctx?: Record<string, unknown>;

  hooks?: AgentRunHooks;

  caps?: AgentRunCaps;

  signal: AbortSignal;

  /** Workflow run ID — threaded to ServerToolExecutor (modify_workflow). */
  runId?: string;

  /** Workflow node ID currently executing. */
  currentNodeId?: string;

  /** WorkflowEngine reference — forwarded to ServerToolExecutor tools. */
  engine?: WorkflowEngineRef;

  /**
   * Typed destructive-op approval store — forwarded to ServerToolExecutor so
   * `modify_workflow` can gate destructive batches on an explicit
   * approve/reject decision. Optional: falls back to legacy free-text await.
   */
  approvalStore?: import('../workflow/destructiveOpApproval.js').PendingApprovalStore;
}

/**
 * Structured tool result envelope. Replaces the boolean+string `is_error`
 * pattern with a discriminated union so subscribers can render success and
 * failure consistently and the agent can read structured error codes.
 */
export type ToolEndEvent =
  | { id: string; name: string; ok: true; output: unknown; latencyMs: number; evidence?: ToolEvidence }
  | { id: string; name: string; ok: false; error: ToolError; latencyMs: number };

export interface ToolError {
  code: string;
  message: string;
  detail?: unknown;
  retryable: boolean;
}

export interface ToolEvidence {
  sources?: readonly string[];
  urls?: readonly string[];
  fileRefs?: readonly string[];
}

/**
 * Clarification request — the agent paused to ask the user a question.
 * Surfaces (chat panel, run drawer) render the question and route the user's
 * reply back through `queueUserMessage`.
 */
export type ClarificationRequest =
  | { kind: 'open'; question: string; reason?: string }
  | { kind: 'choice'; question: string; options: readonly string[]; context?: string; allowCustom: boolean; multiselect?: boolean };

/**
 * Terminal failure — the loop ended in a non-retryable error state. Always
 * posted to chat (see Phase 4). Distinct from a tool failure that the agent
 * recovered from.
 */
export interface TerminalFailure {
  code: string;
  message: string;
  detail?: unknown;
}

/**
 * Typed event map for AgentRunHandle.on(): the contract subscribers depend on.
 */
export interface AgentRunEvents {
  'text.delta': (e: { turn: number; chunk: string }) => void;
  'thinking.delta': (e: { turn: number; chunkSeq: number; chunk: string }) => void;
  'tool.start': (e: { id: string; name: string; input: unknown }) => void;
  'tool.end': (e: ToolEndEvent) => void;
  'clarification.requested': (e: ClarificationRequest) => void;
  'clarification.received': (e: { answer: string }) => void;
  'state.changed': (e: { prev: AgentRunState; next: AgentRunState }) => void;
  'usage.updated': (e: { inputTokens: number; outputTokens: number; costCents?: number }) => void;
  'terminal.failure': (e: TerminalFailure) => void;
  'run.complete': (e: { finalText: string; takenEdgeId?: string }) => void;
}

export interface AgentRunResult {
  finalText: string;
  /** Last assistant-authored text shown to the user, including pre-tool text. */
  lastVisibleText?: string;
  tokensConsumed: number;
  toolCallCount: number;
  failureCount: number;
  /** Workflow-node only: the edge the agent chose, or null at terminal nodes. */
  takenEdgeId?: string | null;
  /**
   * Workflow-node only: the agent's brief justification from `route(edgeId,
   * reason)`. Threaded onto the node output so the engine can explain *why* the
   * workflow advanced in the agent chat. Absent when the agent never called
   * route() (fell back) or called it without a reason.
   */
  routeReason?: string | null;
  /** Workflow-node only: set when the loop fell back instead of routing cleanly. */
  fallback?: 'isDefault' | 'first-edge' | 'turn-cap' | 'terminal-no-edges';
  terminalFailure?: TerminalFailure;
  /**
   * `true` when the run posted assistant text incrementally into chat via
   * `chatPoster` — surfaces that want a backstop-final post should check
   * this before posting again to avoid duplication.
   */
  chatPostedIncrementally: boolean;
}

export interface AgentRunHandle {
  /** Resolves when the run ends (success or terminal failure). */
  result: Promise<AgentRunResult>;
  /**
   * Inject a user message mid-run. Used for clarification replies and any
   * other mid-run conversation injection (modify_workflow confirmation, …).
   */
  queueUserMessage(msg: string): void;
  /** Cancel the run; the internal abort controller fires. */
  abort(): void;
  /** Subscribe to a unified event. Returns an unsubscribe function. */
  on<E extends keyof AgentRunEvents>(event: E, handler: AgentRunEvents[E]): () => void;
}

/**
 * Boot-bound entry point used by surfaces that want to start an agent run
 * without holding a reference to AgentLoopFactoryDeps. wireWorkflowSubsystem
 * (and any other composition root) captures the deps once at construction
 * and exposes this callback to consumers (workflow node executors,
 * scheduled-run dispatcher, webhook handler, ...). All start-time configuration
 * lives on `AgentRunStartOptions` + `userMessage`.
 */
export type AgentRunStarter = (
  opts: AgentRunStartOptions & { userMessage: string },
) => Promise<AgentRunHandle>;
