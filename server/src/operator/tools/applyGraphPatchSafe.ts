import { z } from 'zod';
import type { WorkflowPatch } from '@runhq/server-protocol';
import { classifyPatch } from '../../workflow/patchClassifier.js';
import { StaleVersionError, type WorkflowPatchService } from '../../workflow/patchService.js';
import { TurnQuotaTracker, QuotaExceededError } from '../quotas.js';
import type {
  OperatorTool,
  ToolDefinition,
  ToolResult,
} from './ToolDefinition.js';

export interface ApplyGraphPatchSafeContext {
  patchService: WorkflowPatchService;
  quotas: TurnQuotaTracker;
  operatorId: string;
  workflowId: string;
}

export type ApplyGraphPatchSafeResult =
  | { status: 'applied'; newVersion: number; auditId: string }
  | { status: 'destructive_rejected'; reason: string }
  | { status: 'stale_version'; currentVersion: number }
  | { status: 'validation_error'; error: string };

/**
 * Operator tool — apply a patch under the strict additive-only invariant.
 *
 * Acts as the fast path for confidently non-destructive edits: the model
 * promises (and the classifier verifies) that no op removes a node/edge or
 * shrinks a node's data record. Any destructive op short-circuits with
 * `destructive_rejected` so the model can re-route through
 * `propose_graph_patch` (which handles the approval gate).
 *
 * The quota counter is only incremented when the call is actually applied —
 * a rejected destructive call is a usage error, not a chargeable tool call.
 */
export async function applyGraphPatchSafe(
  input: { patch: WorkflowPatch },
  ctx: ApplyGraphPatchSafeContext,
): Promise<ApplyGraphPatchSafeResult> {
  const classification = classifyPatch(input.patch);
  if (classification.destructive) {
    return {
      status: 'destructive_rejected',
      reason: 'patch contains destructive ops; use propose_graph_patch instead',
    };
  }
  ctx.quotas.recordToolCall(false);
  try {
    const result = ctx.patchService.apply({
      workflowId: ctx.workflowId,
      patch: input.patch,
      actorKind: 'operator',
      actorId: ctx.operatorId,
    });
    return { status: 'applied', newVersion: result.newVersion, auditId: result.auditId };
  } catch (err) {
    if (err instanceof StaleVersionError) {
      return { status: 'stale_version', currentVersion: err.currentVersion };
    }
    return { status: 'validation_error', error: (err as Error).message };
  }
}

const applyGraphPatchSafeSchema = z.object({
  patch: z.object({
    baseVersion: z.number().int(),
    ops: z.array(z.any()).min(1),
  }),
});

/**
 * Operator tool definition for `apply_graph_patch_safe` — the additive-only
 * fast path. Destructive patches short-circuit with `destructive_rejected`
 * and the model is expected to retry via `propose_graph_patch`.
 */
const definition: ToolDefinition = {
  name: 'apply_graph_patch_safe',
  description:
    'Apply a multi-op patch atomically, but only if every op is additive. Rejects destructive patches; for those use propose_graph_patch.',
  input_schema: {
    type: 'object',
    properties: {
      patch: {
        type: 'object',
        properties: {
          baseVersion: { type: 'integer' },
          ops: { type: 'array', minItems: 1 },
        },
        required: ['baseVersion', 'ops'],
      } as Record<string, unknown>,
    },
    required: ['patch'],
  },
};

export const applyGraphPatchSafeTool: OperatorTool<{ patch: WorkflowPatch }> = {
  definition,
  authorize(_args, ctx, services) {
    return services.hasChannelPermission(ctx.callerId, ctx.channelId, 'interact_agent');
  },
  async execute(args, ctx, services): Promise<ToolResult> {
    const parsed = applyGraphPatchSafeSchema.safeParse(args);
    if (!parsed.success) {
      return { ok: false, error: 'invalid_input', details: z.flattenError(parsed.error) };
    }
    if (!services.patchService) {
      return { ok: false, error: 'tool_not_wired', details: 'M6 surfaces missing' };
    }
    if (!ctx.operatorId) {
      return { ok: false, error: 'tool_not_wired', details: 'operatorId missing on context' };
    }
    try {
      const result = await applyGraphPatchSafe(
        { patch: args.patch },
        {
          patchService: services.patchService,
          quotas: ctx.quotas ?? new TurnQuotaTracker(),
          operatorId: ctx.operatorId,
          workflowId: ctx.workflowId,
        },
      );
      return { ok: true, result };
    } catch (err) {
      if (err instanceof QuotaExceededError) {
        return { ok: false, error: 'quota_exceeded', details: { message: err.message } };
      }
      throw err;
    }
  },
};
