import { eq } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import * as schema from '../db/schema.js';
import { operatorTurns, type OperatorTurnRow } from '../db/schema.js';
import type { OperatorPhase, OperatorPhaseMessageMetadata } from '@runhq/server-protocol';
import type { ChannelService } from '../services/ChannelService.js';

/**
 * Phase header strings posted as `system` messages on transition.
 *
 * Server-side rendering is plain English; client-side i18n applies to UI
 * presentation only (already shipped in M3 for chat translation). `completed`
 * intentionally maps to `null` — the assistant's report message is the signal
 * that the turn is done, so we don't post a redundant phase header.
 */
const PHASE_HEADER_TEMPLATES: Record<OperatorPhase, string | null> = {
  understand: '▸ Understanding…',
  plan: '▸ Planning…',
  execute: '▸ Executing…',
  verify: '▸ Verifying…',
  report: '▸ Reporting…',
  awaiting_user: '▸ Waiting for input',
  awaiting_approval: '▸ Awaiting approval',
  failed: '▸ Turn failed',
  cancelled: '▸ Turn cancelled',
  completed: null,
};

/**
 * M8 transition table.
 *
 * M5 shipped `understand → execute → report → completed`. M6 inserted an
 * optional `verify` phase between `execute` and `report`: after the streaming
 * loop applies any patch, the framework auto-runs `graph_validate`; on success
 * the turn advances `verify → report`; on failure it loops back
 * `verify → execute` (up to {@link MAX_VERIFY_ITERATIONS} retries) so the
 * model can issue a corrective patch.
 *
 * M8 (D17) inserts an optional `plan` phase between `understand` and
 * `execute`. The streaming loop transitions `understand → plan` for
 * non-trivial turns (see `OperatorService.classifyTurn`) and posts a
 * synthetic instruction telling the model it must call `set_plan` before any
 * state-mutating tool. The downstream state-mutation guard (in
 * `OperatorService.runStreamingLoop`) enforces this by aborting the turn
 * with `plan_required_before_state_mutation` if a mutation tool fires
 * without a `planId` recorded on the turn row. Trivial turns skip `plan`
 * entirely (`understand → execute`).
 *
 * The `awaiting_*` exit edges remain placeholders for M8 (ask_user) and the
 * M6 approval-card flow.
 *
 * Any phase → `failed` | `cancelled` is always allowed and handled
 * separately in {@link OperatorPhaseMachine.canTransition}.
 */
const M8_TRANSITIONS: Record<OperatorPhase, OperatorPhase[]> = {
  understand: ['plan', 'execute'],
  plan: ['execute'],
  execute: ['verify', 'report', 'awaiting_user'],
  verify: ['execute', 'report'],
  report: ['completed'],
  // D15: only `execute` is a legal forward edge — resume from a user answer
  // funnels the turn back through the streaming loop. Direct exits to
  // `done`/`completed`/`report` are explicitly rejected; the only terminal
  // edges are the always-allowed `failed` (expire/cancel) and `cancelled`
  // (cancel) handled in {@link canTransition}.
  awaiting_user: ['execute'],
  awaiting_approval: [],
  failed: [],
  cancelled: [],
  completed: [],
};

/**
 * Maximum number of `verify` iterations per turn. After this many failed
 * `graph_validate` rounds the turn is hard-failed with `verify_loop_exceeded`
 * — the framework will not let the model thrash on a broken graph
 * indefinitely.
 */
export const MAX_VERIFY_ITERATIONS = 3;

export class IllegalPhaseTransitionError extends Error {
  constructor(public readonly from: OperatorPhase, public readonly to: OperatorPhase) {
    super(`Illegal operator phase transition: ${from} → ${to}`);
    this.name = 'IllegalPhaseTransitionError';
  }
}

export interface OperatorPhaseMachineDeps {
  db: BetterSQLite3Database<typeof schema>;
  channelService: ChannelService;
  /** Test-only injection point. Defaults to `Date.now`. */
  clock?: () => number;
}

