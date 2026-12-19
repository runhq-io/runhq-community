import { z } from 'zod';
import { ids } from '@runhq/server-shared';
import type { WorkflowPatch, PatchOp } from '@runhq/server-protocol';
import type { WorkflowPatchService } from '../../workflow/patchService.js';
import { APPROVAL_TTL_MS, type OperatorApprovalService } from '../approvalService.js';
import type { WorkflowAuditLogService } from '../../workflow/auditLog.js';
import { TurnQuotaTracker, QuotaExceededError } from '../quotas.js';
import type {
  OperatorTool,
  ToolDefinition,
  ToolResult,
} from './ToolDefinition.js';

export interface GraphRevertContext {
  patchService: WorkflowPatchService;
  approvalService: OperatorApprovalService;
  auditLogService: WorkflowAuditLogService;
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

export type GraphRevertResult =
  | { status: 'awaiting_approval'; approvalId: string; expiresAt: number }
  | { status: 'no_history'; reason: string }
  | { status: 'invalid_target'; reason: string };

/**
 * Operator tool — revert the workflow to an earlier version by composing
 * the inverse patches of every applied patch since `toVersion`.
 *
 * Reverting is unconditionally treated as destructive: even if the original
 * forward patches were additive, undoing them removes user-visible state
 * (intent expressed since `toVersion`). So the revert always routes through
 * the approval gate, mirroring `propose_graph_patch`.
 *
 * Composition strategy:
 *   - Walk the audit log newest → oldest (the order returned by
 *     {@link WorkflowAuditLogService.listForWorkflow}).
 *   - For each entry strictly above `toVersion`, append the entry's
 *     `inversePatchJson` ops to the composed list. Because we walk newest
 *     first and {@link computeInverse} already reverses op order within
 *     each step, replaying the composed ops in order undoes each step in
 *     LIFO order — the natural undo semantics.
 *   - The composed `baseVersion` is set to the current version (taken from
 *     the newest audit entry's `afterVersion`), so the eventual apply will
 *     succeed only if no other change has landed since the revert was
 *     proposed (optimistic concurrency, identical to forward patches).
 */
export async function graphRevert(
  input: { toVersion: number },
  ctx: GraphRevertContext,
): Promise<GraphRevertResult> {
  ctx.quotas.recordToolCall(true);

  // Newest first. 100 is more than enough for an interactive session; longer
  // revert windows are out of scope for the M6 tool surface.
  const audit = ctx.auditLogService.listForWorkflow(ctx.workflowId, 100);
  const between = audit.filter(
    a => a.afterVersion > input.toVersion && a.beforeVersion >= input.toVersion,
  );
  if (between.length === 0) {
    return {
      status: 'no_history',
      reason: `no audit entries between version ${input.toVersion} and current`,
    };
  }

  // Compose inverses in newest → oldest order.
  const composedOps: PatchOp[] = [];
  for (const entry of between) {
    const inverse = JSON.parse(entry.inversePatchJson) as WorkflowPatch;
    composedOps.push(...inverse.ops);
  }
  const currentVersion = audit[0].afterVersion;
  const revertPatch: WorkflowPatch = { baseVersion: currentVersion, ops: composedOps };
  const summary = `revert from version ${currentVersion} to ${input.toVersion} (${between.length} steps)`;

  // Approval gate — same protocol as propose_graph_patch:
  // pre-allocate the id, post the card with it, then insert the approval row.
  const approvalId = ids.operatorApproval();
  const expiresAt = Date.now() + APPROVAL_TTL_MS;
  const card = await ctx.requestApprovalCard({
    channelId: ctx.channelId,
    approvalId,
    diffSummary: summary,
    expiresAt,
  });
  const approvalRequest = ctx.approvalService.request({
    approvalId,
    expiresAt,
    turnId: ctx.turnId,
    channelId: ctx.channelId,
    workflowId: ctx.workflowId,
    baseVersion: currentVersion,
    patch: revertPatch,
    diffSummary: summary,
    cardMessageId: card.cardMessageId,
  });

  return {
    status: 'awaiting_approval',
    approvalId: approvalRequest.approvalId,
    expiresAt: approvalRequest.expiresAt,
  };
}

const graphRevertSchema = z.object({
  toVersion: z.number().int().nonnegative(),
});

/**
 * Operator tool definition for `graph_revert`. Reverts are unconditionally
 * destructive (they undo recent intent), so they always route through the
 * approval gate.
 */
const definition: ToolDefinition = {
  name: 'graph_revert',
  description:
    'Revert the workflow to a prior version using composed inverse patches from the audit log. Always destructive; routes through approval and returns `{status: "awaiting_approval", approvalId, expiresAt}`.',
  input_schema: {
    type: 'object',
    properties: {
      toVersion: { type: 'integer', minimum: 0 } as Record<string, unknown>,
    },
    required: ['toVersion'],
  },
};

export const graphRevertTool: OperatorTool<{ toVersion: number }> = {
  definition,
  authorize(_args, ctx, services) {
    return services.hasChannelPermission(ctx.callerId, ctx.channelId, 'interact_agent');
  },
  async execute(args, ctx, services): Promise<ToolResult> {
    const parsed = graphRevertSchema.safeParse(args);
    if (!parsed.success) {
      return { ok: false, error: 'invalid_input', details: z.flattenError(parsed.error) };
    }
    if (
      !services.patchService
      || !services.approvalService
      || !services.auditLogService
      || !services.requestApprovalCard
    ) {
      return { ok: false, error: 'tool_not_wired', details: 'M6 surfaces missing' };
    }
    if (!ctx.operatorId) {
      return { ok: false, error: 'tool_not_wired', details: 'operatorId missing on context' };
    }
    try {
      const result = await graphRevert(
        { toVersion: args.toVersion },
        {
          patchService: services.patchService,
          approvalService: services.approvalService,
          auditLogService: services.auditLogService,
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
