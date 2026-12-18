import { z } from 'zod';
import {
  PLAN_GOAL_MAX_LEN,
  PLAN_MAX_STEPS,
  PLAN_STEP_MAX_DESCRIPTION_LEN,
} from '../OperatorPlanService.js';
import type {
  OperatorTool,
  ToolDefinition,
  ToolResult,
} from './ToolDefinition.js';

/**
 * Zod schema for `set_plan` input. The length / count caps mirror the
 * constants on {@link OperatorPlanService} (`PLAN_GOAL_MAX_LEN`,
 * `PLAN_STEP_MAX_DESCRIPTION_LEN`, `PLAN_MAX_STEPS`) so the model gets a
 * structured `invalid_input` at the tool boundary rather than a generic
 * `internal` from the service. `.trim()`-based emptiness is checked at the
 * service layer; we still reject all-whitespace strings here so callers see a
 * predictable rejection without a round-trip to the service.
 */
const setPlanSchema = z
  .object({
    goal: z
      .string()
      .min(1, 'goal must be a non-empty string')
      .max(
        PLAN_GOAL_MAX_LEN,
        `goal exceeds maximum length of ${PLAN_GOAL_MAX_LEN} characters`,
      )
      .refine((s) => s.trim().length > 0, 'goal must be a non-empty string'),
    steps: z
      .array(
        z
          .object({
            description: z
              .string()
              .min(1, 'step description must be a non-empty string')
              .max(
                PLAN_STEP_MAX_DESCRIPTION_LEN,
                `step description exceeds maximum length of ${PLAN_STEP_MAX_DESCRIPTION_LEN} characters`,
              )
              .refine(
                (s) => s.trim().length > 0,
                'step description must be a non-empty string',
              ),
          })
          .strict(),
      )
      .min(1, 'plan must contain at least one step')
      .max(
        PLAN_MAX_STEPS,
        `plan exceeds max step count of ${PLAN_MAX_STEPS}`,
      ),
  })
  .strict();

/**
 * Operator tool definition for `set_plan` (M8 D17).
 *
 * Pins a single chat message of variant `operator_plan` for the current turn
 * and writes the corresponding `operator_plans` row. Exactly one plan per
 * turn — re-invoking the tool inside the same turn returns
 * `plan_already_set`. The pinned message id and plan id are persisted onto
 * the `operator_turns` row so subsequent `update_plan_step` calls can
 * authorise themselves against the turn scope.
 */
const definition: ToolDefinition = {
  name: 'set_plan',
  description:
    "Pin a Plan for this turn: a goal plus 1–25 ordered steps the operator will execute. Renders as a single pinned `operator_plan` chat card; only one plan per turn. Call before any state-mutating tool in a non-trivial turn. Use `update_plan_step` to advance steps as work progresses.",
  input_schema: {
    type: 'object',
    properties: {
      goal: {
        type: 'string',
        minLength: 1,
        maxLength: PLAN_GOAL_MAX_LEN,
        description:
          'Human-readable plan goal. Trimmed; must be non-empty after trim.',
      } as Record<string, unknown>,
      steps: {
        type: 'array',
        minItems: 1,
        maxItems: PLAN_MAX_STEPS,
        items: {
          type: 'object',
          properties: {
            description: {
              type: 'string',
              minLength: 1,
              maxLength: PLAN_STEP_MAX_DESCRIPTION_LEN,
              description:
                'Single-sentence description of the step. Trimmed; must be non-empty after trim.',
            },
          },
          required: ['description'],
        },
        description: 'Ordered list of plan steps (1–25 items).',
      } as Record<string, unknown>,
    },
    required: ['goal', 'steps'],
  },
};

export interface SetPlanArgs {
  goal: string;
  steps: { description: string }[];
}

export interface SetPlanResult {
  planId: string;
  stepIds: string[];
}

export const setPlanTool: OperatorTool<SetPlanArgs, SetPlanResult> = {
  definition,
  authorize(_args, ctx, services) {
    return services.hasChannelPermission(ctx.callerId, ctx.channelId, 'interact_agent');
  },
  async execute(args, ctx, services): Promise<ToolResult> {
    const parsed = setPlanSchema.safeParse(args);
    if (!parsed.success) {
      return { ok: false, error: 'invalid_input', details: parsed.error.flatten() };
    }
    if (!services.plans) {
      return { ok: false, error: 'tool_not_wired', details: 'plans service missing' };
    }
    if (!services.turns) {
      return { ok: false, error: 'tool_not_wired', details: 'turns accessor missing' };
    }

    // Turn-scope guard: refuse to overwrite an existing plan inside the same
    // turn. The spec's invariant is "one plan per turn"; re-pinning would
    // either orphan the prior plan or cause the pinned card to drift. The
    // model is expected to use `update_plan_step` for in-turn revisions.
    const turn = services.turns.get(ctx.turnId);
    if (!turn) {
      return {
        ok: false,
        error: 'tool_not_wired',
        details: `turn not found: ${ctx.turnId}`,
      };
    }
    if (turn.planId) {
      return {
        ok: false,
        error: 'plan_already_set',
        details: { planId: turn.planId },
      };
    }

    try {
      const plan = services.plans.createPlan({
        turnId: ctx.turnId,
        channelId: ctx.channelId,
        goal: parsed.data.goal,
        steps: parsed.data.steps,
      });
      services.turns.update(ctx.turnId, {
        planId: plan.id,
        planMessageId: plan.messageId,
      });
      return {
        ok: true,
        result: {
          planId: plan.id,
          stepIds: plan.steps.map((s) => s.id),
        },
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, error: 'invalid_input', details: { message } };
    }
  },
};
