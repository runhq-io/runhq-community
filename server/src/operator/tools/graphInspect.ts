import type {
  OperatorTool,
  OperatorToolContext,
  OperatorServices,
  ToolDefinition,
  ToolResult,
} from './ToolDefinition.js';
import { compactYamlProjection } from '../compactYamlProjection.js';

interface GraphInspectArgs {
  /**
   * When true (default), return the compact YAML projection of the workflow.
   * When false, return the full JSON definition + version. The YAML form is
   * cheap to embed in prompts; JSON is the canonical mutation source.
   */
  summary?: boolean;
}

const definition: ToolDefinition = {
  name: 'graph_inspect',
  description:
    'Inspect the current workflow graph. Returns a compact YAML projection by default; pass {summary: false} for the full JSON definition.',
  input_schema: {
    type: 'object',
    properties: {
      summary: { type: 'boolean', default: true } as Record<string, unknown>,
    },
  },
};

export const graphInspect: OperatorTool<GraphInspectArgs> = {
  definition,
  authorize(_args, ctx, services) {
    return services.hasChannelPermission(ctx.callerId, ctx.channelId, 'interact_agent');
  },
  async execute(args, ctx, services): Promise<ToolResult> {
    const wf = services.workflowService.getById(ctx.workflowId);
    if (!wf) return { ok: false, error: 'workflow_not_found' };
    if (args.summary === false) {
      return { ok: true, result: { definition: wf.definition, version: wf.version } };
    }
    const yaml = compactYamlProjection({
      workflowId: wf.id,
      version: wf.version,
      definition: wf.definition,
    });
    return { ok: true, result: yaml };
  },
};
