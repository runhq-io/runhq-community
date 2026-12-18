import { z } from 'zod';
import { PLAN_STEP_MAX_DESCRIPTION_LEN } from '../OperatorPlanService.js';
import type {
  OperatorTool,
  ToolDefinition,
  ToolResult,
} from './ToolDefinition.js';

/**
 * Status values the model may transition a step *to*. `pending` is excluded
 * — steps start there at creation and never return; only post-pending states
 * are valid targets. The service additionally enforces transition legality
 * (e.g. cannot move a `done` step to `failed`); we let those errors surface
 * through as the model needs to see the actual reason.
 *
 * Evidence is capped at the same length as a step description so the
 * resulting plan card stays single-glance readable.
 */
const updatePlanStepSchema = z
  .object({
    planId: z.string().min(1, 'planId must be a non-empty string'),
    stepId: z.string().min(1, 'stepId must be a non-empty string'),
    status: z.enum(['in_progress', 'done', 'skipped', 'failed']),
    evidence: z
      .string()
      .max(
        PLAN_STEP_MAX_DESCRIPTION_LEN,
        `evidence exceeds maximum length of ${PLAN_STEP_MAX_DESCRIPTION_LEN} characters`,
      )
      .optional(),
  })
  .strict();

/**
 * Operator tool definition for `update_plan_step` (M8 D17).
 *
 * Advances a single step of the pinned plan and patches the
 * `cardKind === 'operator_plan'` chat message in place. Turn-scoped: the
 * tool refuses to mutate any plan that wasn't pinned by the current turn
 * (defends against the model accidentally referencing a `planId` from an
 * earlier turn's transcript). Bad transitions and unknown step ids surface
 * as `invalid_input` so the model can self-correct.
 */
const definition: ToolDefinition = {
  name: 'update_plan_step',
  description:
    "Update a single step of the current turn's pinned plan. `status` advances the step (pending→in_progress→done|failed|skipped). Optional `evidence` is a short note describing how the step was verified; surfaces under the step on the plan card. Errors if `planId` doesn't match the turn's pinned plan, or if the transition is illegal.",
  input_schema: {
    type: 'object',
    properties: {
      planId: {
        type: 'string',
        minLength: 1,
        description: 'Plan id returned by `set_plan` earlier in this turn.',
      } as Record<string, unknown>,
      stepId: {
        type: 'string',
        minLength: 1,
        description: 'Step id from the plan returned by `set_plan`.',
      } as Record<string, unknown>,
      status: {
        type: 'string',
        enum: ['in_progress', 'done', 'skipped', 'failed'],
        description:
          'New step status. Steps start at `pending`; valid targets are `in_progress` (begin work) and the terminal states `done` / `skipped` / `failed`.',
      } as Record<string, unknown>,
      evidence: {
        type: 'string',
        maxLength: PLAN_STEP_MAX_DESCRIPTION_LEN,
        description:
          'Optional short verification note (e.g. "inspected via graph_inspect"). Rendered under the step on the plan card.',
      } as Record<string, unknown>,
    },
    required: ['planId', 'stepId', 'status'],
  },
};

export interface UpdatePlanStepArgs {
  planId: string;
  stepId: string;
  status: 'in_progress' | 'done' | 'skipped' | 'failed';
  evidence?: string;
}

export interface UpdatePlanStepResult {
  ok: true;
}

export const updatePlanStepTool: OperatorTool<UpdatePlanStepArgs, UpdatePlanStepResult> = {
  definition,
  authorize(_args, ctx, services) {
    return services.hasChannelPermission(ctx.callerId, ctx.channelId, 'interact_agent');
  },
  async execute(args, ctx, services): Promise<ToolResult> {
    const parsed = updatePlanStepSchema.safeParse(args);
    if (!parsed.success) {
      return { ok: false, error: 'invalid_input', details: parsed.error.flatten() };
    }
    if (!services.plans) {
      return { ok: false, error: 'tool_not_wired', details: 'plans service missing' };
    }
    if (!services.turns) {
      return { ok: false, error: 'tool_not_wired', details: 'turns accessor missing' };
    }

    // Turn-scope guard. We don't trust the model's `planId` argument — only
    // accept it if it matches the plan pinned by this turn's `set_plan`. A
    // missing turn row (cancelled mid-flight) or absent planId is treated
    // the same as a mismatch: `plan_not_in_turn`.
    const turn = services.turns.get(ctx.turnId);
    if (!turn || !turn.planId || turn.planId !== parsed.data.planId) {
      return {
        ok: false,
        error: 'plan_not_in_turn',
        details: {
          message:
            'planId does not match the plan pinned by this turn; call set_plan first or check the id.',
          expected: turn?.planId ?? null,
          got: parsed.data.planId,
        },
      };
    }

    try {
      services.plans.updateStep(
        parsed.data.planId,
        parsed.data.stepId,
        parsed.data.status,
        parsed.data.evidence,
      );
      return { ok: true, result: { ok: true } };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, error: 'invalid_input', details: { message } };
    }
  },
};
