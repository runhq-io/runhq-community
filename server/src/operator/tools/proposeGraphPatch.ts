import { z } from 'zod';
import { ids } from '@runhq/server-shared';
import type { WorkflowPatch } from '@runhq/server-protocol';
import { classifyPatch } from '../../workflow/patchClassifier.js';
import { StaleVersionError, type WorkflowPatchService } from '../../workflow/patchService.js';
import { APPROVAL_TTL_MS, type OperatorApprovalService } from '../approvalService.js';
import { TurnQuotaTracker, QuotaExceededError } from '../quotas.js';
import type {
  OperatorTool,
  OperatorToolContext,
  OperatorServices,
  ToolDefinition,
  ToolResult,
} from './ToolDefinition.js';

export const proposeGraphPatchSchema = z.object({
  patch: z.object({
    baseVersion: z.number().int(),
    ops: z.array(z.any()).min(1),
  }),
});

export interface ProposeGraphPatchContext {
  patchService: WorkflowPatchService;
  approvalService: OperatorApprovalService;
  /** Posts an `approval_card` system message to the channel and returns the message id. */
  requestApprovalCard: (input: {
    channelId: string;
    approvalId: string;
    diffSummary: string;
    expiresAt: number;
  }) => Promise<{ cardMessageId: string }>;
  quotas: TurnQuotaTracker;
  operatorId: string;
  turnId: string;
  channelId: string;
  workflowId: string;
}

export type ProposeGraphPatchResult =
  | { status: 'applied'; newVersion: number; auditId: string }
  | { status: 'awaiting_approval'; approvalId: string; expiresAt: number }
  | { status: 'stale_version'; currentVersion: number }
  | { status: 'validation_error'; error: string };

/**
 * Operator tool — propose a graph patch.
 *
 * Flow:
 *   1. Classify the patch (additive vs destructive).
 *   2. If additive, apply directly via {@link WorkflowPatchService} and return.
 *   3. If destructive, route through the approval gate:
 *        a. Pre-allocate the approvalId so we can embed it in the
 *           `approval_card` system message before the approval row exists.
 *        b. Compute the (provisional) `expiresAt` from the same TTL the
 *           service uses, so the card carries the same timestamp the row
 *           will get when inserted.
 *        c. Post the approval card via {@link requestApprovalCard}; this
 *           returns the resulting `cardMessageId`.
 *        d. Insert the approval row with the real `cardMessageId` and the
 *           caller-supplied `approvalId`.
 *
 * Quotas are decremented up-front (so a destructive patch counts even if
 * the approval is later rejected) — the approval gate is a control on
 * intent, not on cost.
 */
export async function proposeGraphPatch(
  input: { patch: WorkflowPatch },
  ctx: ProposeGraphPatchContext,
): Promise<ProposeGraphPatchResult> {
  const classification = classifyPatch(input.patch);
  ctx.quotas.recordToolCall(classification.destructive);

  if (!classification.destructive) {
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

  // Destructive — route through the approval gate.
  // Pre-allocate the id so the chat card can reference it; the row is
  // inserted afterwards with the real cardMessageId in one shot.
  const approvalId = ids.operatorApproval();
  const expiresAt = Date.now() + APPROVAL_TTL_MS;
  const card = await ctx.requestApprovalCard({
    channelId: ctx.channelId,
    approvalId,
    diffSummary: classification.summary,
    expiresAt,
  });
  const approvalRequest = ctx.approvalService.request({
    approvalId,
    expiresAt,
    turnId: ctx.turnId,
    channelId: ctx.channelId,
    workflowId: ctx.workflowId,
    baseVersion: input.patch.baseVersion,
    patch: input.patch,
    diffSummary: classification.summary,
    cardMessageId: card.cardMessageId,
  });

  return {
    status: 'awaiting_approval',
    approvalId: approvalRequest.approvalId,
    expiresAt: approvalRequest.expiresAt,
  };
}

/**
 * Operator tool definition for `propose_graph_patch`.
 *
 * Registered in the operator tool registry; the registry's dispatch loop
 * unmarshals `args` from the model's tool_use block, passes the per-turn
 * `OperatorToolContext` (channelId, workflowId, turnId, callerId, operatorId,
 * quotas) and the shared `OperatorServices` (patchService, approvalService,
 * channelService, requestApprovalCard) into {@link proposeGraphPatch}, and
 * marshals the typed result back to the model.
 */
const definition: ToolDefinition = {
  name: 'propose_graph_patch',
  description:
    'Propose a multi-op patch to the current workflow. Additive patches auto-apply; destructive patches route through approval and return `{status: "awaiting_approval", approvalId, expiresAt}`.',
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

export const proposeGraphPatchTool: OperatorTool<{ patch: WorkflowPatch }> = {
  definition,
  authorize(_args, ctx, services) {
    return services.hasChannelPermission(ctx.callerId, ctx.channelId, 'interact_agent');
  },
  async execute(args, ctx, services): Promise<ToolResult> {
    const parsed = proposeGraphPatchSchema.safeParse(args);
    if (!parsed.success) {
      return { ok: false, error: 'invalid_input', details: z.flattenError(parsed.error) };
    }
    if (!services.patchService || !services.approvalService || !services.requestApprovalCard) {
      return { ok: false, error: 'tool_not_wired', details: 'M6 surfaces missing' };
    }
    if (!ctx.operatorId) {
      return { ok: false, error: 'tool_not_wired', details: 'operatorId missing on context' };
    }
    try {
      const result = await proposeGraphPatch(
        { patch: args.patch },
        {
          patchService: services.patchService,
          approvalService: services.approvalService,
          requestApprovalCard: services.requestApprovalCard,
          quotas: ctx.quotas ?? new TurnQuotaTracker(),
          operatorId: ctx.operatorId,
          turnId: ctx.turnId,
          channelId: ctx.channelId,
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
