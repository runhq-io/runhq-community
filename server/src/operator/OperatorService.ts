import type { Anthropic } from '@anthropic-ai/sdk';
import { eq } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import type * as schema from '../db/schema.js';
import { operatorTurns } from '../db/schema.js';
import type { OperatorAgentRow } from '../db/schema.js';
import type {
  ChatMessage,
  MultimodalUserInput,
  OperatorPhase,
  OperatorPhaseMessageMetadata,
  OperatorThinkingMessageMetadata,
  OperatorToolMessageMetadata,
  ToolResult,
  WorkflowPatch,
} from '@runhq/server-protocol';
import { ids as IdGen } from '@runhq/server-shared';
import type { OperatorAgentService } from './OperatorAgentService.js';
import type { OperatorPhaseMachine } from './OperatorPhaseMachine.js';
import { MAX_VERIFY_ITERATIONS } from './OperatorPhaseMachine.js';
import type { OperatorContextBuilder, BuiltContext } from './OperatorContextBuilder.js';
import type { OperatorToolRegistry } from './OperatorToolRegistry.js';
import { TurnQuotaTracker } from './quotas.js';
import type { ChannelService } from '../services/ChannelService.js';
import type { WorkflowService } from '../workflow/service.js';
import { WorkflowValidationError } from '../workflow/service.js';
import type { OperatorApprovalService } from './approvalService.js';
import type { OperatorQuestionService } from './OperatorQuestionService.js';
import type { OperatorMemoryService } from './OperatorMemoryService.js';
import type { WorkflowPatchService } from '../workflow/patchService.js';
import { StaleVersionError } from '../workflow/patchService.js';
import { claimTurnLock, releaseTurnLock, TurnLockBusyError } from './turnLock.js';

/**
 * Hard cap on tool-use rounds per turn. The Anthropic streaming loop blocks
 * on tool dispatch between rounds, so this guards against runaway loops
 * that would otherwise exhaust the model's tool-use budget. The cap is
 * intentionally generous because each `tool_use` round is bounded by the
 * model's own token budget; we just need a backstop.
 */
export const MAX_TOOL_CALLS_PER_TURN = 25;

/**
 * Operator tools that mutate user-visible system state — graph edits, run
 * lifecycle commands, terminal execution, file writes. M8 (D17) requires the
 * model to call `set_plan` before any of these on a non-trivial turn so a
 * pinned plan card always precedes the work. The streaming-loop guard in
 * {@link OperatorService.runStreamingLoop} enforces this by aborting the
 * turn with `plan_required_before_state_mutation` if a mutation tool fires
 * on a non-trivial turn before `set_plan` records a plan id on the turn
 * row.
 *
 * The list is intentionally explicit (no name-pattern matching): a new
 * mutation tool must be added here deliberately so the gate cannot be
 * bypassed by introducing a new tool with a benign-sounding name. Tools not
 * yet wired in earlier milestones (terminal_run, file_write, run_replay,
 * run_cancel, run_now) are still listed here for forward compatibility —
 * the guard fires on tool *name*, so naming a tool in this set blocks the
 * call regardless of registration.
 */
export const STATE_MUTATING_TOOLS: ReadonlySet<string> = new Set([
  'propose_graph_patch',
  'apply_graph_patch_safe',
  'graph_revert',
  'run_now',
  'run_replay',
  'run_cancel',
  'terminal_run',
  'file_write',
]);

/**
 * Synthetic system instruction prepended to the Anthropic request when a
 * non-trivial turn enters the `plan` phase. Combined with the streaming-loop
 * guard on {@link STATE_MUTATING_TOOLS}, this is the canonical mechanism that
 * forces the model to pin a plan card before doing any state-mutating work.
 */
export const PLAN_REQUIRED_SYSTEM_BLOCK =
  'Before any state-mutating tool, call `set_plan` with goal + steps. ' +
  'State-mutating tools are: ' +
  Array.from(STATE_MUTATING_TOOLS).join(', ') +
  '. Calling one of these before `set_plan` aborts the turn.';

/**
 * Heuristic intent classifier output. `trivial` turns skip the `plan` phase
 * and the `set_plan` guard entirely (the model can call read-only tools
 * directly, no pinned plan card required).
 */
export interface TurnClassification {
  trivial: boolean;
  reason: string;
}

/**
 * M8 (D17) trivial-turn classifier. A turn is **trivial** when *all* of the
 * following hold:
 *
 *   1. The user message text is ≤ 80 characters (after trim).
 *   2. The message has no image attachments.
 *   3. None of the state-mutation keyword stems appear in the message text.
 *
 * Mutation-keyword detection is intentionally a small whitelist of verb stems
 * with word-boundary regex matching — not a freeform NLP intent classifier.
 * The whitelist tracks the verbs the operator's mutation tools expose (graph
 * edits, run lifecycle commands, terminal/file writes); a word like
 * "creating" still matches because the regex stems anchor on a leading word
 * boundary only.
 *
 * Returns the boolean plus a short reason string suitable for logging /
 * tests so callers can attribute classification decisions.
 */
const MUTATION_KEYWORD_STEMS = [
  'create',
  'add',
  'set',
  'modify',
  'update',
  'edit',
  'change',
  'delete',
  'remove',
  'rename',
  'revert',
  'run',
  'execute',
  'trigger',
  'replay',
  'cancel',
  'schedule',
  'write',
  'install',
  'deploy',
  'patch',
  'fix',
  'build',
] as const;

const MUTATION_KEYWORD_PATTERN = new RegExp(
  `\\b(?:${MUTATION_KEYWORD_STEMS.join('|')})\\w*\\b`,
  'i',
);

export const TRIVIAL_TURN_MAX_CHARS = 80;

export function classifyTurn(userInput: import('@runhq/server-protocol').MultimodalUserInput): TurnClassification {
  const text = (userInput.text ?? '').trim();
  if (userInput.images && userInput.images.length > 0) {
    return { trivial: false, reason: 'has_image_attachments' };
  }
  if (text.length > TRIVIAL_TURN_MAX_CHARS) {
    return { trivial: false, reason: 'text_exceeds_trivial_length' };
  }
  if (MUTATION_KEYWORD_PATTERN.test(text)) {
    return { trivial: false, reason: 'mutation_intent_keyword' };
  }
  return { trivial: true, reason: 'short_readonly_text' };
}

/**
 * Error code thrown by the streaming-loop guard when the model attempts to
 * call a state-mutating tool on a non-trivial turn before recording a plan
 * via `set_plan`. Surfaced as the `error` field on the failed `TurnResult`
 * so callers (and observers reading `operator_turns.error`) get a stable
 * machine-readable identifier.
 */
export const PLAN_REQUIRED_BEFORE_STATE_MUTATION = 'plan_required_before_state_mutation';

export interface StartTurnArgs {
  channelId: string;
  callerId: string;
  userInput: MultimodalUserInput;
  /** ID of the persisted user message — caller persists first, then invokes startTurn. */
  userMessageId: string;
}

export interface TurnResult {
  turnId: string;
  /**
   * - `completed`: the turn produced a final assistant message and the lock
   *   was released with `status='completed'`.
   * - `failed`: the turn errored; the lock was released with `status='failed'`
   *   and {@link error} carries the failure reason.
   * - `suspended`: the model invoked `ask_user` (M8 D15) and the turn paused
   *   in `awaiting_user`. The lifecycle lock remains held (status='running')
   *   so a concurrent turn cannot start; resume via
   *   {@link OperatorService.resumeTurn} or expire via the question sweep.
   */
  status: 'completed' | 'failed' | 'suspended';
  assistantMessageId?: string;
  error?: string;
}

/**
 * Discriminated return type from {@link OperatorService.runStreamingLoop}.
 *
 * - `completed`: the model produced a terminal response with no further tool
 *   calls; `finalText` is the assistant's answer ready to persist.
 * - `suspended`: the model invoked `ask_user` and the loop must yield to the
 *   user. The in-flight Anthropic stream was aborted; the phase machine has
 *   already transitioned the turn to `awaiting_user` (with the
 *   `pendingToolUseId` persisted) before this value was returned. Caller must
 *   NOT transition the turn to `report` / `completed`: the turn stays
 *   `running` (lifecycle status) and `awaiting_user` (phase) until
 *   {@link OperatorService.resumeTurn} re-enters the loop or
 *   {@link OperatorPhaseMachine.expireQuestion} terminates it.
 */
