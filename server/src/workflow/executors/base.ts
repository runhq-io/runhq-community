import type { WorkflowEdge, WorkflowEvent, WorkflowNode, WorkflowNodeType } from '@runhq/server-protocol';
import type { RunState } from '../runState.js';
import type { Redactor } from '../redactor.js';
import type { AgentMemoryStore } from '../agentMemoryStore.js';

/**
 * Per-run counters used by the `modify_workflow` tool to enforce the per-run
 * caps (`MAX_MODIFY_CALLS_PER_RUN`, `MAX_AGENT_ADDED_NODES_PER_RUN`,
 * `MAX_CONFIRMATION_PROMPTS_PER_RUN`). State lives on the engine keyed by
 * `runId` so the counters survive across agent-node boundaries within a
 * single run — `ServerToolExecutor` instances are per-agent-node, so the
 * counters cannot live there without resetting at every node hop.
 */
export interface ModifyVisits {
  addNodeCount: number;
  callCount: number;
  confirmationPromptCount: number;
  /**
   * Length of the CURRENT streak of consecutive non-applied
   * `modify_workflow` rejections in this run. Incremented on every genuine
   * non-progress rejection; reset to 0 on any successful apply OR on an
   * `awaitingDecision` pause. Drives the `MAX_CONSECUTIVE_FAILED_MODIFY`
   * hard stop-and-ask in `handleModifyWorkflow`.
   */
  consecutiveFailedModify: number;
}

/**
 * An entry in the per-run pending-approval map. Issued by `handleModifyWorkflow`
 * when a destructive batch requires user confirmation; consumed on the second
 * call when the agent echoes back the token with the same ops.
 *
 * Stored on the engine (not on an individual executor instance) so the token
 * remains valid if a different executor instance completes the two-call dance
 * within the same run.
 */
export interface PendingApproval {
  opsHash: string;
  /** null for template-mode approvals (no job context). */
  jobId: string | null;
  runId: string;
}

/**
 * Minimal structural interface for the WorkflowEngine methods that executors
 * and adapters may call. Using a structural type here (rather than importing
 * the concrete `WorkflowEngine` class) keeps `base.ts` a leaf with no upstream
 * imports — `engine.ts` already imports `ExecutionContext` from `base.ts`, so
 * a direct back-import would create a circular reference. Any object that
 * satisfies this shape (including `WorkflowEngine`) is assignable to this type.
 *
 * Covers all call sites:
 *   - `ServerToolExecutor`: `getActiveLoop`, `emitWorkflowEvent`,
 *     `getModifyVisits`, `bumpModifyVisits`
 *   - `agentRunnerAdapter`: `registerActiveLoop`, `deregisterActiveLoop`
 */
export interface WorkflowEngineRef {
  /** Register an active-loop handle so tools can call awaitNextUserMessage. */
  registerActiveLoop(jobId: string, handle: { append(message: string): void; awaitNextUserMessage?(jobId: string): Promise<string> }): void;
  /** Deregister the active-loop handle when the loop exits. */
  deregisterActiveLoop(jobId: string): void;
  /** Look up the active-loop handle for a given job. */
  getActiveLoop(jobId: string): { append(message: string): void; awaitNextUserMessage?(jobId: string): Promise<string> } | undefined;
  /** Publish a WorkflowEvent through the engine's event bus. */
  emitWorkflowEvent(event: WorkflowEvent): void;
  /**
   * Return the live job-fork workflow definition for the given job — used by
   * AgentNodeExecutor to inspect `flags.allowAgentModification` at run time
   * so the graph tool category can be gated without an engine import cycle.
   * Optional: older test stubs that don't supply it return undefined and the
   * executor treats the flag as absent (defaults to allow).
   */
  getJobDefinition?(jobId: string): { flags?: { allowAgentModification?: boolean } } | undefined;
  /**
   * Project the live run state (per-node status + per-edge taken-marker) for
   * the given run. Used by `AgentNodeExecutor` to render the loop-start
   * `<workflow_topology>` block with status badges. Returns `undefined` when
   * the engine was constructed without a `runEventsStore` (test fixtures /
   * minimal bootstraps) — callers must fall back to status-less rendering
   * rather than synthesise fake state.
   */
  getRunState?(jobId: string, runId: string): RunState | undefined;
  /**
   * Read the per-run `modify_workflow` counters. Returns `undefined` when no
   * counters have been initialised for the given runId (e.g. test stubs that
   * never call `executeSteps`) — `ServerToolExecutor` falls back to a fresh
   * zero-counter object in that case, which keeps test fixtures simple at the
   * cost of not enforcing caps in headless contexts.
   */
  getModifyVisits?(runId: string): ModifyVisits | undefined;
  /**
   * Increment a per-run `modify_workflow` counter. Called by
   * `ServerToolExecutor` after a successful apply (`callCount`,
   * `addNodeCount`) and when a confirmation prompt is posted
   * (`confirmationPromptCount`). No-op when the engine doesn't recognise the
   * runId (test stubs / cleared state).
   */
  bumpModifyVisits?(runId: string, field: keyof ModifyVisits, delta: number): void;

  /**
   * Look up a pending-approval entry by token. Returns `undefined` when the
   * token is unknown (consumed, expired, or never issued). Optional so test
   * stubs that don't exercise the destructive-op flow don't need to implement
   * it — the handler treats `undefined` as "no token exists" (same result as
   * a local `Map` miss).
   */
  getPendingApproval?(token: string): PendingApproval | undefined;

