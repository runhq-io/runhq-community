import { z } from 'zod';
import { ACTIVE_GOAL_MAX_LEN } from '../ActiveGoalService.js';
import type {
  OperatorTool,
  ToolDefinition,
  ToolResult,
} from './ToolDefinition.js';

/**
 * Zod schema for `set_active_goal` input. The length cap mirrors
 * {@link ACTIVE_GOAL_MAX_LEN} on {@link ActiveGoalService}; we enforce it at
 * the tool boundary so the model gets `invalid_input` rather than a generic
 * `internal` from the service throwing. `goal` is trimmed by the service
 * itself; we still reject the all-whitespace case here so callers see a
 * structured rejection.
 */
const setActiveGoalSchema = z
  .object({
    goal: z
      .string()
      .min(1, 'goal must be a non-empty string')
      .max(
        ACTIVE_GOAL_MAX_LEN,
        `goal exceeds maximum length of ${ACTIVE_GOAL_MAX_LEN} characters`,
      )
      .refine((s) => s.trim().length > 0, 'goal must be a non-empty string'),
  })
  .strict();

/**
 * Operator tool definition for `set_active_goal` (M8 D20).
 *
 * Sets the channel's Active Goal — exactly one per channel. Replaces any
 * prior goal in a single upsert (the service guards the channel-unique
 * constraint). Emits `agent:active_goal` on the server event bus so the
 * client can update the channel header in real time.
 */
const definition: ToolDefinition = {
  name: 'set_active_goal',
  description:
    "Set the channel's Active Goal. Replaces any prior goal (one per channel) and surfaces in the channel header. Use to anchor a multi-turn objective the operator is pursuing.",
  input_schema: {
    type: 'object',
    properties: {
      goal: {
        type: 'string',
        minLength: 1,
        maxLength: ACTIVE_GOAL_MAX_LEN,
        description:
          'Human-readable goal statement. Trimmed; must be non-empty after trim.',
      } as Record<string, unknown>,
    },
    required: ['goal'],
  },
};

export interface SetActiveGoalArgs {
  goal: string;
}

export interface SetActiveGoalResult {
  goalId: string;
}

export const setActiveGoalTool: OperatorTool<SetActiveGoalArgs, SetActiveGoalResult> = {
  definition,
  authorize(_args, ctx, services) {
    return services.hasChannelPermission(ctx.callerId, ctx.channelId, 'interact_agent');
  },
  async execute(args, ctx, services): Promise<ToolResult> {
    const parsed = setActiveGoalSchema.safeParse(args);
    if (!parsed.success) {
      return { ok: false, error: 'invalid_input', details: parsed.error.flatten() };
    }
    if (!services.activeGoals) {
      return { ok: false, error: 'tool_not_wired', details: 'activeGoals service missing' };
    }
    if (!ctx.operatorId) {
      return { ok: false, error: 'tool_not_wired', details: 'operatorId missing on context' };
    }
    try {
      const row = services.activeGoals.set(ctx.channelId, parsed.data.goal, {
        actorKind: 'operator',
        actorId: ctx.operatorId,
      });
      // Best-effort broadcast — if the emitter isn't wired (e.g. in unit
      // tests that don't exercise the bus) the set still succeeds. The bus
      // is the source of truth for live UI updates; the goal row itself
      // is durable in SQLite regardless.
      services.emitActiveGoalChanged?.({ channelId: ctx.channelId, goal: row });
      return { ok: true, result: { goalId: row.id } };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, error: 'invalid_input', details: { message } };
    }
  },
};
