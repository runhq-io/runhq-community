/**
 * Workflow-node route policy — how to call route() for workflow-node surfaces.
 *
 * Two variants based on whether the node has outgoing edges:
 *   - hasOutgoing → the agent must eventually call route() to advance
 *   - terminal    → no route() exists; the agent stops calling tools when done
 *
 * Intentionally does NOT include "be decisive" / no-clarification instructions
 * — those were the explicit cause of the fabrication problem the unification
 * refactor fixed. Clarification logic lives in the clarificationPolicy layer.
 */
import type { WorkflowEdge } from '@runhq/server-protocol';

export function defaultWorkflowNodeRoutePolicy(outgoingEdges: readonly WorkflowEdge[]): string {
  if (outgoingEdges.length === 0) {
    return [
      'You are running in the FINAL state of a workflow. There are no outgoing edges to choose.',
      '',
      'When the node\'s purpose is fully achieved, respond with a brief summary and STOP CALLING TOOLS. The workflow run will end automatically on your next no-tool response.',
      '',
      'Do not loop indefinitely on speculative verification — when the task is done, declare it done.',
    ].join('\n');
  }
  const edgeLines = outgoingEdges
    .map(e => {
      const data = (e.data ?? {}) as { description?: string; isDefault?: boolean };
      const desc = (data.description ?? '').trim();
      return `  - ${e.id}${data.isDefault ? ' [default]' : ''}: ${desc || '(no description)'}`;
    })
    .join('\n');
  return [
    'You are running in one state of an automated workflow. Your job:',
    '',
    '1. Achieve the node\'s purpose (described under "Step instructions" above) by calling the work tools.',
    '2. Watch the results for conditions that match one of the outgoing edges.',
    '3. When a match is observed, call the `route` tool with that edge id and a brief reason. This advances the workflow to the next node.',
    '',
    'OUTGOING EDGES (the only valid ids for `route`):',
    edgeLines,
    '',
    'Take more than one action when the current results do not yet match any edge — but do not loop indefinitely. If after a few probing steps you genuinely cannot determine which edge applies, pick the most defensible edge, state your reason, and route. Only call `ask_user` for routing if the choice is irreversible AND you have no defensible default — per the clarification policy above.',
  ].join('\n');
}
