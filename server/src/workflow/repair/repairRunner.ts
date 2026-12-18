import type { WorkflowNode } from '@runhq/server-protocol';
import type { ExecutionContext, WorkflowEngineRef } from '../executors/base.js';
import type { AgentRunStarter } from '../../agent/types.js';
import type { AgentResolver } from '../executors/terminal.js';
import type { WorkflowService } from '../service.js';
import type { AgentChatPoster } from '../claudeTypes.js';
import { buildAgenticRunArgs } from '../executors/agenticBase.js';
import { buildRepairDecisionTool, type RepairDecision, type RepairDecisionCapture } from './repairDecisionTool.js';

export interface RepairAttemptInput {
  node: WorkflowNode;
  error: string;
  exec: ExecutionContext;
}

export interface RepairRunner {
  attempt(input: RepairAttemptInput): Promise<RepairDecision>;
}

export interface RepairRunnerDeps {
  runAgent: AgentRunStarter;
  resolveAgent: AgentResolver;
  workflowService?: WorkflowService;
  engine?: WorkflowEngineRef;
  chatPoster?: AgentChatPoster;
  approvalStore?: import('../destructiveOpApproval.js').PendingApprovalStore;
}

const REPAIR_INSTRUCTIONS = (nodeId: string, nodeType: string, error: string): string =>
  `A node in this workflow just FAILED and you are the repair agent. Diagnose and fix it autonomously — ` +
  `there is no user to ask (this may be an unattended scheduled run).\n\n` +
  `Failed node: ${nodeId} (type: ${nodeType})\nError: ${error}\n\n` +
  `Tools: inspect_workflow (read the graph), modify_workflow (patch it — e.g. fix a wrong URL/selector/command), ` +
  `memory_* (check namespace "repairs" for a known fix; record any fix you make there so future runs are fixed ` +
  `from memory), read_secret. When done, call repair_decision exactly once: "retry" to re-run the failed node ` +
  `(after any modify_workflow fix), "reroute" with targetNodeId to continue elsewhere, or "abort" with a clear ` +
  `diagnosis if you cannot fix it. Do the smallest correct fix; do not invent values.`;

export function buildRepairRunner(deps: RepairRunnerDeps): RepairRunner {
  return {
    attempt: async ({ node, error, exec }: RepairAttemptInput): Promise<RepairDecision> => {
      const agent = deps.resolveAgent(exec.jobId, exec.agentId);
      if (!agent) return { action: 'abort', reason: `repair: agent not found for job ${exec.jobId}` };

      const capture: RepairDecisionCapture = { value: null };
      const args = buildAgenticRunArgs({
        agent, node, exec,
        baseToolPolicyInclude: ['repair_decision'],
        nodeScopedTools: [buildRepairDecisionTool(capture)],
        instructions: REPAIR_INSTRUCTIONS(node.id, node.type, error),
        userMessage: 'Begin repair. Inspect, fix if possible, then call repair_decision.',
        ...(deps.workflowService !== undefined ? { workflowService: deps.workflowService } : {}),
        ...(deps.engine !== undefined ? { engine: deps.engine } : {}),
        ...(deps.approvalStore !== undefined ? { approvalStore: deps.approvalStore } : {}),
        ...(deps.chatPoster !== undefined ? { chatPoster: deps.chatPoster } : {}),
      });

      try {
        const handle = await deps.runAgent(args);
        await handle.result;
      } catch (err) {
        return { action: 'abort', reason: `repair turn failed: ${(err as Error).message}` };
      }
      return capture.value ?? { action: 'abort', reason: 'repair agent ended without a decision' };
    },
  };
}
