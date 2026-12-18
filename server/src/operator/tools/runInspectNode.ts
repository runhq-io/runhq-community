import type {
  OperatorTool,
  OperatorToolContext,
  OperatorServices,
  ToolDefinition,
  ToolResult,
} from './ToolDefinition.js';
import { enforceCrossChannelGuard } from './runInspect.js';

interface RunInspectNodeArgs {
  runId: string;
  nodeId: string;
}

const definition: ToolDefinition = {
  name: 'run_inspect_node',
  description:
    'Per-node detail for a run: returns the executor step row and every event scoped to that node, ordered ASC by seq.',
  input_schema: {
    type: 'object',
    properties: {
      runId: { type: 'string' } as Record<string, unknown>,
      nodeId: { type: 'string' } as Record<string, unknown>,
    },
    required: ['runId', 'nodeId'],
  },
};

export const runInspectNode: OperatorTool<RunInspectNodeArgs> = {
  definition,
  authorize(_args, ctx, services) {
    return services.hasChannelPermission(ctx.callerId, ctx.channelId, 'interact_agent');
  },
  async execute(args, ctx, services): Promise<ToolResult> {
    const run = services.workflowRunService.get(args.runId);
    if (!run) return { ok: false, error: 'run_not_found' };

    const guard = enforceCrossChannelGuard(run.jobId, ctx, services);
    if (guard) return guard;

    const step = services.workflowRunService.getStepByNode(args.runId, args.nodeId);
    const events = services.runEventsStore.listByNode(args.runId, args.nodeId);

    return {
      ok: true,
      result: {
        step: step
          ? {
              id: step.id,
              nodeId: step.nodeId,
              status: step.status,
              startedAt: step.startedAt,
              endedAt: step.endedAt ?? null,
              output: step.output ?? null,
              error: step.error ?? null,
            }
          : null,
        events: events.map(e => ({
          seq: e.seq,
          type: e.type,
          payload: e.payload,
          occurredAt: e.occurredAt,
        })),
      },
    };
  },
};
