/**
 * inspectWorkflowTool
 *
 * Read-only counterpart to `modify_workflow`. Lets an agentic executor see
 * the current workflow graph — every node (id, type, label) and every edge —
 * without mutating it. This is the READ half of the agent loop: an agent
 * calls `inspect_workflow` to learn node ids / current shape before issuing
 * a `modify_workflow` mutation.
 *
 * Target dispatch mirrors `handleModifyWorkflow` (see modifyWorkflowTool.ts):
 *   - job target      → `workflowService.getJobWorkflow(jobId)`
 *   - template target → `workflowService.getForAgent(agentEntityId)` with a
 *                        read-or-default fallback to `ensureDefaultForAgent`,
 *                        matching the established handler accessor pattern.
 *
 * The deps `workflowService` shape is intentionally minimal/structural so
 * unit tests can stub only the accessors a given target needs.
 */

import type { WorkflowDefinition } from '@runhq/server-protocol';
import type { WorkflowEditTarget } from './editTarget.js';
import { isJobTarget } from './editTarget.js';
import { formatFullTopology } from './modifyWorkflow.js';

// ---------------------------------------------------------------------------
// Tool definition (mirrors the modify_workflow tool-def object shape)
// ---------------------------------------------------------------------------

export const inspectWorkflowToolDefinition = {
  name: 'inspect_workflow',
  description:
    'Read the current workflow graph: every node (id, type, label) and every edge. Call this BEFORE modify_workflow whenever you need a node id or are unsure of the current shape. Read-only — no side effects, safe to call anytime.',
  input_schema: {
    type: 'object' as const,
    properties: {},
    required: [],
  },
};

// ---------------------------------------------------------------------------
// Handler deps (minimal structural type — accessors are optional so tests can
// stub only what a given target kind exercises)
// ---------------------------------------------------------------------------

export interface InspectWorkflowDeps {
  /** Edit target — drives the read-dispatch (job vs template), never mutated. */
  target: WorkflowEditTarget;
  workflowService: {
    getJobWorkflow?: (jobId: string) => { definition: WorkflowDefinition } | null | undefined;
    getForAgent?: (agentEntityId: string) => { definition: WorkflowDefinition } | null | undefined;
    ensureDefaultForAgent?: (
      agentEntityId: string,
    ) => { definition: WorkflowDefinition } | null | undefined;
  };
}

// When the resolved workflow has no nodes we still render the CANONICAL
// `formatFullTopology` structure (`Nodes:\n  (none)` …) — byte-consistent
// with the topology block and every `modify_workflow` rejection payload — so
// the agent reasons about one stable shape everywhere, plus a one-line design
// hint. The previous bespoke prose string diverged from every other topology
// rendering and (because it never said "Nodes:") also masked whether
// inspect_workflow had resolved an edit target at all.
const EMPTY_HINT =
  '\n\n(this workflow is empty — no nodes yet; design one with modify_workflow)';

/**
 * Resolve the current `WorkflowDefinition` for the target and render its full
 * topology. Read-only: for the template target it prefers the plain
 * `getForAgent` read and only falls back to `ensureDefaultForAgent` (a
 * read-or-create-default accessor already used by the modify handler) when no
 * workflow has been materialized yet.
 */
export async function handleInspectWorkflow(
  _input: Record<string, never>,
  deps: InspectWorkflowDeps,
): Promise<{ success: true; output: string }> {
  const { target, workflowService } = deps;

  const def: WorkflowDefinition | undefined | null = isJobTarget(target)
    ? workflowService.getJobWorkflow?.(target.jobId)?.definition
    : workflowService.getForAgent?.(target.agentEntityId)?.definition ??
      workflowService.ensureDefaultForAgent?.(target.agentEntityId)?.definition;

  if (!def || def.nodes.length === 0) {
    return {
      success: true,
      output: formatFullTopology({ nodes: [], edges: [] }) + EMPTY_HINT,
    };
  }

  return { success: true, output: formatFullTopology(def) };
}