type StreamingLoopResult =
  | { kind: 'completed'; finalText: string }
  | { kind: 'suspended' };

/**
 * Permission gate predicate consumed by tool implementations and by the
 * service itself. The shape is `(callerId, channelId, permission) => denial`,
 * returning `null` when allowed and a denial reason otherwise. Permission is
 * the literal set required by the read-only catalog; M6+ widens this as new
 * permissions are introduced.
 */
export type ChannelPermissionCheck = (
  callerId: string,
  channelId: string,
  permission: 'interact_agent',
) => string | null;

export interface OperatorLogger {
  info(record: Record<string, unknown>): void;
  warn(record: Record<string, unknown>): void;
  error(record: Record<string, unknown>): void;
}

export interface OperatorMetricsSink {
  /** Increment a turn counter; status is `completed` or `failed`. */
  incTurnTotal(status: 'completed' | 'failed'): void;
  /** Observe a turn duration histogram (ms). */
  observeTurnDuration(status: 'completed' | 'failed', durationMs: number): void;
  /** Add to the cumulative cache-read-token counter. */
  addCacheReadTokens(n: number): void;
  /** Increment a tool-call counter; status is `ok` or `err`. */
  incToolCall(toolName: string, status: 'ok' | 'err'): void;
}

export interface OperatorServiceDeps {
  db: BetterSQLite3Database<typeof schema>;
  operatorAgents: OperatorAgentService;
  phaseMachine: OperatorPhaseMachine;
  contextBuilder: OperatorContextBuilder;
  toolRegistry: OperatorToolRegistry;
  channelService: ChannelService;
  channelPermission: ChannelPermissionCheck;
  workflowService: WorkflowService;
  anthropic: Anthropic;
  logger?: OperatorLogger;
  metrics?: OperatorMetricsSink;
  clock?: () => number;
  /** Optional override of the default {@link MAX_TOOL_CALLS_PER_TURN}. */
  maxToolCallsPerTurn?: number;
  /**
   * Approval service — required to support {@link OperatorService.resumeTurnAfterApproval}
   * which is invoked by the approval resolution HTTP endpoints. Optional so
   * legacy fixtures (M5 tests) can keep instantiating the service without
   * the M6 dependency surface.
   */
  approvalService?: OperatorApprovalService;
  /**
   * Patch service — required to apply approved patches with `approvalId`
   * linkage. Same optionality as {@link approvalService}.
   */
  patchService?: WorkflowPatchService;
  /**
   * Question service — required to support {@link OperatorService.resumeTurn},
   * which reads the persisted question row to reconstruct the suspended
   * `ask_user` tool_use block when re-entering the streaming loop. Optional
   * so legacy fixtures (M5 tests) can keep instantiating the service without
   * the M8 dependency surface.
   */
  questionService?: OperatorQuestionService;
  /**
   * Memory service — when wired, the `completeTurn` path invokes
   * `maybeCompact` fire-and-forget after a successful turn, and the
   * context-assembly path prepends `<channel_summary>` blocks plus
   * truncates conversation history to messages newer than the latest
   * summary's `coversUntilSeq`. Optional so legacy fixtures (M5/M6 tests)
   * can keep instantiating the service without the M8 D14 dependency.
   */
  memory?: OperatorMemoryService;
}

interface UsageAccumulator {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

const DEFAULT_LOGGER: OperatorLogger = {
  info: (r) => console.log('[Operator]', JSON.stringify(r)),
  warn: (r) => console.warn('[Operator]', JSON.stringify(r)),
  error: (r) => console.error('[Operator]', JSON.stringify(r)),
};

/**
 * Owner of the per-turn lifecycle:
 *
 *   1. Resolve the channel's bound workflow (precondition; routes shouldn't
 *      call us otherwise).
 *   2. Lazily ensure an `operator_agents` row for the channel.
 *   3. Claim the per-channel turn lock by inserting a `running` row into
 *      `operator_turns` (partial-unique index enforces atomicity).
 *   4. Drive the phase machine: `understand → execute → report → completed`,
 *      posting the matching system messages along the way.
 *   5. Stream Anthropic Messages API requests in a loop, handling
 *      `text_delta`, `thinking_delta`, and `tool_use` blocks. Tool calls are
 *      dispatched through the registry until the model returns no more
 *      tool_use blocks or {@link MAX_TOOL_CALLS_PER_TURN} is exceeded.
 *   6. Persist the final assistant message and release the lock with
 *      accounting fields (tokens in/out, thinking tokens, tool call count).
 *
 * On any error the phase machine transitions to `failed`, the lock is
 * released with `status='failed'` plus the error message, and the caller
 * receives `{ status: 'failed', error: ... }` instead of throwing.
 */
export class OperatorService {
  private readonly logger: OperatorLogger;
  private readonly clock: () => number;
  private readonly maxToolCallsPerTurn: number;

  constructor(private readonly deps: OperatorServiceDeps) {
    this.logger = deps.logger ?? DEFAULT_LOGGER;
    this.clock = deps.clock ?? (() => Date.now());
    this.maxToolCallsPerTurn = deps.maxToolCallsPerTurn ?? MAX_TOOL_CALLS_PER_TURN;
  }

  /**
   * Post the per-tool-call activity line at the moment a tool is dispatched,
   * in `running` state. Returns the message id so {@link finishToolActivity}
   * can patch it in place with the result. Reuses the legacy
   * `toolName`/`toolInput` metadata shape (see {@link OperatorToolMessageMetadata})
   * so the existing collapsible tool-line renderer surfaces it with no new
   * client component, and carries the `operatorTool` marker the context
   * builder uses to keep these presentational lines out of the model's
   * reconstructed history.
   */
  private startToolActivity(
    channelId: string,
    turnId: string,
    block: Anthropic.ToolUseBlock,
  ): string {
    const meta: OperatorToolMessageMetadata = {
      operatorTool: { turnId, toolUseId: block.id, status: 'running' },
      toolName: block.name,
      toolInput: (block.input ?? {}) as Record<string, unknown>,
    };
    const msg = this.deps.channelService.addConversationMessage(
      channelId,
      'assistant',
      '',
      meta as unknown as Record<string, unknown>,
    );
    return msg.id;
  }

  /**
   * Patch a running tool-activity line with its outcome once the dispatch
   * resolves. The metadata merge (see `ChannelService.updateMessageMetadata`)
   * fills in `toolResult` and flips `operatorTool.status`, which the client
   * renders as the line transitioning from spinner to ✓ / ✗.
   */
  private finishToolActivity(
    messageId: string,
    turnId: string,
    block: Anthropic.ToolUseBlock,
    result: ToolResult,
    verifyErrors: readonly string[] = [],
  ): void {
    const toolResult = buildToolResultPreview(result, verifyErrors);
    const update: OperatorToolMessageMetadata = {
      operatorTool: {
        turnId,
        toolUseId: block.id,
        status: toolResult?.success ? 'ok' : 'error',
      },
      toolName: block.name,
      toolInput: (block.input ?? {}) as Record<string, unknown>,
      ...(toolResult ? { toolResult } : {}),
    };
    this.deps.channelService.updateMessageMetadata(
      messageId,
      update as unknown as Record<string, unknown>,
    );
  }

