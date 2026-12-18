import { eq } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import type { DrizzleDb } from '../db/index.js';
import { operatorPlans } from '../db/schema.js';
import type { ChannelService } from '../services/ChannelService.js';

/**
 * Maximum number of steps allowed in a single operator plan. Plans with more
 * than this many steps are rejected at the service boundary — beyond this
 * count the pinned plan card becomes unwieldy and the operator should split
 * work across multiple plans.
 */
export const PLAN_MAX_STEPS = 25;

/**
 * Maximum length (in characters) of an individual step description. Mirrors
 * the active-goal cap so step text stays single-glance readable on the pinned
 * card.
 */
export const PLAN_STEP_MAX_DESCRIPTION_LEN = 500;

/**
 * Maximum length (in characters) of the plan-level goal string. Matches
 * `ACTIVE_GOAL_MAX_LEN` so that plans posted alongside an active goal share
 * the same length budget.
 */
export const PLAN_GOAL_MAX_LEN = 500;

export type PlanStepStatus = 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';

export interface PlanStep {
  id: string;
  description: string;
  status: PlanStepStatus;
  evidence?: string;
}

export interface OperatorPlan {
  id: string;
  turnId: string;
  channelId: string;
  goal: string;
  steps: PlanStep[];
  messageId: string;
  createdAt: number;
  updatedAt: number;
}

export interface CreatePlanInput {
  turnId: string;
  channelId: string;
  goal: string;
  steps: { description: string }[];
}

export interface OperatorPlanServiceClock {
  now: () => number;
}

/**
 * Allowed step-status transitions. Terminal states (`done`, `skipped`,
 * `failed`) have no outgoing edges — once a step lands there, it stays.
 *
 *   pending      → in_progress | skipped | failed
 *   in_progress  → done | failed | skipped
 *
 * Any other (from, to) pair is rejected by `updateStep`.
 */
const STEP_TRANSITIONS: Readonly<Record<PlanStepStatus, ReadonlySet<PlanStepStatus>>> = {
  pending: new Set<PlanStepStatus>(['in_progress', 'skipped', 'failed']),
  in_progress: new Set<PlanStepStatus>(['done', 'failed', 'skipped']),
  done: new Set<PlanStepStatus>(),
  skipped: new Set<PlanStepStatus>(),
  failed: new Set<PlanStepStatus>(),
};

export class PlanNotFoundError extends Error {
  constructor(id: string) {
    super(`operator plan not found: ${id}`);
    this.name = 'PlanNotFoundError';
  }
}

export class PlanStepNotFoundError extends Error {
  constructor(planId: string, stepId: string) {
    super(`step not found: ${stepId} (plan ${planId})`);
    this.name = 'PlanStepNotFoundError';
  }
}

export class IllegalStepTransitionError extends Error {
  constructor(stepId: string, from: PlanStepStatus, to: PlanStepStatus) {
    super(`illegal step transition for ${stepId}: ${from} → ${to}`);
    this.name = 'IllegalStepTransitionError';
  }
}

/**
 * CRUD over `operator_plans` plus the side-effect of posting / updating the
 * pinned plan card in the channel conversation. The card is a regular
 * `system`-role chat message with `metadata.cardKind === 'operator_plan'` and
 * a JSON-serialized `planSnapshot` so the client can render the card without
 * a separate fetch.
 *
 * Calls into the DB are minimal — each update reads the plan, mutates the
 * `stepsJson` blob, persists it, and patches the message metadata in place.
 * No transactions are required: the chat message and the plan row are
 * eventually-consistent (the row is the source of truth; the card is a
 * rendering of it). If the message update fails the row update is still
 * committed and a subsequent `getPlan` will produce the right snapshot.
 */
export class OperatorPlanService {
  private readonly clock: OperatorPlanServiceClock;

  constructor(
    private readonly db: DrizzleDb,
    private readonly channelService: ChannelService,
    clock?: OperatorPlanServiceClock,
  ) {
    this.clock = clock ?? { now: () => Date.now() };
  }

