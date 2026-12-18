/**
 * Destructive-op approval policy switch.
 *
 * When approval is DISABLED (the current default), the AI agent may apply
 * destructive workflow edits — delete node/edge, replace or shrink
 * user-authored nodes — WITHOUT a human approve/reject prompt: every
 * classifier reports such ops as non-destructive, so the confirmation gate
 * is never entered and the agent does what it thinks is right.
 *
 * The approval infrastructure (PendingApprovalStore, the
 * POST /api/workflow-approvals/:token route, and the gate code in
 * modifyWorkflowTool / proposeGraphPatch) all remain wired and intact.
 * Re-enabling the gate is a single flag flip with no other code change —
 * either by flipping {@link DESTRUCTIVE_APPROVAL_DEFAULT} back to `true`
 * or by setting the env override.
 *
 * Product decision: for now the agent acts on its own judgement without
 * asking for consent.
 *
 * Runtime override (takes precedence over the default):
 *   RUNHQ_DESTRUCTIVE_APPROVAL=on|true|1   -> gate ENABLED
 *   RUNHQ_DESTRUCTIVE_APPROVAL=off|false|0  -> gate DISABLED
 */
export const DESTRUCTIVE_APPROVAL_DEFAULT = false;

export function destructiveApprovalEnabled(): boolean {
  const raw = process.env.RUNHQ_DESTRUCTIVE_APPROVAL?.trim().toLowerCase();
  if (raw === 'on' || raw === 'true' || raw === '1') return true;
  if (raw === 'off' || raw === 'false' || raw === '0') return false;
  return DESTRUCTIVE_APPROVAL_DEFAULT;
}