export interface PhaseTransitionContext {
  /** Optional error message; appended to the phase header body for `failed`. */
  error?: string;
  /**
   * Operator user-question id, attached when transitioning into
   * `awaiting_user`. The phase machine itself does not persist this — the
   * question row is the source of truth (keyed by turnId) and Task 13's
   * resume path re-discovers it. Carried in the context for symmetry with
   * the ask_user tool's call signature and for future telemetry use.
   */
  questionId?: string;
  /**
   * Anthropic tool_use_id of the `ask_user` tool call that triggered the
   * pause. Persisted on `operator_turns.pending_tool_use_id` when
   * transitioning into `awaiting_user`, so the resume path (Task 13) can
   * synthesize the matching `tool_result` block once the user answers.
   * Cleared by {@link OperatorPhaseMachine.resumeFromQuestion}.
   */
  pendingToolUseId?: string;
}

/**
 * Validates and executes operator-turn phase transitions. Mutates only the
 * `phase` column on `operator_turns`; the lifecycle `status` column
 * (running → completed/failed/cancelled) is owned by the turn-lock helper
 * (`releaseTurnLock`). Posts a single `system` phase-header message per
 * transition, carrying an `operatorPhase` metadata key the client uses to
 * render headers and drive UI state.
 */
export class OperatorPhaseMachine {
  private readonly clock: () => number;

  constructor(private readonly deps: OperatorPhaseMachineDeps) {
    this.clock = deps.clock ?? (() => Date.now());
  }

  canTransition(from: OperatorPhase, to: OperatorPhase): boolean {
    if (to === 'failed' || to === 'cancelled') return true;
    return M8_TRANSITIONS[from].includes(to);
  }

  /**
   * Post the system header for the *current* phase of a turn, without
   * mutating the phase column. Used at turn start: `claimTurnLock` already
   * places the row in `understand`, so no transition is needed before
   * announcing the initial header.
   *
   * No-ops silently when the current phase has no template (e.g. `completed`).
   * Throws if `turnId` is unknown.
   */
  postCurrentPhaseHeader(turnId: string): OperatorTurnRow {
    const row = this.deps.db
      .select()
      .from(operatorTurns)
      .where(eq(operatorTurns.id, turnId))
      .all()[0];
    if (!row) {
      throw new Error(`OperatorPhaseMachine.postCurrentPhaseHeader: unknown turnId ${turnId}`);
    }
    const phase = row.phase as OperatorPhase;
    const template = PHASE_HEADER_TEMPLATES[phase];
    if (template !== null) {
      const occurredAt = this.clock();
      const metadata: OperatorPhaseMessageMetadata = {
        operatorPhase: { turnId, phase, occurredAt },
      };
      this.deps.channelService.addConversationMessage(
        row.channelId,
        'system',
        template,
        metadata as unknown as Record<string, unknown>,
      );
    }
    return row;
  }

  transition(turnId: string, next: OperatorPhase, ctx?: PhaseTransitionContext): OperatorTurnRow {
    const row = this.deps.db
      .select()
      .from(operatorTurns)
      .where(eq(operatorTurns.id, turnId))
      .all()[0];
    if (!row) {
      throw new Error(`OperatorPhaseMachine.transition: unknown turnId ${turnId}`);
    }
    const from = row.phase as OperatorPhase;
    if (!this.canTransition(from, next)) {
      throw new IllegalPhaseTransitionError(from, next);
    }

    const occurredAt = this.clock();

    // Update only the phase column. Lifecycle status is owned by releaseTurnLock.
    // Special-case: when entering `awaiting_user`, persist the ask_user
    // tool_use_id alongside the phase change so the resume path (Task 13)
    // can construct the matching `tool_result` block. A missing
    // `pendingToolUseId` is allowed (legacy / test callers may transition
    // without the payload) but will surface as a hard error at resume time.
    if (next === 'awaiting_user' && ctx?.pendingToolUseId !== undefined) {
      this.deps.db
        .update(operatorTurns)
        .set({ phase: next, pendingToolUseId: ctx.pendingToolUseId })
        .where(eq(operatorTurns.id, turnId))
        .run();
    } else {
      this.deps.db
        .update(operatorTurns)
        .set({ phase: next })
        .where(eq(operatorTurns.id, turnId))
        .run();
    }

    const template = PHASE_HEADER_TEMPLATES[next];
    if (template !== null) {
      const body = next === 'failed' && ctx?.error ? `${template}: ${ctx.error}` : template;
      const metadata: OperatorPhaseMessageMetadata = {
        operatorPhase: { turnId, phase: next, occurredAt },
      };
      this.deps.channelService.addConversationMessage(
        row.channelId,
        'system',
        body,
        metadata as unknown as Record<string, unknown>,
      );
    }

    const updated = this.deps.db
      .select()
      .from(operatorTurns)
      .where(eq(operatorTurns.id, turnId))
      .all()[0];
    return updated!;
  }