  createPlan(input: CreatePlanInput): OperatorPlan {
    const goal = input.goal.trim();
    if (goal.length === 0) {
      throw new Error('plan goal must be a non-empty string');
    }
    if (goal.length > PLAN_GOAL_MAX_LEN) {
      throw new Error(
        `plan goal exceeds maximum length of ${PLAN_GOAL_MAX_LEN} characters`,
      );
    }
    if (input.steps.length === 0) {
      throw new Error('plan must contain at least one step');
    }
    if (input.steps.length > PLAN_MAX_STEPS) {
      throw new Error(
        `plan exceeds max step count of ${PLAN_MAX_STEPS} (got ${input.steps.length})`,
      );
    }
    const steps: PlanStep[] = input.steps.map((s, idx) => {
      const desc = s.description.trim();
      if (desc.length === 0) {
        throw new Error(`step ${idx} description must be non-empty`);
      }
      if (desc.length > PLAN_STEP_MAX_DESCRIPTION_LEN) {
        throw new Error(
          `step ${idx} description exceeds maximum length of ${PLAN_STEP_MAX_DESCRIPTION_LEN} characters`,
        );
      }
      return {
        id: ids.planStep(),
        description: desc,
        status: 'pending',
      };
    });

    const planId = ids.operatorPlan();
    const now = this.clock.now();

    // Post the pinned card first so we have its messageId to persist on the
    // row. If the row-insert fails we'll be left with an orphan card, but
    // posting a chat message is non-failing in practice (single insert against
    // a local SQLite); the inverse (row first, card-post fails) would leave
    // the row without a renderable card, which is worse.
    const snapshot = { id: planId, goal, steps };
    const message = this.channelService.addConversationMessage(
      input.channelId,
      'system',
      this.renderCardBody(goal, steps),
      {
        cardKind: 'operator_plan',
        planSnapshot: JSON.stringify(snapshot),
        senderId: 'system:operator',
        senderName: 'Operator',
      },
    );

    this.db
      .insert(operatorPlans)
      .values({
        id: planId,
        turnId: input.turnId,
        channelId: input.channelId,
        goal,
        stepsJson: JSON.stringify(steps),
        messageId: message.id,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    return {
      id: planId,
      turnId: input.turnId,
      channelId: input.channelId,
      goal,
      steps,
      messageId: message.id,
      createdAt: now,
      updatedAt: now,
    };
  }

  updateStep(
    planId: string,
    stepId: string,
    nextStatus: PlanStepStatus,
    evidence?: string,
  ): OperatorPlan {
    const row = this.db
      .select()
      .from(operatorPlans)
      .where(eq(operatorPlans.id, planId))
      .all()[0];
    if (!row) {
      throw new PlanNotFoundError(planId);
    }
    const steps: PlanStep[] = JSON.parse(row.stepsJson);
    const idx = steps.findIndex((s) => s.id === stepId);
    if (idx === -1) {
      throw new PlanStepNotFoundError(planId, stepId);
    }
    const current = steps[idx].status;
    const allowed = STEP_TRANSITIONS[current];
    if (!allowed.has(nextStatus)) {
      throw new IllegalStepTransitionError(stepId, current, nextStatus);
    }

    steps[idx] = {
      ...steps[idx],
      status: nextStatus,
      ...(evidence !== undefined ? { evidence } : {}),
    };

    const now = this.clock.now();
    this.db
      .update(operatorPlans)
      .set({
        stepsJson: JSON.stringify(steps),
        updatedAt: now,
      })
      .where(eq(operatorPlans.id, planId))
      .run();

    // Patch the pinned card metadata in place. updateMessageMetadata merges,
    // so passing the new snapshot keeps the other fields (cardKind, sender)
    // intact.
    const snapshot = { id: planId, goal: row.goal, steps };
    this.channelService.updateMessageMetadata(row.messageId, {
      cardKind: 'operator_plan',
      planSnapshot: JSON.stringify(snapshot),
      senderId: 'system:operator',
      senderName: 'Operator',
    });

    return {
      id: row.id,
      turnId: row.turnId,
      channelId: row.channelId,
      goal: row.goal,
      steps,
      messageId: row.messageId,
      createdAt: row.createdAt,
      updatedAt: now,
    };
  }

  getPlan(planId: string): OperatorPlan | undefined {
    const row = this.db
      .select()
      .from(operatorPlans)
      .where(eq(operatorPlans.id, planId))
      .all()[0];
    if (!row) return undefined;
    const steps: PlanStep[] = JSON.parse(row.stepsJson);
    return {
      id: row.id,
      turnId: row.turnId,
      channelId: row.channelId,
      goal: row.goal,
      steps,
      messageId: row.messageId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  /**
   * Plain-text fallback for clients that don't render the `operator_plan`
   * card. Kept short — the metadata snapshot is the canonical representation.
   */
  private renderCardBody(goal: string, steps: PlanStep[]): string {
    const lines = [`Plan: ${goal}`];
    steps.forEach((s, i) => {
      lines.push(`${i + 1}. [${s.status}] ${s.description}`);
    });
    return lines.join('\n');
  }
}
