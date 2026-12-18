import type { WorkflowNode } from '@runhq/server-protocol';

const LEGACY_PLANNER_PREFIX = "Read the user's goal. Decide one-shot vs. structured.";

export function isLegacyBootstrapPlanner(node: WorkflowNode): boolean {
  if (node.type !== 'chat') return false;
  const instr = (node.data as { instructions?: unknown } | undefined)?.instructions;
  return typeof instr === 'string' && instr.startsWith(LEGACY_PLANNER_PREFIX);
}
