import type { ToolDefinition, ToolResult } from '@runhq/server-protocol';
import type { WorkflowService } from '../../workflow/service.js';
import type { WorkflowRunService } from '../../workflow/runService.js';
import type { WorkflowRunEventsStore } from '../../workflow/runEventsStore.js';
import type { WorkflowPatchService } from '../../workflow/patchService.js';
import type { WorkflowAuditLogService } from '../../workflow/auditLog.js';
import type { ChannelService } from '../../services/ChannelService.js';
import type { JobService } from '../../services/JobService.js';
import type { OperatorApprovalService } from '../approvalService.js';
import type { ActiveGoalService } from '../ActiveGoalService.js';
import type { ActiveGoalRow } from '../../db/schema.js';
import type { OperatorPlanService } from '../OperatorPlanService.js';
import type { OperatorQuestionService } from '../OperatorQuestionService.js';
import type { TurnQuotaTracker } from '../quotas.js';

/**
 * Minimal turn-row accessor injected into tools that need to read or mutate
 * lifecycle fields on `operator_turns` during a turn (e.g. `set_plan` writes
 * the freshly-created plan's id; `update_plan_step` reads it as a turn-scope
 * guard). Kept narrow so tools don't pull in the full Drizzle schema; the
 * operator subsystem factory (Task 19) wires the concrete implementation
 * directly against `operatorTurns`.
 */
export interface OperatorTurnAccessor {
  /**
   * Returns the lifecycle fields tools care about, or `undefined` when the
   * turn row no longer exists (cancelled / deleted mid-flight).
   */
  get(turnId: string): { planId: string | null; planMessageId: string | null } | undefined;
  /**
   * Patches the turn row. Both fields are optional so callers can update
   * either independently; an empty patch is a no-op.
   */
  update(turnId: string, patch: { planId?: string; planMessageId?: string }): void;
}

/**
 * Per-turn invocation context for an Operator tool. Populated by the agent loop
 * when dispatching a tool call; tool implementations read it to scope their
 * effects (e.g. authorize against `channelId`, look up workflow by `workflowId`).
 */
export interface OperatorToolContext {
  channelId: string;
  workflowId: string;
  turnId: string;
  callerId: string;
  /**
   * The operator agent id owning this turn. Recorded on audit log rows
   * so revert / replay can trace which operator authored a patch. Mutation
   * tools (M6+) require it; read-only tools may ignore it.
   */
  operatorId?: string;
  /**
   * Per-turn quota tracker. Mutation tools (`propose_graph_patch`,
   * `apply_graph_patch_safe`, `graph_revert`) decrement it on dispatch so
   * a runaway model can't spam destructive ops. Optional for tools that
   * don't count against the quota.
   */
  quotas?: TurnQuotaTracker;
}

/**
 * Service injection bundle for tool execution. M5 ships the read-only services
 * needed by `graph_inspect` and `graph_validate`. M6 adds the mutation surfaces
 * (`patchService`, `approvalService`, `auditLogService`, `requestApprovalCard`)
 * required by `propose_graph_patch`, `apply_graph_patch_safe`, and
 * `graph_revert`. Subsequent milestones extend this bundle (run mutation
 * services in M7, message services in M8, etc.).
 */
export interface OperatorServices {
  workflowService: WorkflowService;
  workflowRunService: WorkflowRunService;
  runEventsStore: WorkflowRunEventsStore;
  channelService: ChannelService;
  /**
   * Required by the run-inspection tools to resolve a run's owning channel
   * (`run.jobId → job.channelId`) so they can enforce a cross-channel guard:
   * the caller may only inspect runs whose job belongs to `ctx.channelId`.
   */
  jobService: JobService;
  /**
   * Patch service — applies graph patches with optimistic concurrency
   * + audit logging. Required by `propose_graph_patch`,
   * `apply_graph_patch_safe`, and `graph_revert`.
   */
  patchService?: WorkflowPatchService;
  /**
   * Approval service — manages the destructive-patch approval gate.
   * Required by `propose_graph_patch` and `graph_revert`.
   */
  approvalService?: OperatorApprovalService;
  /**
   * Audit log service — used by `graph_revert` to compose inverse patches
   * across the run history.
   */
  auditLogService?: WorkflowAuditLogService;
  /**
   * Closure that posts an `approval_card` system message into the channel
   * and returns the resulting message id. Wired by the operator subsystem
   * factory (Task 19) so destructive-patch tools can announce the
   * approval request without coupling directly to ChannelService's metadata
   * shape. Required by `propose_graph_patch` and `graph_revert`.
   */
  requestApprovalCard?: (input: {
    channelId: string;
    approvalId: string;
    diffSummary: string;
    expiresAt: number;
  }) => Promise<{ cardMessageId: string }>;
  /**
   * Returns null if the caller has the named permission on the given channel,
   * otherwise an error string describing the denial. Implementation lives in
   * the channel-permission service; see Task 16 wiring.
   */
  hasChannelPermission: (
    callerId: string,
    channelId: string,
    permission: 'interact_agent',
  ) => string | null;
  /**
   * Active-goal CRUD — required by `set_active_goal` / `clear_active_goal`
   * (M8 D20). Exactly one goal per channel; the service enforces the
   * channel-unique constraint and validation (non-empty, ≤500 chars). Wired
   * into the bundle in Task 20.
   */
  activeGoals?: ActiveGoalService;
  /**
   * Closure that broadcasts the `agent:active_goal` change to the rest of
   * the server (typically via `ServerEventBus`). Injected as a callback
   * rather than the bus itself so tool implementations don't have to import
   * the bus type — mirrors the {@link requestApprovalCard} pattern. Passed
   * `goal: null` on clear; passed the freshly-written `ActiveGoalRow` on
   * set. Wired in Task 20.
   */
  emitActiveGoalChanged?: (payload: {
    channelId: string;
    goal: ActiveGoalRow | null;
  }) => void;
  /**
   * Operator plan CRUD — required by `set_plan` / `update_plan_step` (M8
   * D17). One plan per turn; the tools coordinate with {@link turns} to mark
   * the turn row with `planId`/`planMessageId` on create. Wired in Task 19.
   */
  plans?: OperatorPlanService;
  /**
   * Turn-row accessor for tools that need to read/mutate lifecycle fields
   * mid-turn (Task 7: `set_plan` writes `planId` + `planMessageId`;
   * `update_plan_step` reads `planId` as the turn-scope guard). Optional so
   * tools that don't touch the turn row don't have to thread it. Wired in
   * Task 19.
   */
  turns?: OperatorTurnAccessor;
  /**
   * Operator → user question lifecycle — required by `ask_user` (M8 D15).
   * Records the structured question, posts the `question_card` chat message,
   * and enforces the one-pending-question-per-turn invariant. The tool itself
   * only records the question and returns an `awaiting_user` sentinel; the
   * caller (OperatorService, Task 13) drives the phase-machine transition
   * and stream suspension based on that sentinel. Wired in Task 20.
   */
  questions?: OperatorQuestionService;
}

/**
 * Contract every Operator tool implements. `authorize` is synchronous so the
 * dispatch loop can short-circuit before doing any I/O; `execute` performs the
 * actual work and returns the MCP-shaped `ToolResult`.
 */
export interface OperatorTool<I = unknown, O = unknown> {
  readonly definition: ToolDefinition;
  authorize(args: I, ctx: OperatorToolContext, services: OperatorServices): string | null;
  execute(args: I, ctx: OperatorToolContext, services: OperatorServices): Promise<ToolResult>;
}

/** Re-export for tool implementations. */
export type { ToolDefinition, ToolResult };