  async startTurn(args: StartTurnArgs): Promise<TurnResult> {
    // 1. Resolve workflow via the channel's chat-channel id (which doubles
    //    as the agentId for agent_workflows).
    const wf = this.deps.workflowService.getForAgent(args.channelId);
    if (!wf) {
      throw new Error('channel has no workflow');
    }
    const workflowId = wf.id;

    // 2. Ensure the operator agent row exists.
    const operatorAgent = this.deps.operatorAgents.ensureForChannel(
      args.channelId,
      workflowId,
    );

    // 3. Claim the turn lock.
    const turnId = IdGen.operatorTurn();
    const startedAt = this.clock();
    try {
      claimTurnLock({
        db: this.deps.db,
        operatorId: operatorAgent.id,
        channelId: args.channelId,
        userMessageId: args.userMessageId,
        turnId,
        startedAt,
      });
    } catch (err) {
      if (err instanceof TurnLockBusyError) {
        return { turnId: '', status: 'failed', error: 'turn_already_running' };
      }
      throw err;
    }

    this.logger.info({
      event: 'operator_turn_started',
      turnId,
      channelId: args.channelId,
      workflowId,
      callerId: args.callerId,
      imagesCount: args.userInput.images?.length ?? 0,
    });

    // 4. Lifecycle wrapped in try/catch so failure paths still release lock.
    let phase: OperatorPhase = 'understand';
    const usage: UsageAccumulator = {
      inputTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    };
    let toolCallCount = 0;

    try {
      // claimTurnLock initialised the row in `understand`; just post the header.
      this.deps.phaseMachine.postCurrentPhaseHeader(turnId);
      this.logger.info({ event: 'operator_phase_transition', turnId, to: 'understand' });

      // M8 D14: start the chat-history window from the latest pinned
      // summary's high-water mark so pre-summary turns are encoded only
      // inside the `<channel_summary>` block, not duplicated in the
      // message stream. When no summary exists `coversUntilSeq` is 0 and
      // the slice is identical to a full `getConversationMessages` read.
      const latestSummary = this.deps.memory?.getLatestSummary(args.channelId) ?? null;
      const historySinceSeq = latestSummary?.coversUntilSeq ?? 0;
      const history = this.deps.channelService.getConversationMessagesSinceSeq(
        args.channelId,
        historySinceSeq,
      );
      // Strip the just-persisted user message — context builder appends it
      // explicitly via `userInput`, and we don't want it duplicated.
      const filteredHistory = history.filter((m) => m.id !== args.userMessageId);
      const ctx = this.deps.contextBuilder.build({
        operatorAgent,
        workflowId,
        channelId: args.channelId,
        userInput: args.userInput,
        history: filteredHistory,
      });

      // M8 D17: classify the turn. Non-trivial turns pass through a `plan`
      // phase where the streaming loop prepends a synthetic system block
      // instructing the model to call `set_plan` before any state-mutating
      // tool, and the dispatch guard enforces this by aborting the turn if
      // the model bypasses the plan. Trivial turns (short read-only Q&A
      // without image attachments) skip `plan` entirely and go straight to
      // `execute`.
      const classification = classifyTurn(args.userInput);
      const requirePlan = !classification.trivial;
      this.logger.info({
        event: 'operator_turn_classified',
        turnId,
        trivial: classification.trivial,
        reason: classification.reason,
      });

      if (requirePlan) {
        this.deps.phaseMachine.transition(turnId, 'plan');
        phase = 'plan';
        this.logger.info({ event: 'operator_phase_transition', turnId, to: 'plan' });
      }

      this.deps.phaseMachine.transition(turnId, 'execute');
      phase = 'execute';
      this.logger.info({ event: 'operator_phase_transition', turnId, to: 'execute' });

      const loopResult = await this.runStreamingLoop({
        operatorAgent,
        systemBlocks: this.buildSystemBlocks(ctx, requirePlan),
        messages: ctx.messages.slice(),
        turnId,
        channelId: args.channelId,
        callerId: args.callerId,
        workflowId,
        usage,
        quotas: new TurnQuotaTracker(),
        requirePlan,
        onToolCall: () => {
          toolCallCount++;
        },
      });

      if (loopResult.kind === 'suspended') {
        // M8 D15: turn paused on `ask_user`. The phase machine already
        // transitioned the row into `awaiting_user` and persisted the
        // `pending_tool_use_id`; the lifecycle `status` column stays
        // `running` because the turn is still in flight from the user's
        // perspective. We must NOT call releaseTurnLock — that would mark
        // the row terminal. The lock is released later by resumeTurn (on
        // completion) or by the question-expire sweep (on TTL).
        const endedAt = this.clock();
        this.logger.info({
          event: 'operator_turn_suspended',
          turnId,
          channelId: args.channelId,
          durationMs: endedAt - startedAt,
          reason: 'awaiting_user',
        });
        return { turnId, status: 'suspended' };
      }

      const finalText = loopResult.finalText;

      this.deps.phaseMachine.transition(turnId, 'report');
      phase = 'report';
      this.logger.info({ event: 'operator_phase_transition', turnId, to: 'report' });

      const assistantMessage = this.deps.channelService.addConversationMessage(
        args.channelId,
        'assistant',
        finalText,
        { turnId },
      );

      this.deps.phaseMachine.transition(turnId, 'completed');
      phase = 'completed';

      const endedAt = this.clock();
      releaseTurnLock(this.deps.db, turnId, 'completed', {
        endedAt,
        tokensIn: usage.inputTokens,
        tokensOut: usage.outputTokens,
        thinkingTokens: usage.thinkingTokens,
        toolCallCount,
      });

      this.logger.info({
        event: 'operator_turn_completed',
        turnId,
        durationMs: endedAt - startedAt,
        totalToolCalls: toolCallCount,
        totalThinkingTokens: usage.thinkingTokens,
        cacheReadTokens: usage.cacheReadTokens,
      });
      this.deps.metrics?.incTurnTotal('completed');
      this.deps.metrics?.observeTurnDuration('completed', endedAt - startedAt);

      // M8 D14: fire-and-forget compaction hook. Trigger evaluation lives in
      // {@link OperatorMemoryService.maybeCompact}; the call is intentionally
      // non-blocking so a slow summarizer cannot delay the user-visible
      // completion of the turn. Errors are logged but never propagated —
      // compaction is a best-effort housekeeping pass and an outage there
      // must not surface as a failed turn.
      this.deps.memory
        ?.maybeCompact(args.channelId)
        .catch((err) =>
          this.logger.warn({
            event: 'operator_memory_compact_failed',
            channelId: args.channelId,
            err: err instanceof Error ? err.message : String(err),
          }),
        );

      return {
        turnId,
        status: 'completed',
        assistantMessageId: assistantMessage.id,
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error({ event: 'operator_turn_failed', turnId, error: message, phase });
      try {
        this.deps.phaseMachine.transition(turnId, 'failed', { error: message });
      } catch (innerErr) {
        // Phase transition itself failed (illegal-from-completed/failed). Log and continue.
        this.logger.error({
          event: 'operator_phase_transition_failed',
          turnId,
          error: innerErr instanceof Error ? innerErr.message : String(innerErr),
        });
      }
      const endedAt = this.clock();
      releaseTurnLock(this.deps.db, turnId, 'failed', {
        endedAt,
        tokensIn: usage.inputTokens,
        tokensOut: usage.outputTokens,
        thinkingTokens: usage.thinkingTokens,
        toolCallCount,
        error: message,
      });
      this.deps.metrics?.incTurnTotal('failed');
      this.deps.metrics?.observeTurnDuration('failed', endedAt - startedAt);
      return { turnId, status: 'failed', error: message };
    }
  }

  /**
   * Resume a turn that was paused on `awaiting_approval` after a destructive
   * graph patch was proposed. Invoked by the approval resolution HTTP
   * endpoints (`POST /operator/approvals/:id/{approve|reject}`).
   *
   * The original turn ran the streaming loop synchronously and concluded
   * naturally once the `awaiting_approval` tool_result was returned to the
   * model — there is no in-flight model conversation to pump. "Resume" here
   * means: apply the patch (or not) server-side with `approvalId` linkage,
   * and post a `system` message to the channel announcing the outcome so
   * the user (and any subsequent operator turns reading channel history)
   * can see what happened.
   *
   * Errors are logged and swallowed — the HTTP endpoint kicks this off
   * fire-and-forget; surfacing failures requires a user-visible signal in
   * the channel itself, which is exactly what the system message provides
   * even on the failure path (we post a `failed:` system message in that
   * case).
   */
  async resumeTurnAfterApproval(approvalId: string): Promise<void> {
    if (!this.deps.approvalService) {
      throw new Error('OperatorService.resumeTurnAfterApproval: approvalService not wired');
    }
    if (!this.deps.patchService) {
      throw new Error('OperatorService.resumeTurnAfterApproval: patchService not wired');
    }
    const approval = this.deps.approvalService.getById(approvalId);
    if (!approval) {
      this.logger.warn({
        event: 'operator_resume_unknown_approval',
        approvalId,
      });
      return;
    }

    if (approval.status === 'approved') {
      const patch = JSON.parse(approval.patchJson) as WorkflowPatch;
      try {
        const result = this.deps.patchService.apply({
          workflowId: approval.workflowId,
          patch,
          actorKind: 'operator',
          actorId: approval.turnId,
          approvalId: approval.id,
        });
        this.logger.info({
          event: 'operator_resume_patch_applied',
          approvalId,
          turnId: approval.turnId,
          newVersion: result.newVersion,
          auditId: result.auditId,
        });
        this.deps.channelService.addConversationMessage(
          approval.channelId,
          'system',
          `Approved: patch applied (version ${result.newVersion}).`,
          {
            operatorApprovalResolution: {
              approvalId,
              turnId: approval.turnId,
              status: 'approved',
              newVersion: result.newVersion,
              auditId: result.auditId,
            },
          } as unknown as Record<string, unknown>,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const errorKind = err instanceof StaleVersionError ? 'stale_version' : 'apply_failed';
        this.logger.error({
          event: 'operator_resume_apply_failed',
          approvalId,
          turnId: approval.turnId,
          error: message,
          errorKind,
        });
        this.deps.channelService.addConversationMessage(
          approval.channelId,
          'system',
          `Approved, but patch application failed: ${message}`,
          {
            operatorApprovalResolution: {
              approvalId,
              turnId: approval.turnId,
              status: 'apply_failed',
              error: message,
              errorKind,
            },
          } as unknown as Record<string, unknown>,
        );
      }
      return;
    }

    if (approval.status === 'rejected') {
      this.logger.info({
        event: 'operator_resume_rejected',
        approvalId,
        turnId: approval.turnId,
      });
      this.deps.channelService.addConversationMessage(
        approval.channelId,
        'system',
        'Rejected: patch was not applied.',
        {
          operatorApprovalResolution: {
            approvalId,
            turnId: approval.turnId,
            status: 'rejected',
          },
        } as unknown as Record<string, unknown>,
      );
      return;
    }

    // Status is `pending` or `expired` — no-op; the endpoints only call us
    // after a successful approve/reject transition, so this is a defensive
    // branch.
    this.logger.warn({
      event: 'operator_resume_unexpected_status',
      approvalId,
      turnId: approval.turnId,
      status: approval.status,
    });
  }

  /**
   * Resume a turn paused on `awaiting_user` (M8 D15) once the user has
   * answered the pending `ask_user` question. Invoked by the question
   * answer HTTP endpoint (Task 14) after
   * {@link OperatorQuestionService.answerQuestion} resolves the row.
   *
   * Reads the persisted turn + question state to reconstruct the
   * conversation:
   *   1. Validate the turn is in `awaiting_user` with a `pendingToolUseId`.
   *   2. Rebuild the Anthropic messages array from chat history (which
   *      already includes the `question_card` system message; its
   *      metadata reflects the answered status).
   *   3. Append a synthetic assistant message containing the original
   *      `ask_user` tool_use block reconstructed from the question row's
   *      stored fields.
   *   4. Append a user message carrying the matching `tool_result` block
   *      with the user's answer as JSON.
   *   5. Transition `awaiting_user → execute` via the phase machine, which
   *      clears `pending_tool_use_id` atomically.
   *   6. Re-enter the streaming loop. On natural completion advance the
   *      turn to `report → completed` and release the lock; on failure
   *      mirror the same error-path semantics as {@link startTurn}.
   *
   * Throws synchronously when preconditions are not met (turn not found,
   * wrong phase, missing question/agent/workflow rows); these indicate a
   * caller bug or torn lifecycle and should surface as 4xx from the HTTP
   * layer, never as 5xx.
   *
   * Errors during the resumed model loop are caught and folded into the
   * standard fail path (phase → failed, lock released with status='failed')
   * to keep the lifecycle invariant: a turn never lingers `running`
   * indefinitely after this method returns.
   */
  async resumeTurn(turnId: string, payload: { answer: string | string[] }): Promise<void> {
    if (!this.deps.questionService) {
      throw new Error('OperatorService.resumeTurn: questionService not wired');
    }

    const turnRow = this.deps.db
      .select()
      .from(operatorTurns)
      .where(eq(operatorTurns.id, turnId))
      .all()[0];
    if (!turnRow) {
      throw new Error(`turn not found: ${turnId}`);
    }
    if (turnRow.phase !== 'awaiting_user') {
      throw new Error(`turn not awaiting_user (was ${turnRow.phase})`);
    }
    if (!turnRow.pendingToolUseId) {
      throw new Error('turn missing pending_tool_use_id');
    }
    const pendingToolUseId = turnRow.pendingToolUseId;

    // Locate the answered question for this turn. The question row is the
    // source of truth for the `ask_user` invocation shape (text, options,
    // multiselect, blocking) which we must replay into the model so the
    // synthetic assistant message round-trips correctly.
    const question = this.deps.questionService.findPendingOrAnsweredForTurn(turnId);
    if (!question) {
      throw new Error(`resumeTurn: no question row found for turn ${turnId}`);
    }

    const channelId = turnRow.channelId;
    const operatorAgent = this.deps.operatorAgents.getByChannelId(channelId);
    if (!operatorAgent) {
      throw new Error(`resumeTurn: operator agent row missing for channel ${channelId}`);
    }
    const wf = this.deps.workflowService.getForAgent(channelId);
    if (!wf) {
      throw new Error(`resumeTurn: channel ${channelId} has no workflow`);
    }
    const workflowId = wf.id;

    this.logger.info({
      event: 'operator_turn_resuming',
      turnId,
      channelId,
      questionId: question.id,
      pendingToolUseId,
    });

    // Rebuild the context from full chat history. Unlike `startTurn` we do
    // not strip a "current user message" — the originating user message
    // is part of history, and the user's "input" here is the tool_result
    // we synthesize below, not a fresh chat message. We therefore call
    // `build` with empty text and drop the trailing empty-current-user
    // message before splicing in the synthetic tool_use → tool_result
    // pair.
    // M8 D14: same summary-aware history slice as `startTurn`. Anything
    // older than the latest summary's `coversUntilSeq` is encoded in the
    // `<channel_summary>` block emitted by the context builder.
    const latestSummary = this.deps.memory?.getLatestSummary(channelId) ?? null;
    const historySinceSeq = latestSummary?.coversUntilSeq ?? 0;
    const history = this.deps.channelService.getConversationMessagesSinceSeq(
      channelId,
      historySinceSeq,
    );
    const ctx = this.deps.contextBuilder.build({
      operatorAgent,
      workflowId,
      channelId,
      userInput: { text: '' },
      history,
    });
    const baseMessages = ctx.messages.slice(0, -1);

    // Reconstruct the original ask_user tool_use input from the question
    // row. Only `question` is always present; the rest are optional but
    // we include them when set so the replayed assistant message matches
    // what the model originally sent.
    const askUserInput: Record<string, unknown> = { question: question.question };
    if (question.options !== null) askUserInput.options = question.options;
    askUserInput.multiselect = question.multiselect;
    askUserInput.blocking = question.blocking;

    const assistantToolUse: Anthropic.MessageParam = {
      role: 'assistant',
      content: [
        {
          type: 'tool_use',
          id: pendingToolUseId,
          name: 'ask_user',
          input: askUserInput,
        },
      ],
    };
    const userToolResult: Anthropic.MessageParam = {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: pendingToolUseId,
          content: JSON.stringify({ answer: payload.answer }),
          is_error: false,
        },
      ],
    };

    const messages: Anthropic.MessageParam[] = [
      ...baseMessages,
      assistantToolUse,
      userToolResult,
    ];

    // Whether this turn was originally non-trivial. We re-classify based
    // on the persisted plan-link on the turn row: any turn that wrote a
    // planId must have been classified non-trivial (only `set_plan`
    // writes that column), so we keep the plan-required system block +
    // state-mutation guard active for the resumed loop. Turns that
    // never set a plan were trivial; carry that flag forward unchanged.
    const requirePlan = turnRow.planId !== null;

    // Compose system blocks. Reuses the same composition rule as
    // `startTurn` to keep the prompt-cache hit on the static persona.
    const systemBlocks = this.buildSystemBlocks(ctx, requirePlan);

    // Drive `awaiting_user → execute` via the phase machine. This clears
    // `pending_tool_use_id` and posts the `▸ Executing…` header. Doing
    // the transition AFTER messages are composed keeps the failure
    // sequence clean: a thrown error during composition leaves the turn
    // in `awaiting_user`, observable as a retryable state.
    this.deps.phaseMachine.resumeFromQuestion(turnId);
    this.logger.info({
      event: 'operator_phase_transition',
      turnId,
      from: 'awaiting_user',
      to: 'execute',
    });

    // Carry forward any usage already recorded on the turn row (the
    // suspended-round counters were never written, but a future
    // multi-suspend turn would carry partial accounting). Start fresh
    // for cache tokens because cache hit / creation is per Anthropic
    // call, not aggregated on the turn row.
    const usage: UsageAccumulator = {
      inputTokens: turnRow.tokensIn ?? 0,
      outputTokens: turnRow.tokensOut ?? 0,
      thinkingTokens: turnRow.thinkingTokens ?? 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    };
    let toolCallCount = turnRow.toolCallCount ?? 0;

    let phase: OperatorPhase = 'execute';
    const resumedStartedAt = this.clock();
    try {
      const loopResult = await this.runStreamingLoop({
        operatorAgent,
        systemBlocks,
        messages,
        turnId,
        channelId,
        callerId: operatorAgent.id,
        workflowId,
        usage,
        quotas: new TurnQuotaTracker(),
        requirePlan,
        onToolCall: () => {
          toolCallCount++;
        },
      });

      if (loopResult.kind === 'suspended') {
        // A second `ask_user` mid-resume re-suspends the turn. The phase
        // machine + pending_tool_use_id are already in place from the
        // inner loop. Nothing more to do here — the lifecycle status
        // stays `running`, the next resume call drives the next round.
        this.logger.info({
          event: 'operator_turn_resuspended',
          turnId,
          channelId,
          durationMs: this.clock() - resumedStartedAt,
        });
        return;
      }

      this.deps.phaseMachine.transition(turnId, 'report');
      phase = 'report';
      this.logger.info({ event: 'operator_phase_transition', turnId, to: 'report' });

      this.deps.channelService.addConversationMessage(
        channelId,
        'assistant',
        loopResult.finalText,
        { turnId },
      );

      this.deps.phaseMachine.transition(turnId, 'completed');
      phase = 'completed';

      const endedAt = this.clock();
      releaseTurnLock(this.deps.db, turnId, 'completed', {
        endedAt,
        tokensIn: usage.inputTokens,
        tokensOut: usage.outputTokens,
        thinkingTokens: usage.thinkingTokens,
        toolCallCount,
      });

      this.logger.info({
        event: 'operator_turn_completed',
        turnId,
        durationMs: endedAt - resumedStartedAt,
        totalToolCalls: toolCallCount,
        totalThinkingTokens: usage.thinkingTokens,
        cacheReadTokens: usage.cacheReadTokens,
        resumed: true,
      });
      this.deps.metrics?.incTurnTotal('completed');
      this.deps.metrics?.observeTurnDuration('completed', endedAt - resumedStartedAt);

      // M8 D14: same fire-and-forget compaction hook as startTurn — a
      // resumed turn is still a completed turn from the channel's
      // perspective, so it counts toward the compaction-trigger window.
      this.deps.memory
        ?.maybeCompact(channelId)
        .catch((err) =>
          this.logger.warn({
            event: 'operator_memory_compact_failed',
            channelId,
            err: err instanceof Error ? err.message : String(err),
          }),
        );
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error({
        event: 'operator_turn_failed',
        turnId,
        error: message,
        phase,
        resumed: true,
      });
      try {
        this.deps.phaseMachine.transition(turnId, 'failed', { error: message });
      } catch (innerErr) {
        this.logger.error({
          event: 'operator_phase_transition_failed',
          turnId,
          error: innerErr instanceof Error ? innerErr.message : String(innerErr),
        });
      }
      const endedAt = this.clock();
      releaseTurnLock(this.deps.db, turnId, 'failed', {
        endedAt,
        tokensIn: usage.inputTokens,
        tokensOut: usage.outputTokens,
        thinkingTokens: usage.thinkingTokens,
        toolCallCount,
        error: message,
      });
      this.deps.metrics?.incTurnTotal('failed');
      this.deps.metrics?.observeTurnDuration('failed', endedAt - resumedStartedAt);
    }
  }

