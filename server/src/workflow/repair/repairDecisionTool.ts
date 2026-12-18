import type { Tool, ToolResult } from '@runhq/server-runtime';
import type { AdditionalTool } from '../../agent/types.js';

export type RepairAction = 'retry' | 'reroute' | 'abort';

export interface RepairDecision {
  action: RepairAction;
  targetNodeId?: string;
  reason: string;
}

export interface RepairDecisionCapture { value: RepairDecision | null }

export function buildRepairDecisionTool(capture: RepairDecisionCapture): AdditionalTool {
  const definition: Tool = {
    name: 'repair_decision',
    description:
      'Conclude the repair turn with ONE decision. "retry": re-run the failed node (call modify_workflow ' +
      'FIRST if the graph needed a fix, e.g. a corrected URL/selector). "reroute": continue from a different ' +
      'existing node (targetNodeId required). "abort": give up — set reason to a clear diagnosis for the user. ' +
      'Record any durable fix to memory (namespace "repairs") before deciding so future runs are fixed from memory.',
    input_schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['retry', 'reroute', 'abort'] },
        targetNodeId: { type: 'string', description: 'Required when action is "reroute".' },
        reason: { type: 'string', description: 'Why; becomes the user-facing diagnosis on abort.' },
      },
      required: ['action', 'reason'],
    },
  };
  const handle = async (input: Record<string, unknown>): Promise<ToolResult> => {
    const action = String(input.action ?? '');
    const reason = typeof input.reason === 'string' ? input.reason : '';
    if (action !== 'retry' && action !== 'reroute' && action !== 'abort') {
      return { success: false, error: 'repair_decision: action must be retry | reroute | abort' };
    }
    if (action === 'reroute' && typeof input.targetNodeId !== 'string') {
      return { success: false, error: 'repair_decision: reroute requires targetNodeId' };
    }
    capture.value = {
      action,
      reason,
      ...(typeof input.targetNodeId === 'string' ? { targetNodeId: input.targetNodeId } : {}),
    };
    return { success: true, output: `Repair decision recorded: ${action}.` };
  };
  return { definition, handle };
}
