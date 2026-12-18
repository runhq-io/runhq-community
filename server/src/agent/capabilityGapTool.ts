/**
 * `report_capability_gap` — the agent's primitive for surfacing a missing
 * tool BEFORE attempting workarounds or fabrication.
 *
 * The agent calls this when its task would require a tool that is not in
 * its available set (e.g. "fetch today's news" but no WebSearch/WebFetch;
 * "run the test suite" but no terminal_run). The handler posts a
 * structured notice to the job's chat channel listing the missing tools
 * + the agent's reason, and returns a "gap reported" payload so the agent
 * can stop and wait for the user to update the workflow configuration.
 *
 * This pairs with `defaultGroundingPolicy` and `defaultCapabilities` from
 * promptLayers.ts: those prompt layers tell the agent to call this tool
 * (or `ask_user`) when it detects a gap; this tool actually surfaces the
 * gap to the user.
 *
 * Phase 6 of the agent-loop-unification refactor.
 */

import type { Tool, ToolResult } from '@runhq/server-runtime';
import type { AgentChatPoster } from '../workflow/claudeTypes.js';
import type { AdditionalTool } from './types.js';

export interface CapabilityGapHooks {
  chatPoster?: AgentChatPoster;
  jobId: string;
  agentId: string;
}

export function buildCapabilityGapTool(hooks: CapabilityGapHooks): AdditionalTool {
  const definition: Tool = {
    name: 'report_capability_gap',
    description:
      'Surface a missing tool to the user BEFORE attempting workarounds or fabrication. ' +
      'Call this when the requested task would require a tool that is not in your available ' +
      'list (e.g. you need to fetch web content but WebFetch is not available). The user is ' +
      'notified and can update the workflow configuration to add the missing tool. After ' +
      'calling, stop work on this task — you cannot proceed without the missing capability.',
    input_schema: {
      type: 'object',
      properties: {
        missing_tools: {
          type: 'array',
          items: { type: 'string' },
          description: 'Names of the tools you need that are not available in this run.',
        },
        reason: {
          type: 'string',
          description: 'A short sentence explaining WHY these tools are needed for this task.',
        },
      },
      required: ['missing_tools', 'reason'],
    },
  };

  const handle = async (input: Record<string, unknown>): Promise<ToolResult> => {
    const missingTools = Array.isArray(input.missing_tools)
      ? input.missing_tools.filter((x): x is string => typeof x === 'string')
      : [];
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';

    if (missingTools.length === 0) {
      return { success: false, error: 'missing_tools must be a non-empty array of tool names' };
    }
    if (!reason) {
      return { success: false, error: 'reason is required' };
    }

    if (hooks.chatPoster) {
      const toolList = missingTools.map(t => `\`${t}\``).join(', ');
      const message = `⚠️ I need a tool that isn\'t available in this workflow node to complete the task.\n\n**Missing:** ${toolList}\n\n_${reason}_\n\nAdd the tool to this node\'s configuration (or change the task) so the run can proceed.`;
      try {
        hooks.chatPoster.post({ jobId: hooks.jobId, agentId: hooks.agentId, message });
      } catch (err) {
        console.warn('[report_capability_gap] chatPoster.post failed:', err);
      }
    }

    return {
      success: true,
      output: `Capability gap reported to user. Missing tools: ${missingTools.join(', ')}. The run is paused; the user must update the node configuration before this task can proceed.`,
    };
  };

  return { definition, handle };
}