  /**
   * Terminate a turn paused in `awaiting_user` because its pending `ask_user`
   * question exceeded the 24h TTL. Invoked by the question-retention sweep
   * (M8 D15) after {@link OperatorQuestionService.expirePending} marks the
   * row `expired`.
   *
   * Two concurrent failure paths could race for the same turn:
   *   1. The sweep observes a past-TTL question and calls this method.
   *   2. {@link OperatorService.resumeTurn} answers the question (the user
   *      clicked just under the wire); the question row's `expiresAt` check
   *      in {@link OperatorQuestionService.answerQuestion} lazily expires the
   *      row instead, and the turn stays in `awaiting_user` momentarily until
   *      the resume path advances it to `execute`.
   *
   * We defend against (2) by re-reading the turn row here and bailing if it
   * is no longer in `awaiting_user`. The phase machine's own
   * `expireQuestion` would otherwise throw an `IllegalPhaseTransitionError`,
   * but that exception would be swallowed by the sweep loop — better to
   * short-circuit cleanly with a logged no-op.
   *
   * On the happy path this method:
   *   - Transitions the phase `awaiting_user → failed` via the phase machine
   *     (which posts the `▸ Turn failed: question_expired` header AND the
   *     i18n "Operator gave up waiting" system message).
   *   - Releases the lifecycle turnLock with `status='failed'` and
   *     `error='question_expired'`, mirroring the start/resume failure paths.
   *
   * The lifecycle write is intentionally separate from the phase machine's
   * `error`-column write (which is set inside `expireQuestion`): keeping
   * `releaseTurnLock` as the sole owner of `status`/`endedAt` preserves the
   * invariant that no code path other than the lock helper transitions a
   * turn from `running → failed` at the lifecycle layer.
   */
  async failTurnFromQuestionExpiry(turnId: string, questionId: string): Promise<void> {
    const turn = this.deps.db
      .select()
      .from(operatorTurns)
      .where(eq(operatorTurns.id, turnId))
      .all()[0];
    if (!turn) {
      this.logger.warn({
        event: 'operator_question_expiry_unknown_turn',
        turnId,
        questionId,
      });
      return;
    }
    if (turn.phase !== 'awaiting_user') {
      // A concurrent resumeTurn advanced the turn out of awaiting_user
      // between the sweep's question-row read and our turn-row read here.
      // The question is already marked `expired` (the sweep did that), but
      // the turn is alive and now in `execute`/`report`/`completed`/etc.
      // We must not transition it to `failed`.
      this.logger.info({
        event: 'operator_question_expiry_turn_already_advanced',
        turnId,
        questionId,
        currentPhase: turn.phase,
      });
      return;
    }

    this.deps.phaseMachine.expireQuestion(turnId);
    const endedAt = this.clock();
    releaseTurnLock(this.deps.db, turnId, 'failed', {
      endedAt,
      error: 'question_expired',
    });
    this.deps.metrics?.incTurnTotal('failed');
    this.deps.metrics?.observeTurnDuration('failed', endedAt - turn.startedAt);
    this.logger.info({
      event: 'operator_turn_failed_question_expiry',
      turnId,
      questionId,
    });
  }

