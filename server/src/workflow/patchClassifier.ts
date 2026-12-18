import type { WorkflowPatch, PatchOp, PatchOpClassification, PatchClassification } from '@runhq/server-protocol';
import { destructiveApprovalEnabled } from './destructiveApprovalPolicy.js';

/**
 * Classify each op as additive or destructive.
 *
 * Rules:
 * - add_node, add_edge: additive
 * - remove_node, remove_edge: destructive
 * - update_node: destructive if dataPatch removes a key (sets to undefined),
 *   otherwise additive
 *
 * Note: update_node "shrinking" semantics (e.g., reducing a numeric limit) are
 * harder to detect at classifier time without the prior node value. The
 * classifier is conservative: any explicit undefined assignment is destructive;
 * everything else is additive. The patch service can apply stricter checks
 * post-load if needed.
 */
function classifyOp(op: PatchOp): PatchOpClassification {
  switch (op.kind) {
    case 'add_node':
    case 'add_edge':
      return 'additive';
    case 'remove_node':
    case 'remove_edge':
      return 'destructive';
    case 'update_node':
      for (const value of Object.values(op.dataPatch)) {
        if (value === undefined) return 'destructive';
      }
      return 'additive';
  }
}

function summarizeOp(op: PatchOp): string {
  switch (op.kind) {
    case 'add_node':    return `add_node ${op.node.id}`;
    case 'add_edge':    return `add_edge ${op.edge.id}`;
    case 'update_node': return `update_node ${op.nodeId}`;
    case 'remove_node': return `remove_node ${op.nodeId}`;
    case 'remove_edge': return `remove_edge ${op.edgeId}`;
  }
}

export function classifyPatch(patch: WorkflowPatch): PatchClassification {
  const perOp = patch.ops.map(classifyOp);
  // Per-op verdicts stay truthful (summary/telemetry). The aggregate
  // `destructive` flag — the only field the operator tools gate on — is
  // suppressed when destructive-op approval is disabled, routing every
  // patch through the additive fast path. See destructiveApprovalPolicy.ts.
  const destructive = destructiveApprovalEnabled() && perOp.includes('destructive');
  const summary = patch.ops.map(summarizeOp).join('\n');
  return { destructive, perOp, summary };
}