  /**
   * Resume a turn paused in `awaiting_user` once the user has answered the
   * pending `ask_user` question. Performs the `awaiting_user → execute`
   * phase transition (posting the standard `▸ Executing…` header), reads
   * the previously-persisted `pending_tool_use_id`, and clears it on the
   * row. The returned id is what `OperatorService.continueLoop` (Task 13)
   * uses to inject a matching `tool_result` block into the next Anthropic
   * call.
   *
   * Throws if the turn is not currently in `awaiting_user`, mirroring the
   * stricter precondition layer the lifecycle expects: the only legal way
   * out of `awaiting_user` toward an active run is through this method.
   * Callers that need to terminate a paused turn use
   * {@link expireQuestion} (timeout) or `transition(..., 'cancelled')`.
   *
   * Returns `null` for `pendingToolUseId` only if the awaiting_user phase
   * was entered without a payload — callers should treat that as a missing
   * invariant and surface an error rather than continuing silently.
   */
  resumeFromQuestion(turnId: string): { pendingToolUseId: string | null } {
    const row = this.deps.db
      .select()
      .from(operatorTurns)
      .where(eq(operatorTurns.id, turnId))
      .all()[0];
    if (!row) {
      throw new Error(`OperatorPhaseMachine.resumeFromQuestion: unknown turnId ${turnId}`);
    }
    if (row.phase !== 'awaiting_user') {
      throw new IllegalPhaseTransitionError(row.phase as OperatorPhase, 'execute');
    }

    const pendingToolUseId = row.pendingToolUseId ?? null;

    // Clear the pending id atomically with the phase change. Doing this
    // before the transition() call (which would otherwise overwrite only
    // the phase column) is the simplest correct ordering — once `phase` is
    // back to `execute`, the row is no longer "awaiting" anything, so the
    // pending id is dead state.
    this.deps.db
      .update(operatorTurns)
      .set({ pendingToolUseId: null })
      .where(eq(operatorTurns.id, turnId))
      .run();

    this.transition(turnId, 'execute');

    return { pendingToolUseId };
  }

  /**
   * Expire a turn paused in `awaiting_user` because the user did not answer
   * within the question TTL (24h, see {@link QUESTION_TTL_MS}). Performs
   * the `awaiting_user → failed` phase transition (posting the standard
   * `▸ Turn failed: question_expired` header), persists `question_expired`
   * to `operator_turns.error` directly — the lifecycle `status` column
   * remains in the caller's hands (the question-sweep loop calls
   * `releaseTurnLock` after this method returns), and posts a separate
   * i18n system message explaining the timeout in user-facing language.
   *
   * Throws if the turn is not currently in `awaiting_user`. Other phases
   * have their own failure paths and should not be funneled through here.
   */
  expireQuestion(turnId: string): OperatorTurnRow {
    const row = this.deps.db
      .select()
      .from(operatorTurns)
      .where(eq(operatorTurns.id, turnId))
      .all()[0];
    if (!row) {
      throw new Error(`OperatorPhaseMachine.expireQuestion: unknown turnId ${turnId}`);
    }
    if (row.phase !== 'awaiting_user') {
      throw new IllegalPhaseTransitionError(row.phase as OperatorPhase, 'failed');
    }

    const errorCode = 'question_expired';

    // Persist the error code directly on the row. The phase-machine layer
    // owns this write because the expire path runs from a sweep loop,
    // outside any turnLock context — there is no `releaseTurnLock` call
    // to set it for us. The lifecycle `status` is still `running` at this
    // point; the sweeper transitions it to `failed` after this method.
    this.deps.db
      .update(operatorTurns)
      .set({ error: errorCode, pendingToolUseId: null })
      .where(eq(operatorTurns.id, turnId))
      .run();

    const updated = this.transition(turnId, 'failed', { error: errorCode });

    // Post the user-facing explanation as a second system message. Plain
    // English body is the i18n fallback; clients with chat translation
    // re-render via `metadata.i18nKey` / `i18nParams`.
    this.deps.channelService.addConversationMessage(
      row.channelId,
      'system',
      'Operator gave up waiting for an answer (24h)',
      {
        i18nKey: 'operator_phase.question_expired_notice',
        i18nParams: { turnId },
      },
    );

    return updated;
  }
}