  /**
   * Run `graph_validate` on the current workflow without going through the
   * tool registry — this is invoked synthetically by the verify auto-inject
   * (D12) and we don't want it to count against per-turn tool quotas or to
   * be subject to the registry's authorize gate (the model's permission to
   * mutate the graph already implies permission to validate it).
   *
   * Returns an empty array on success, or the validation errors otherwise.
   * Throws only on unexpected non-validation errors (those propagate up to
   * the turn-failed path).
   */
  private runVerifyValidation(workflowId: string): string[] {
    const wf = this.deps.workflowService.getById(workflowId);
    if (!wf) return ['workflow_not_found'];
    try {
      this.deps.workflowService.validate(wf.definition);
      return [];
    } catch (err) {
      if (err instanceof WorkflowValidationError) return [err.message];
      throw err;
    }
  }

  /**
   * Compose the per-round system blocks. On non-trivial turns the synthetic
   * {@link PLAN_REQUIRED_SYSTEM_BLOCK} is appended; trivial turns reuse the
   * built context's blocks unchanged. Extracted so {@link resumeTurn} can
   * call it from outside {@link runStreamingLoop} without duplicating the
   * shape decision.
   *
   * Appending (rather than mutating the cached static persona) preserves the
   * prompt-cache hit on `ctx.system[0]` — only the appended block is
   * uncached, identical in shape to the dynamic workflow-state block.
   */
  private buildSystemBlocks(
    ctx: BuiltContext,
    requirePlan: boolean,
  ): Anthropic.TextBlockParam[] {
    return requirePlan
      ? [...ctx.system, { type: 'text', text: PLAN_REQUIRED_SYSTEM_BLOCK }]
      : ctx.system;
  }

