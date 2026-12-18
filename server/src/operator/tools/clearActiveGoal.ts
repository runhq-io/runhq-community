import { z } from 'zod';
import type {
  OperatorTool,
  ToolDefinition,
  ToolResult,
} from './ToolDefinition.js';

/**
 * Zod schema for `clear_active_goal` input.
 *
 * `reason` is documented for forward compatibility (the audit trail will
 * benefit from a short rationale) but is **not** persisted in V1 — clearing
 * is row-deletion only. Accepted at the boundary so the model can include
 * it without producing `invalid_input`; ignored on the way to the service.
 */
const clearActiveGoalSchema = z
  .object({
    reason: z.string().max(500).optional(),
  })
  .strict();

/**
 * Operator tool definition for `clear_active_goal` (M8 D20).
 *
 * Clears the channel's Active Goal (deletes the row). Idempotent — clearing
 * when no goal is set is a no-op. Emits `agent:active_goal` with
 * `goal: null` so clients can drop the header chip.
 */
const definition: ToolDefinition = {
  name: 'clear_active_goal',
  description:
    "Clear the channel's Active Goal. Idempotent. Use when the objective is complete or no longer relevant.",
  input_schema: {
    type: 'object',
    properties: {
      reason: {
        type: 'string',
        maxLength: 500,
        description:
          'Optional short rationale. Accepted for forward compatibility; not persisted in V1.',
      } as Record<string, unknown>,
    },
  },
};

export interface ClearActiveGoalArgs {
  /** Documented but not persisted in V1. See JSDoc on the tool. */
  reason?: string;
}

export interface ClearActiveGoalResult {
  cleared: true;
}

export const clearActiveGoalTool: OperatorTool<ClearActiveGoalArgs, ClearActiveGoalResult> = {
  definition,
  authorize(_args, ctx, services) {
    return services.hasChannelPermission(ctx.callerId, ctx.channelId, 'interact_agent');
  },
  async execute(args, ctx, services): Promise<ToolResult> {
    const parsed = clearActiveGoalSchema.safeParse(args);
    if (!parsed.success) {
      return { ok: false, error: 'invalid_input', details: parsed.error.flatten() };
    }
    if (!services.activeGoals) {
      return { ok: false, error: 'tool_not_wired', details: 'activeGoals service missing' };
    }
    services.activeGoals.clear(ctx.channelId);
    // Broadcast the cleared state. `null` is the wire signal for "no goal".
    services.emitActiveGoalChanged?.({ channelId: ctx.channelId, goal: null });
    return { ok: true, result: { cleared: true } };
  },
};