  /**
   * Persist a pending-approval entry. Called when the confirmation prompt is
   * issued (first call of the destructive two-call dance). Optional — test
   * stubs that don't verify the approval flow can omit it; the handler falls
   * back to a local Map when the engine doesn't supply this method.
   */
  setPendingApproval?(token: string, entry: PendingApproval): void;

  /**
   * Remove a pending-approval entry (one-shot: consumed on the second call).
   * Optional — no-op when the engine doesn't supply it.
   */
  deletePendingApproval?(token: string): void;
}

export interface ExecutionContext {
  runId: string;
  jobId: string;
  /**
   * AgentEntity ID — used for entity-level lookups (workflow definitions,
   * task assignments). Null for QuickTask jobs whose channel + forked
   * workflow are their only persistent state.
   */
  agentId: string | null;
  /**
   * Channel ID for the agent's chat surface. Used by executors that need to
   * scope side effects (terminal sessions, file sandbox) to
   * the runtime ID the chat UI subscribes to. Falls back to agentId when
   * the job has no backing channel — workflow runs without a chat surface
   * (cron/webhook ephemeral jobs) accept side effects keyed by entity ID.
   */
  channelId?: string;
  authToken?: string;
  ctx: Record<string, unknown>;
  signal: AbortSignal;
  emit: (chunk: string) => void;
  /**
   * Emit a tool execution event to the run drawer. Used by Agent nodes to
   * surface live tool calls (e.g. `task_status`, `terminal_run`) so users
   * can watch the agent's actions step by step. The engine attaches `runId`
   * and `nodeId` automatically; the executor only supplies the tool-call
   * specifics. Optional — engine wires it in `step.execute`; pre-existing
   * non-Agent executors that never emit tool events can ignore it.
   */
  emitToolEvent?: (event: {
    phase: 'start' | 'end';
    toolName: string;
    toolUseId?: string;
    payload?: unknown;
  }) => void;
  /**
   * Publish an arbitrary WorkflowEvent variant through the engine's event
   * bus. Used by executors that need to surface variant-specific signals
   * (e.g. Terminal/HTTP `workflow.executor.stderr`, Agent
   * `workflow.agent.thought`) which the generic stdout `emit` cannot
   * express. The engine attaches `jobId` automatically before publication;
   * the executor is responsible for `runId`, `nodeId`, and the variant's
   * payload. Optional — older executors that only emit stdout/tool events
   * can ignore it.
   */
  emitEvent?: (event: WorkflowEvent) => void;
  /**
   * Returns the live outgoing edges for the given node id, read from the
   * current job-workflow definition. Used by RouterNodeExecutor to enumerate
   * candidate paths at decision time.
   */
  getOutgoingEdges: (nodeId: string) => WorkflowEdge[];
  /**
   * The workflow engine that is running this execution. Threaded here so
   * executors (and the tool loop they launch) can call back into the engine —
   * e.g. to register an active-loop handle or emit workflow events. Optional
   * to keep older test fixtures that don't supply it working without changes.
   */
  engine?: WorkflowEngineRef;

  /**
   * Per-run secret redactor. Registered by the engine at run-start time.
   * Executors that surface project Secret Variables (terminal, HTTP, chat) register the raw secret values here as a side-effect; the engine then
   * calls `redactor.redactDeep` on every secret-bearing event before it is
   * published to the event bus.
   *
   * Optional for back-compat with pre-existing test fixtures that construct
   * `ExecutionContext` directly without a redactor. Executors that register
   * secrets must check that `redactor` is present — in production the engine
   * always supplies it; in tests the executor fixture should construct
   * `new Redactor()` inline.
   */
  redactor?: Redactor;

  /**
   * Project-scoped Secret Variables for this run, as a flat { NAME: value } map.
   * Resolved once by the engine at run-start from the project's `.env`, with
   * every value registered with `redactor`. Exposed to executors for env
   * injection (terminal) and the chat `read_secret` tool. Executors that need
   * `{{secret.NAME}}` templating build a LOCAL `{ ...ctx, secret: exec.secrets }`
   * context at resolve time — secrets are deliberately NOT written onto `ctx`,
   * which is persisted to SQLite (run-step input, checkpoints).
   * Optional for back-compat with test fixtures that construct ExecutionContext
   * directly; the engine always supplies it (possibly empty).
   */
  secrets?: Record<string, string>;

  /**
   * Cross-run agent memory store. Set by the engine when the run has an
   * agentId. Used by agentic executors (via buildAgenticRunArgs → memory_*
   * tools) and by deterministic executors that merge a `memory:` read proxy
   * into their LOCAL template context at resolve time (like `secret:`). Like
   * secrets, memory is deliberately NOT written onto `ctx`. Optional for
   * back-compat with test fixtures.
   */
  memory?: AgentMemoryStore;
}

export interface NodeExecutor<N extends WorkflowNode = WorkflowNode> {
  type: N['type'];
  execute(node: N, exec: ExecutionContext): Promise<unknown>;
}

export class NodeExecutorRegistry {
  private map = new Map<WorkflowNodeType, NodeExecutor>();

  register<N extends WorkflowNode>(executor: NodeExecutor<N>): void {
    this.map.set(executor.type, executor as NodeExecutor);
  }

  get(type: WorkflowNodeType): NodeExecutor {
    const e = this.map.get(type);
    if (!e) throw new Error(`no executor registered for node type "${type}"`);
    return e;
  }

  has(type: WorkflowNodeType): boolean {
    return this.map.has(type);
  }
}