  /**
   * Drive the Anthropic Messages stream loop until the model returns a
   * response with no `tool_use` blocks, or the model invokes `ask_user`
   * and the turn must suspend awaiting an answer. Returns a discriminated
   * {@link StreamingLoopResult}. Mutates the provided
   * {@link UsageAccumulator}.
   *
   * Caller supplies the initial `messages` array and pre-composed
   * `systemBlocks` so both the fresh-turn path ({@link startTurn}) and the
   * resume path ({@link resumeTurn}) can share the same body. The resume
   * path passes a `messages` array whose final two entries are the
   * synthetic assistant-with-tool_use and the user-with-tool_result pair
   * that re-enters the model with the user's answer.
   *
   * Verify auto-inject (M6, D12): after dispatching the model's tool calls
   * each round, if any of them applied a patch (tool result carries
   * `status: 'applied'`), the framework runs `graph_validate` synthetically
   * and:
   *   - on success: annotates the patch tool's result with `verifyOk: true`
   *     so the model knows the new state is healthy, then continues normally;
   *   - on failure: annotates the patch tool's result with the validation
   *     errors and increments the verify iteration counter so the model
   *     can issue a corrective patch; throws `verify_loop_exceeded` once
   *     {@link MAX_VERIFY_ITERATIONS} have failed in this turn.
   *
   * Stream suspension (M8, D15): if any tool dispatched in a round returns
   * `{ status: 'awaiting_user', questionId }`, the loop:
   *   1. Echoes the tool_result back to Anthropic in the local round buffer
   *      (the model's conversation history needs the pairing so the
   *      synthesised resume call is well-formed).
   *   2. Transitions the turn phase to `awaiting_user` and persists the
   *      `pendingToolUseId` via the phase machine.
   *   3. Aborts the in-flight Anthropic stream handle.
   *   4. Returns `{ kind: 'suspended' }` without looping into the next
   *      Anthropic call. The caller must not transition the turn to
   *      `report` / `completed` — that happens on {@link resumeTurn}.
   *
   * The phase row tracks `execute → verify → execute` (loop) or
   * `execute → verify → report` so external observers (UI, telemetry,
   * debug logs) see the verification phase explicitly.
   */
  private async runStreamingLoop(args: {
    operatorAgent: OperatorAgentRow;
    systemBlocks: Anthropic.TextBlockParam[];
    messages: Anthropic.MessageParam[];
    turnId: string;
    channelId: string;
    callerId: string;
    workflowId: string;
    usage: UsageAccumulator;
    quotas: TurnQuotaTracker;
    /**
     * Non-trivial turn flag (M8 D17). When `true` the dispatch site
     * enforces the state-mutation guard against
     * {@link STATE_MUTATING_TOOLS}: any such tool dispatched before the
     * turn row carries a `planId` aborts the turn with
     * {@link PLAN_REQUIRED_BEFORE_STATE_MUTATION}. Trivial turns disable
     * the guard.
     */
    requirePlan: boolean;
    onToolCall: () => void;
  }): Promise<StreamingLoopResult> {
    let messages = args.messages.slice();
    let accumulatedText = '';
    let thinkingBuffer = '';
    let thinkingMessageId: string | null = null;
    let totalToolCalls = 0;
    /**
     * Verify auto-inject (D12) state.
     *
     * - `verifyIterations` increments once per round in which a patch was
     *   applied AND validation reported errors. When it exceeds
     *   {@link MAX_VERIFY_ITERATIONS} the turn is hard-failed.
     * - `phasePosition` tracks where the phase machine row currently sits
     *   so we can advance `execute → verify → execute` correctly across
     *   rounds without double-transitioning.
     */
    let verifyIterations = 0;
    let phasePosition: 'execute' | 'verify' = 'execute';

    const tools = this.deps.toolRegistry.list({
      channelId: args.channelId,
      workflowId: args.workflowId,
      turnId: args.turnId,
      callerId: args.callerId,
    });

    while (true) {
      if (totalToolCalls >= this.maxToolCallsPerTurn) {
        throw new Error(`exceeded max tool calls per turn (${this.maxToolCallsPerTurn})`);
      }

      // Per-round AbortController so the loop can stop the in-flight
      // Anthropic stream when `ask_user` lands (M8 D15). The SDK forwards
      // `signal` to its underlying SSE handle; aborting it terminates the
      // HTTP read even if `finalMessage()` would otherwise still be
      // pending. We construct a fresh controller every round so a
      // suspension caused by an earlier round doesn't leak into a later
      // one.
      const streamController = new AbortController();
      const stream = this.deps.anthropic.messages.stream(
        {
          model: args.operatorAgent.model,
          max_tokens: 8192,
          thinking:
            args.operatorAgent.thinkingBudget > 0
              ? { type: 'enabled', budget_tokens: args.operatorAgent.thinkingBudget }
              : { type: 'disabled' },
          system: args.systemBlocks,
          messages,
          tools: tools as Anthropic.ToolUnion[],
        },
        { signal: streamController.signal },
      );

      // Reset per-iteration text accumulators (text_deltas only ever pertain
      // to the current model response; we capture them anew each round).
      let roundText = '';
      // Reset per-iteration thinking buffer too.
      thinkingBuffer = '';

      for await (const ev of stream) {
        if (ev.type !== 'content_block_delta') continue;
        if (ev.delta.type === 'text_delta') {
          roundText += ev.delta.text;
        } else if (ev.delta.type === 'thinking_delta') {
          thinkingBuffer += ev.delta.thinking;
        }
      }

      const final = await stream.finalMessage();

      // Token accounting from the SDK's reported usage on the final message.
      const u = final.usage;
      args.usage.inputTokens += u.input_tokens ?? 0;
      args.usage.outputTokens += u.output_tokens ?? 0;
      args.usage.cacheReadTokens += u.cache_read_input_tokens ?? 0;
      args.usage.cacheCreationTokens += u.cache_creation_input_tokens ?? 0;

      // Extended-thinking tokens come from the thinking blocks in the
      // assistant content; usage.thinking_tokens is not part of the public
      // Usage shape. Approximate by summing the lengths of any thinking
      // blocks. (Replace with proper tokenizer in M8.)
      const thinkingTokensThisRound = approximateThinkingTokens(final.content);
      args.usage.thinkingTokens += thinkingTokensThisRound;

      // Persist any thinking text we observed this round as a single
      // collapsible system message, lazy-created on first non-empty round.
      if (thinkingBuffer.length > 0) {
        if (thinkingMessageId === null) {
          const meta: OperatorThinkingMessageMetadata = {
            operatorThinking: { turnId: args.turnId, totalTokens: thinkingTokensThisRound },
          };
          const msg = this.deps.channelService.addConversationMessage(
            args.channelId,
            'system',
            thinkingBuffer,
            meta as unknown as Record<string, unknown>,
          );
          thinkingMessageId = msg.id;
        } else {
          // Append rounds 2+ to the existing thinking message via re-write
          // through the same metadata key so the client can detect it. The
          // ChannelService API lacks an in-place edit; we post a follow-up
          // message instead so each round is visible.
          const meta: OperatorThinkingMessageMetadata = {
            operatorThinking: { turnId: args.turnId, totalTokens: thinkingTokensThisRound },
          };
          this.deps.channelService.addConversationMessage(
            args.channelId,
            'system',
            thinkingBuffer,
            meta as unknown as Record<string, unknown>,
          );
        }
      }

      this.logger.info({
        event: 'operator_anthropic_call',
        turnId: args.turnId,
        inputTokens: u.input_tokens ?? 0,
        outputTokens: u.output_tokens ?? 0,
        cacheReadTokens: u.cache_read_input_tokens ?? 0,
        cacheCreationTokens: u.cache_creation_input_tokens ?? 0,
        thinkingTokens: thinkingTokensThisRound,
        toolUseBlocks: final.content.filter((b) => b.type === 'tool_use').length,
        stopReason: final.stop_reason,
      });
      this.deps.metrics?.addCacheReadTokens(u.cache_read_input_tokens ?? 0);

      const toolUseBlocks = final.content.filter(
        (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use',
      );

      if (toolUseBlocks.length === 0) {
        // Done — final round. Use this round's text as the canonical answer,
        // but if it's empty (e.g. model returned only a tool result with
        // stop_reason `end_turn`), fall back to the accumulated text from
        // earlier rounds (rare; tool-only responses don't usually happen).
        accumulatedText = roundText.length > 0 ? roundText : accumulatedText;
        return { kind: 'completed', finalText: accumulatedText };
      }

      // Keep the assistant turn's content (including thinking + tool_use)
      // in the message history so the next request can carry it forward.
      messages = messages.concat({
        role: 'assistant',
        content: final.content as Anthropic.ContentBlockParam[],
      });

      const toolResultsContent: Anthropic.ToolResultBlockParam[] = [];
      let patchAppliedThisRound = false;
      /**
       * Set when a tool returned `{ status: 'awaiting_user', questionId }`
       * (M8 D15 — `ask_user`). After all blocks in this round have been
       * dispatched we transition the turn to `awaiting_user`, abort the
       * in-flight Anthropic stream, and return `{ kind: 'suspended' }`.
       * Only the first awaiting_user wins — the single-pending-question
       * invariant is enforced at the question service layer.
       */
      let suspendOnToolUseId: string | null = null;
      let suspendOnQuestionId: string | null = null;
      for (const block of toolUseBlocks) {
        totalToolCalls++;
        args.onToolCall();
        if (totalToolCalls > this.maxToolCallsPerTurn) {
          throw new Error(`exceeded max tool calls per turn (${this.maxToolCallsPerTurn})`);
        }

        // M8 D17 state-mutation guard. On non-trivial turns, refuse to
        // dispatch any tool in {@link STATE_MUTATING_TOOLS} until the turn
        // row carries a `planId` (written by the `set_plan` tool). Read
        // the row fresh on each gated call so a `set_plan` invocation
        // earlier in the *same round* unlocks subsequent mutation calls
        // immediately. Failing this check throws an Error whose message is
        // the stable {@link PLAN_REQUIRED_BEFORE_STATE_MUTATION} code; the
        // outer `startTurn` catch records it on the failed turn row.
        if (args.requirePlan && STATE_MUTATING_TOOLS.has(block.name)) {
          const row = this.deps.db
            .select({ planId: operatorTurns.planId })
            .from(operatorTurns)
            .where(eq(operatorTurns.id, args.turnId))
            .all()[0];
          if (!row?.planId) {
            this.logger.warn({
              event: 'operator_plan_required_violation',
              turnId: args.turnId,
              tool: block.name,
            });
            throw new Error(PLAN_REQUIRED_BEFORE_STATE_MUTATION);
          }
        }

        // Surface this tool call as a live, collapsible activity line the
        // instant it is dispatched, so the user watches the operator work
        // instead of staring at a silent gap. Patched with the outcome once
        // the dispatch resolves (below). `verifyErrorsForUser` carries any
        // synthetic graph_validate failures so the line can show *why* a
        // graph edit was rejected.
        const toolMsgId = this.startToolActivity(args.channelId, args.turnId, block);
        let verifyErrorsForUser: readonly string[] = [];

        const r = await this.deps.toolRegistry.dispatchAnthropicToolUse(
          block,
          {
            channelId: args.channelId,
            workflowId: args.workflowId,
            turnId: args.turnId,
            callerId: args.callerId,
            operatorId: args.operatorAgent.id,
            quotas: args.quotas,
          },
        );
        this.deps.metrics?.incToolCall(block.name, r.result.ok ? 'ok' : 'err');

        // M8 D15: `ask_user` returns `{ ok: true, result: { status:
        // 'awaiting_user', questionId } }` to signal that the model
        // requested a clarifying answer and the turn must pause. We
        // capture the tool_use_id here and finish dispatching the
        // round's remaining blocks (so the model still sees every
        // tool_use paired with a tool_result on resume); then after the
        // round we transition the turn to `awaiting_user`, abort the
        // stream, and return `suspended`.
        const awaitingQuestionId = extractAwaitingQuestionId(r.result);
        if (awaitingQuestionId !== null && suspendOnToolUseId === null) {
          suspendOnToolUseId = r.toolUseId;
          suspendOnQuestionId = awaitingQuestionId;
          this.logger.info({
            event: 'operator_awaiting_user_detected',
            turnId: args.turnId,
            tool: block.name,
            toolUseId: r.toolUseId,
            questionId: awaitingQuestionId,
          });
        }

        // Detect patch application by inspecting the tool's MCP-shaped
        // result. Graph-mutation tools (propose_graph_patch,
        // apply_graph_patch_safe) wrap their domain payload in
        // `{ ok: true, result: { status: 'applied', newVersion, auditId } }`.
        // Any other shape (`stale_version`, `awaiting_approval`,
        // `validation_error`, `destructive_rejected`, `forbidden`, ...) is a
        // no-op for verify purposes — those cases didn't change the graph.
        const patchResultStatus = extractAppliedStatus(r.result);
        let resultForModel: unknown = r.result;
        if (patchResultStatus === 'applied') {
          patchAppliedThisRound = true;
          // Mark phase = `verify` for the duration of validation so external
          // observers see the framework is holding control. We post the
          // header once per round (the transition is a no-op on the second
          // applied patch in a single round; canTransition will throw if
          // we already moved to verify).
          if (phasePosition === 'execute') {
            this.deps.phaseMachine.transition(args.turnId, 'verify');
            phasePosition = 'verify';
            this.logger.info({
              event: 'operator_phase_transition',
              turnId: args.turnId,
              to: 'verify',
            });
          }
          // Run graph_validate synthetically (D12). On error, the model
          // sees the validation errors merged into the patch tool's result
          // and is given another chance to fix; on success we annotate
          // with `verify.ok: true` so the model knows the new state is
          // healthy.
          const errors = this.runVerifyValidation(args.workflowId);
          if (errors.length > 0) {
            verifyIterations++;
            this.logger.warn({
              event: 'operator_verify_failed',
              turnId: args.turnId,
              iteration: verifyIterations,
              tool: block.name,
              errors,
            });
            // Annotate the tool result with verify errors. Use a structural
            // wrapper so the model can distinguish verify feedback from the
            // tool's own payload.
            resultForModel = {
              ...(r.result.ok ? { ok: true, result: r.result.result } : r.result),
              verify: { ok: false, errors },
            };
            verifyErrorsForUser = errors;
            if (verifyIterations > MAX_VERIFY_ITERATIONS) {
              // Finalize the activity line before bailing so the user sees the
              // failing validation rather than a line stuck on the spinner.
              this.finishToolActivity(toolMsgId, args.turnId, block, r.result, errors);
              throw new Error(
                `verify_loop_exceeded: ${MAX_VERIFY_ITERATIONS} iterations failed validation`,
              );
            }
          } else {
            this.logger.info({
              event: 'operator_verify_ok',
              turnId: args.turnId,
              tool: block.name,
            });
            resultForModel = {
              ...(r.result.ok ? { ok: true, result: r.result.result } : r.result),
              verify: { ok: true },
            };
          }
        }

        // Patch the activity line with the outcome (spinner → ✓ / ✗). For an
        // applied-then-validated patch this reflects the verify result, so a
        // graph edit that failed validation shows as failed even though the
        // tool call itself returned ok.
        this.finishToolActivity(toolMsgId, args.turnId, block, r.result, verifyErrorsForUser);

        toolResultsContent.push({
          type: 'tool_result',
          tool_use_id: r.toolUseId,
          content: JSON.stringify(resultForModel),
          is_error: !r.result.ok,
        });
      }

      // If we entered `verify` for this round, return to `execute` before
      // handing control back to the model so its next response is recorded
      // in the right phase. (When the loop terminates after a round that
      // ended in `verify`, the post-loop transition `execute → report`
      // still runs from `execute` because we always exit verify before the
      // next iteration — including the iteration that turns out to be
      // terminal.)
      if (patchAppliedThisRound && phasePosition === 'verify') {
        this.deps.phaseMachine.transition(args.turnId, 'execute');
        phasePosition = 'execute';
        this.logger.info({
          event: 'operator_phase_transition',
          turnId: args.turnId,
          to: 'execute',
        });
      }

      // M8 D15: if any tool returned `awaiting_user`, suspend the turn.
      // The phase machine persists `pending_tool_use_id` atomically with
      // the `awaiting_user` phase change so the resume path can later
      // synthesize the matching `tool_result`. We abort the Anthropic
      // stream handle explicitly — in the common case `finalMessage()`
      // has already resolved by the time we get here, so abort() is a
      // no-op on the SSE side; the call still serves as the canonical
      // "the in-flight stream is no longer wanted" signal and exercises
      // the underlying SDK plumbing.
      //
      // Note: we deliberately drop `toolResultsContent` for this round.
      // The synthesized tool_result on resume (built from the
      // pendingToolUseId + the user's answer) is the canonical pairing
      // the model will see — replaying the in-loop result would either
      // duplicate that pairing (corrupt history) or mismatch if any other
      // tool ran alongside ask_user. The single-ask_user invariant means
      // toolResultsContent has at most one entry here anyway.
      if (suspendOnToolUseId !== null) {
        this.deps.phaseMachine.transition(args.turnId, 'awaiting_user', {
          questionId: suspendOnQuestionId ?? undefined,
          pendingToolUseId: suspendOnToolUseId,
        });
        streamController.abort();
        this.logger.info({
          event: 'operator_phase_transition',
          turnId: args.turnId,
          to: 'awaiting_user',
          pendingToolUseId: suspendOnToolUseId,
          questionId: suspendOnQuestionId,
        });
        return { kind: 'suspended' };
      }

      messages = messages.concat({ role: 'user', content: toolResultsContent });

      // Carry round text forward so a multi-round conversation that ends
      // with text in an early round still surfaces it in the final answer
      // when the last round contributes empty text.
      if (roundText.length > 0) accumulatedText = roundText;
    }
  }
}

/**
 * Inspect a tool result for the `{ status: 'applied' }` marker emitted by
 * graph-mutation tools (D11, D17). Returns the status string when present
 * (so callers can distinguish `applied` from other status values like
 * `awaiting_approval` and `stale_version`), otherwise null.
 *
 * The wrapping `ToolResult` type is `{ ok: true, result: <payload> } | { ok: false, error, ... }`;
 * we only inspect the success branch — a tool that errored cannot have
 * applied a patch.
 */
function extractAppliedStatus(result: import('@runhq/server-protocol').ToolResult): string | null {
  if (!result.ok) return null;
  const payload = result.result as Record<string, unknown> | null | undefined;
  if (!payload || typeof payload !== 'object') return null;
  const status = (payload as { status?: unknown }).status;
  return typeof status === 'string' ? status : null;
}

/**
 * Detect the `{ status: 'awaiting_user', questionId }` sentinel emitted by
 * the `ask_user` tool (M8 D15). Returns the `questionId` string when the
 * payload matches, `null` otherwise. Like {@link extractAppliedStatus} we
 * only inspect the success branch — a tool that errored cannot have
 * requested user input.
 */
function extractAwaitingQuestionId(
  result: import('@runhq/server-protocol').ToolResult,
): string | null {
  if (!result.ok) return null;
  const payload = result.result as Record<string, unknown> | null | undefined;
  if (!payload || typeof payload !== 'object') return null;
  if ((payload as { status?: unknown }).status !== 'awaiting_user') return null;
  const questionId = (payload as { questionId?: unknown }).questionId;
  return typeof questionId === 'string' ? questionId : null;
}

/**
 * Maximum characters of a tool result we surface in the chat activity line.
 * Tool payloads (e.g. a full graph from `graph_inspect`) can be large; the
 * model already received the untruncated result in-loop, so the human-facing
 * copy is bounded to keep the conversation lightweight and the collapsible
 * line readable.
 */
const TOOL_OUTPUT_PREVIEW_LIMIT = 4000;

/**
 * Build the human-facing `toolResult` blob for an operator tool-activity
 * message from the MCP-shaped {@link ToolResult}. Mirrors the legacy
 * agent-chat tool-result shape (`success` / `output` / `error` / `summary`)
 * so the existing collapsible tool-line renderer can display it unchanged.
 *
 * `verifyErrors` carries the synthetic `graph_validate` failures the loop
 * merges after a patch application (D12); surfacing them here is what lets a
 * user see *why* a graph edit was rejected instead of only seeing the model
 * silently retry.
 */
export function buildToolResultPreview(
  result: ToolResult,
  verifyErrors: readonly string[] = [],
): OperatorToolMessageMetadata['toolResult'] {
  if (!result.ok) {
    return { success: false, error: result.error, summary: result.error };
  }
  const verifyFailed = verifyErrors.length > 0;
  const payload = result.result;
  const status =
    payload && typeof payload === 'object'
      ? (payload as { status?: unknown }).status
      : undefined;
  const summaryParts: string[] = [];
  if (typeof status === 'string') summaryParts.push(status);
  if (verifyFailed) summaryParts.push(`validation: ${verifyErrors.length} error(s)`);

  let output: string;
  try {
    output = JSON.stringify(verifyFailed ? { ...((payload as object) ?? {}), verify: { ok: false, errors: verifyErrors } } : payload);
  } catch {
    output = String(payload);
  }
  if (output.length > TOOL_OUTPUT_PREVIEW_LIMIT) {
    output = `${output.slice(0, TOOL_OUTPUT_PREVIEW_LIMIT)}… (${output.length - TOOL_OUTPUT_PREVIEW_LIMIT} more chars)`;
  }
  return {
    // A verify failure means the graph edit did NOT durably succeed even
    // though the tool call itself returned ok — reflect that to the user.
    success: !verifyFailed,
    output,
    ...(summaryParts.length > 0 ? { summary: summaryParts.join(' · ') } : {}),
  };
}

/**
 * Approximate thinking tokens for accounting purposes by summing the
 * character lengths of any thinking blocks in a final assistant message
 * and dividing by 4. Replace with a real tokenizer in M8.
 */
function approximateThinkingTokens(content: readonly Anthropic.ContentBlock[]): number {
  let chars = 0;
  for (const block of content) {
    if (block.type === 'thinking') {
      chars += block.thinking.length;
    }
  }
  return Math.ceil(chars / 4);
}

// Suppress "unused" lint signal on the variant marker.
void ({} as ChatMessage);
