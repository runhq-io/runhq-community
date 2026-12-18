/**
 * Dynamic `route(edgeId)` tool for the workflow-node surface.
 *
 * Built per-run because the `edgeId` enum is the node's live outgoing edges
 * — frozen at the moment AgentRun starts. When the LLM calls this tool with
 * a valid edge id, the run records the choice on a shared cell that the
 * orchestrator reads to terminate the loop and stamp the result.
 *
 * Invalid edge ids return a structured tool failure so the loop can recover
 * (the LLM sees the error and either picks a valid edge or keeps working).
 */

import type { Tool, ToolResult } from '@runhq/server-runtime';
import type { WorkflowEdge } from '@runhq/server-protocol';
import type { AdditionalTool } from './types.js';

export interface RouteDecision {
  edgeId: string;
  reason: string | null;
}

/**
 * A cell that captures the routing decision the agent made. AgentRun creates
 * one before constructing the loop, passes it to the route tool's handler,
 * and reads it after the loop completes to assemble the AgentRunResult.
 */
export interface RouteCell {
  decision: RouteDecision | null;
}

export function buildRouteTool(
  outgoingEdges: readonly WorkflowEdge[],
  cell: RouteCell,
  /**
   * Called after a successful route() call records its decision on `cell`.
   * AgentRun wires this to abort the underlying loop so the workflow can
   * advance immediately — without it the loop would keep iterating until
   * the LLM happens to stop calling tools.
   */
  onRouted?: () => void,
): AdditionalTool {
  const edgeIds = outgoingEdges.map(e => e.id);
  const edgeMap = new Map(outgoingEdges.map(e => [e.id, e]));

  const definition: Tool = {
    name: 'route',
    description:
      'Transition to the next workflow state. Pick the outgoing edge whose ' +
      'description matches the condition you have observed and provide a ' +
      'brief reason. Call this exactly once when you are done with this node ' +
      'and ready to advance.',
    input_schema: {
      type: 'object',
      properties: {
        edgeId: {
          type: 'string',
          enum: edgeIds,
          description: 'The id of the outgoing edge to take.',
        },
        reason: {
          type: 'string',
          description: 'A short sentence explaining why this path applies.',
        },
      },
      required: ['edgeId'],
    },
  };

  const handle = async (input: Record<string, unknown>): Promise<ToolResult> => {
    const edgeId = typeof input.edgeId === 'string' ? input.edgeId : undefined;
    const reason = typeof input.reason === 'string' ? input.reason : null;
    if (!edgeId || !edgeMap.has(edgeId)) {
      return {
        success: false,
        error: `edgeId "${edgeId ?? '(missing)'}" is not in the outgoing edge list. Valid ids: ${edgeIds.join(', ')}`,
      };
    }
    cell.decision = { edgeId, reason };
    onRouted?.();
    return {
      success: true,
      output: `routed to ${edgeId}${reason ? `: ${reason}` : ''}`,
    };
  };

  return { definition, handle };
}
