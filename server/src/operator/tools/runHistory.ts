import type {
  OperatorTool,
  OperatorToolContext,
  OperatorServices,
  ToolDefinition,
  ToolResult,
} from './ToolDefinition.js';
import type { RunSummary } from '@runhq/server-protocol';
import type { PersistedRun } from '../../workflow/runService.js';

/** Hard upper bound on the page size; protects the model context window. */
export const RUN_HISTORY_MAX_LIMIT = 50;
/** Default page size when the model omits `limit`. */
export const RUN_HISTORY_DEFAULT_LIMIT = 10;

interface RunHistoryArgs {
  /** Page size; clamped to [1, RUN_HISTORY_MAX_LIMIT]. */
  limit?: number;
  /** Page offset; clamped to >= 0. */
  offset?: number;
}

const definition: ToolDefinition = {
  name: 'run_history',
  description:
    'List recent workflow runs for the current channel, most recent first. Each row is a compact RunSummary (id, status, triggerKind, timing, errorNodeId).',
  input_schema: {
    type: 'object',
    properties: {
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: RUN_HISTORY_MAX_LIMIT,
        default: RUN_HISTORY_DEFAULT_LIMIT,
      } as Record<string, unknown>,
      offset: {
        type: 'integer',
        minimum: 0,
        default: 0,
      } as Record<string, unknown>,
    },
  },
};

/**
 * Project a `PersistedRun` to the slim `RunSummary` shape exposed to the
 * model. Exported so peer tools (`run_inspect`) can reuse the same
 * normalisation rules for the summary embedded in their result.
 */
export function toRunSummary(run: PersistedRun): RunSummary {
  const triggerInput = run.triggerInput as { kind?: string } | null | undefined;
  const triggerKind = triggerInput && typeof triggerInput.kind === 'string' ? triggerInput.kind : 'unknown';
  const summary: RunSummary = {
    id: run.id,
    status: run.status,
    triggerKind,
    startedAt: run.startedAt,
  };
  if (run.endedAt !== undefined) {
    summary.endedAt = run.endedAt;
    summary.durationMs = run.endedAt - run.startedAt;
  }
  if (run.error?.nodeId) {
    summary.errorNodeId = run.error.nodeId;
  }
  return summary;
}

export const runHistory: OperatorTool<RunHistoryArgs> = {
  definition,
  authorize(_args, ctx, services) {
    return services.hasChannelPermission(ctx.callerId, ctx.channelId, 'interact_agent');
  },
  async execute(args, ctx, services): Promise<ToolResult> {
    const limit = clamp(args.limit ?? RUN_HISTORY_DEFAULT_LIMIT, 1, RUN_HISTORY_MAX_LIMIT);
    const offset = Math.max(args.offset ?? 0, 0);
    const runs = services.workflowRunService.listForChannel(ctx.channelId, { limit, offset });
    return {
      ok: true,
      result: {
        runs: runs.map(toRunSummary),
        limit,
        offset,
      },
    };
  },
};

function clamp(n: number, min: number, max: number): number {
  return Math.min(Math.max(n, min), max);
}
