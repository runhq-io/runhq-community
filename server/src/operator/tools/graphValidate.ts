import type {
  OperatorTool,
  OperatorServices,
  OperatorToolContext,
  ToolDefinition,
  ToolResult,
} from './ToolDefinition.js';
import { WorkflowValidationError } from '../../workflow/service.js';

const definition: ToolDefinition = {
  name: 'graph_validate',
  description:
    'Validate the current workflow graph. Returns a list of error messages; empty array means valid.',
  input_schema: {
    type: 'object',
    properties: {} as Record<string, unknown>,
  },
};

export const graphValidate: OperatorTool<Record<string, never>> = {
  definition,
  authorize(_args, ctx, services) {
    return services.hasChannelPermission(ctx.callerId, ctx.channelId, 'interact_agent');
  },
  async execute(_args, ctx, services): Promise<ToolResult> {
    const wf = services.workflowService.getById(ctx.workflowId);
    if (!wf) return { ok: false, error: 'workflow_not_found' };
    try {
      services.workflowService.validate(wf.definition);
      return { ok: true, result: { errors: [] as string[] } };
    } catch (err) {
      if (err instanceof WorkflowValidationError) {
        return { ok: true, result: { errors: [err.message] } };
      }
      throw err;
    }
  },
};
