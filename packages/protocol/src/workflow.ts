// Types for the agent workflow feature.

import type { ModifyOp } from './modifyWorkflow.js';

export type WorkflowNodeType =
  | 'trigger' | 'terminal' | 'http' | 'file' | 'chat' | 'worktree' | 'live-coder' | 'end';

export interface WorkflowProvenance {
  addedBy?: 'human' | 'agent';
  addedInRunId?: string;
}

export interface WorkflowFlags {
  allowAgentModification?: boolean;
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface NodePosition { x: number; y: number }

export type TriggerData =
  | { kind: 'job-started'; label?: string }
  | { kind: 'cron';        schedule: string; timezone?: string }
  | { kind: 'webhook';     secretToken: string }
  | { kind: 'widget-message'; label?: string }
  | { kind: 'chat-message';  label?: string };

export type WorkflowNode =
  | (WorkflowProvenance & { id: string; type: 'trigger';  position: NodePosition; data: TriggerData })
  | (WorkflowProvenance & { id: string; type: 'terminal'; position: NodePosition; data: { command: string; cwd?: string; terminalId?: string; instructions?: string; label?: string; captureOutput?: boolean; secrets?: string[]; liveCoder?: { kind: 'claude' | 'codex'; chatPrompt?: string } } })
  | (WorkflowProvenance & { id: string; type: 'http';     position: NodePosition; data: { method: HttpMethod; url: string; headers?: Record<string,string>; body?: unknown; instructions?: string; label?: string; failOnHttpError?: boolean } })
  | (WorkflowProvenance & { id: string; type: 'file';     position: NodePosition; data: { op: 'read'|'write'|'append'|'delete'|'list'; path: string; content?: string; instructions?: string; label?: string } })
  | (WorkflowProvenance & { id: string; type: 'chat';     position: NodePosition; data: { instructions: string; label?: string } })
  | (WorkflowProvenance & { id: string; type: 'worktree'; position: NodePosition; data: { baseBranch?: string; branchName?: string; label?: string } })
  | (WorkflowProvenance & { id: string; type: 'live-coder'; position: NodePosition; data: { kind: 'claude' | 'codex'; command?: string; terminalId?: string; label?: string } })
  | (WorkflowProvenance & { id: string; type: 'end';      position: NodePosition; data: { label?: string } });

export interface WorkflowEdge extends WorkflowProvenance {
  id: string;
  source: string;
  target: string;
  /**
   * Edge metadata. Router source nodes use `description` (shown to the LLM,
   * supports `{{ $.path }}` interpolation against run ctx) and `isDefault`
   * (the engine falls back here if the LLM returns an invalid path).
   *
   * The legacy `branch` field is retained on the type for one release so
   * stale workflow JSON deserializes; the engine ignores it.
   */
  data?: {
    description?: string;
    isDefault?: boolean;
    condition?: string;
    /** @deprecated remove after stale workflow JSON is purged */
    branch?: 'true' | 'false';
  };
}

export type PatchOp =
  | { kind: 'add_node';      node: WorkflowNode }
  | { kind: 'update_node';   nodeId: string; dataPatch: Record<string, unknown> }
  | { kind: 'remove_node';   nodeId: string }
  | { kind: 'add_edge';      edge: WorkflowEdge }
  | { kind: 'remove_edge';   edgeId: string };

export interface WorkflowPatch {
  baseVersion: number;
  ops: PatchOp[];
}

export type PatchOpClassification = 'additive' | 'destructive';

export interface PatchClassification {
  /** True if any op in the patch is destructive. */
  destructive: boolean;
  /** Per-op classification, parallel array. */
  perOp: PatchOpClassification[];
  /** Human-readable summary used in approval card diff. */
  summary: string;
}

export interface WorkflowDefinition {
  nodes: WorkflowNode[];
  edges: WorkflowEdge[];
  flags?: WorkflowFlags;
}

export interface AgentWorkflow {
  id: string;
  agentId: string;
  version: number;
  definition: WorkflowDefinition;
  createdAt: number;
  updatedAt: number;
}

export interface JobWorkflow {
  id: string;
  jobId: string;
  /** Null when the job has no persistent agent (QuickTask "+ New Agent" path). */
  agentId: string | null;
  definition: WorkflowDefinition;
  forkedFromVersion: number;
  forkedAt: number;
  updatedAt: number;
}

/**
 * What a run of a job's workflow does with the job's coder — the answer
 * `GET /jobs/:jobId/workflow/coder` gives, decided the way the run itself
 * decides it (the same session store, roots and working-directory hint the
 * terminal executor uses), so a Run control labelled on it says what a press
 * will do. Null when the job's graph launches no coder.
 */
export interface JobCoderDisposition {
  kind: 'claude' | 'codex';
  /**
   * True when the run resumes the conversation the coder already holds —
   * `claude --resume` / `codex exec resume` — false when it starts one.
   */
  resumes: boolean;
}

/** How each coder CLI is named to people — one spelling, shared by server and client. */
export const CODER_KIND_LABEL: Record<'claude' | 'codex', string> = { claude: 'Claude Code', codex: 'Codex' };

/**
 * What a coder switch (POST /jobs/:id/coder — Claude Code ⇄ Codex, in place)
 * did. `started` is whether the new coder was set to work as part of the
 * switch: false for a finished or queued job (switched; it starts on the new
 * coder at the next Run / message / dequeue) and when nothing could start.
 * `stopped` names the coders that were running and were stopped for it.
 */
/**
 * The job statuses a coder switch RESTARTS the job from: its coder is (or
 * should be) at work, so the new one is set to work in its place. A finished
 * or queued job is switched without a start (it starts on the new coder at
 * the next Run / message / dequeue). Shared with the client so the confirm
 * dialog promises exactly what the server will do.
 */
export const CODER_SWITCH_STARTS_FROM: ReadonlySet<string> = new Set(['idle', 'working', 'running', 'needs_help']);

export interface JobCoderSwitchResult {
  from: 'claude' | 'codex';
  to: 'claude' | 'codex';
  /** What a Run press does now — resume the new coder's conversation, or start. */
  coder: JobCoderDisposition | null;
  started: boolean;
  runId: string | null;
  stopped: Array<'claude' | 'codex'>;
}

export type WorkflowRunStatus =
  | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface WorkflowRun {
  id: string;
  jobId: string;
  /** Null when the run belongs to a job that has no persistent agent. */
  agentId: string | null;
  definitionSnapshot: WorkflowDefinition;
  status: WorkflowRunStatus;
  triggerNodeId: string;
  triggerInput: unknown;
  ctx: Record<string, unknown>;
  resources: ResourceHandle[];
  startedAt: number;
  endedAt?: number;
  error?: { nodeId: string; message: string };
}

export interface ResourceHandle {
  kind: string;          // 'postgres', 'redis', 'container', etc. (V1.5)
  id: string;
  metadata: Record<string, unknown>;
}

export type WorkflowStepStatus =
  | 'pending' | 'running' | 'completed' | 'skipped' | 'failed';

export interface WorkflowRunStep {
  id: string;
  runId: string;
  nodeId: string;
  nodeType: WorkflowNodeType;
  status: WorkflowStepStatus;
  input?: unknown;
  output?: unknown;
  error?: string;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
}

// WS event payloads
//
// Every variant carries `occurredAt: number` (epoch-ms at emission time).
// `WorkflowRunStartedEvent` additionally carries `channelId` for downstream
// subscription routing — chat broadcaster + canvas WS scope by channel, not
// by run/job, so the run's channel is a publication-time invariant. Other
// variants do not need `channelId` because subscribers join the union
// indexed by `runId` (which the bus + store already key on).
export interface WorkflowRunStartedEvent {
  type: 'workflow.run.started';
  runId: string;
  jobId: string;
  channelId: string;
  triggerNodeId: string;
  occurredAt: number;
}
export interface WorkflowStepStartedEvent {
  type: 'workflow.step.started';
  runId: string;
  nodeId: string;
  nodeType: WorkflowNodeType;
  occurredAt: number;
}
export interface WorkflowStepOutputEvent {
  type: 'workflow.step.output';
  runId: string;
  nodeId: string;
  chunk: string;
  occurredAt: number;
}
export interface WorkflowStepFinishedEvent {
  type: 'workflow.step.finished';
  runId: string;
  nodeId: string;
  output: unknown;
  durationMs: number;
  occurredAt: number;
}
export interface WorkflowStepFailedEvent {
  type: 'workflow.step.failed';
  runId: string;
  nodeId: string;
  error: string;
  occurredAt: number;
}
/**
 * `totalMs` is preserved alongside `occurredAt` because an existing chat
 * surface (`wireWorkflowSubsystem.ts`) renders the run-completion message
 * with the duration. Subscribers that prefer the canonical timestamp can
 * compute it from `run.started.occurredAt → run.finished.occurredAt`.
 *
 * `channelId` is carried so subscribers (the canvas `WorkflowStateChannel`
 * in particular) can route the event to the correct per-channel UI room
 * even when `run.finished` is the first event emitted for a run — e.g. a
 * pre-flight validation failure that aborts before `run.started`. Without
 * this, channel-keyed subscribers would have no cached mapping for the
 * runId and would drop the event silently.
 */
export interface WorkflowRunFinishedEvent {
  type: 'workflow.run.finished';
  runId: string;
  channelId: string;
  status: WorkflowRunStatus;
  error?: { nodeId: string; message: string };
  totalMs: number;
  occurredAt: number;
}

/**
 * Tool execution event — emitted by Agent nodes when their loop calls a tool.
 * `phase: 'start'` carries the tool input; `phase: 'end'` carries the result
 * or an error. Pair start/end via `toolUseId` for UI threading. The engine
 * truncates large payloads before broadcast so the WS frame stays small.
 */
export interface WorkflowStepToolEvent {
  type: 'workflow.step.tool';
  runId: string;
  nodeId: string;
  phase: 'start' | 'end';
  toolName: string;
  toolUseId?: string;
  /** start: tool input. end: tool result (or { error } on failure). */
  payload?: unknown;
  occurredAt: number;
}

export interface WorkflowNodePendingEvent {
  type: 'workflow.node.pending';
  runId: string;
  nodeId: string;
  nodeType: string;
  occurredAt: number;
}

export interface WorkflowStepInputEvent {
  type: 'workflow.step.input';
  runId: string;
  nodeId: string;
  /** Redacted via maskSecrets before publication. */
  inputRedacted: unknown;
  occurredAt: number;
}

export interface WorkflowAgentThoughtEvent {
  type: 'workflow.agent.thought';
  runId: string;
  nodeId: string;
  chunkSeq: number;
  thoughtChunk: string;
  occurredAt: number;
}

export interface WorkflowExecutorStderrEvent {
  type: 'workflow.executor.stderr';
  runId: string;
  nodeId: string;
  chunk: string;
  occurredAt: number;
}

export interface WorkflowNodeSkippedEvent {
  type: 'workflow.node.skipped';
  runId: string;
  nodeId: string;
  reason: 'route_not_taken' | 'predecessor_failed' | 'cancelled';
  occurredAt: number;
}

export interface WorkflowRouterDecidedEvent {
  type: 'workflow.router.decided';
  runId: string;
  nodeId: string;
  /** ID of the outgoing edge the router chose. */
  chosenEdgeId: string;
  /** IDs of all outgoing edges the router considered. */
  candidateEdgeIds: string[];
  /** Brief reason from the router LLM, if available. */
  reason?: string;
  occurredAt: number;
}

/**
 * Why the engine took a given edge. Surfaced into the agent chat as an explicit
 * "moving to the next node" line so operators can see the state change and its
 * rationale, not just the next node starting.
 *
 *  - `agent`     — an agentic node's `route()` tool chose this edge; `reason`
 *                  is the model's brief justification (absent if it fell back
 *                  without calling route()).
 *  - `only-path` — the source node had exactly one outgoing edge.
 *  - `condition` — a multi-edge node whose `condition` expression matched.
 *                  `label` is the edge's human description (preferred for
 *                  display); `expression` is the matched filtrex string.
 *  - `default`   — no condition matched; the `isDefault` edge was taken.
 */
export type WorkflowEdgeRouting =
  | { kind: 'agent'; reason?: string }
  | { kind: 'only-path' }
  | { kind: 'condition'; label?: string; expression?: string }
  | { kind: 'default' };

export interface WorkflowEdgeTraversedEvent {
  type: 'workflow.edge.traversed';
  runId: string;
  edgeId: string;
  fromNodeId: string;
  toNodeId: string;
  /**
   * Why this edge was taken. Optional for backward-compatibility with events
   * persisted before this field existed (they render as a bare transition).
   */
  routing?: WorkflowEdgeRouting;
  occurredAt: number;
}

/**
 * Fired when an agent node calls the `modify_workflow` tool to mutate the
 * live job-fork workflow definition during a run.
 */
export interface WorkflowGraphMutatedEvent {
  type: 'workflow.graph.mutated';
  runId: string;
  /** Required: the mutation targets the JobWorkflow document, not just the run. */
  jobId: string;
  /** ID of the agent node that invoked the modify_workflow tool. */
  byNodeId: string;
  /** The applied modification operations. */
  ops: ModifyOp[];
  occurredAt: number;
}

export type WorkflowEvent =
  | WorkflowRunStartedEvent
  | WorkflowNodePendingEvent
  | WorkflowStepInputEvent
  | WorkflowStepStartedEvent
  | WorkflowStepOutputEvent
  | WorkflowAgentThoughtEvent
  | WorkflowExecutorStderrEvent
  | WorkflowStepToolEvent
  | WorkflowStepFinishedEvent
  | WorkflowStepFailedEvent
  | WorkflowNodeSkippedEvent
  | WorkflowRouterDecidedEvent
  | WorkflowEdgeTraversedEvent
  | WorkflowGraphMutatedEvent
  | WorkflowRunFinishedEvent;
