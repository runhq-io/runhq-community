import type {
  OperatorTool,
  OperatorToolContext,
  OperatorServices,
  ToolDefinition,
  ToolResult,
} from './ToolDefinition.js';
import { toRunSummary } from './runHistory.js';

export const RUN_INSPECT_DEFAULT_EVENT_LIMIT = 50;
export const RUN_INSPECT_MAX_EVENT_LIMIT = 200;

interface RunInspectArgs {
  /** The run to inspect. Required. */
  runId: string;
  /**
   * Reserved for future expansion (full vs summary mode). Currently the
   * result always includes both the run summary and a window of events;
   * the parameter is accepted to keep the schema stable across milestones.
   */
  summary?: boolean;
  /** Forward-pagination offset into the event stream (ASC by seq). */
  eventOffset?: number;
  /** Page size; clamped to [1, RUN_INSPECT_MAX_EVENT_LIMIT]. */
  eventLimit?: number;
}

const definition: ToolDefinition = {
  name: 'run_inspect',
  description:
    'Inspect a specific workflow run. Returns a RunSummary plus a paged window of events ordered ASC by seq.',
  input_schema: {
    type: 'object',
    properties: {
      runId: { type: 'string' } as Record<string, unknown>,
      summary: { type: 'boolean', default: true } as Record<string, unknown>,
      eventOffset: {
        type: 'integer',
        minimum: 0,
        default: 0,
      } as Record<string, unknown>,
      eventLimit: {
        type: 'integer',
        minimum: 1,
        maximum: RUN_INSPECT_MAX_EVENT_LIMIT,
        default: RUN_INSPECT_DEFAULT_EVENT_LIMIT,
      } as Record<string, unknown>,
    },
    required: ['runId'],
  },
};

export const runInspect: OperatorTool<RunInspectArgs> = {
  definition,
  authorize(_args, ctx, services) {
    return services.hasChannelPermission(ctx.callerId, ctx.channelId, 'interact_agent');
  },
  async execute(args, ctx, services): Promise<ToolResult> {
    const run = services.workflowRunService.get(args.runId);
    if (!run) return { ok: false, error: 'run_not_found' };

    const guard = enforceCrossChannelGuard(run.jobId, ctx, services);
    if (guard) return guard;

    const limit = clamp(args.eventLimit ?? RUN_INSPECT_DEFAULT_EVENT_LIMIT, 1, RUN_INSPECT_MAX_EVENT_LIMIT);
    const offset = Math.max(args.eventOffset ?? 0, 0);
    const events = services.runEventsStore.list({ runId: args.runId, limit, offset });
    const total = services.runEventsStore.count(args.runId);

    return {
      ok: true,
      result: {
        run: toRunSummary(run),
        events: events.map(e => ({
          seq: e.seq,
          type: e.type,
          nodeId: e.nodeId,
          payload: e.payload,
          occurredAt: e.occurredAt,
        })),
        eventOffset: offset,
        eventLimit: limit,
        eventTotal: total,
        hasMore: offset + events.length < total,
      },
    };
  },
};

/**
 * Resolve the run's owning channel via `jobService.get(jobId).channelId` and
 * compare against `ctx.channelId`. Exported indirectly through both
 * `run_inspect` and `run_inspect_node` so they share identical behaviour.
 *
 * If the job lookup returns null (e.g. the job row was deleted while the run
 * row lingers) we fail closed with `cross_channel_forbidden` rather than
 * leaking the run.
 */
export function enforceCrossChannelGuard(
  jobId: string,
  ctx: OperatorToolContext,
  services: OperatorServices,
): { ok: false; error: 'cross_channel_forbidden' } | null {
  const job = services.jobService.get(jobId);
  const runChannelId = job?.channelId ?? null;
  if (runChannelId !== ctx.channelId) {
    return { ok: false, error: 'cross_channel_forbidden' };
  }
  return null;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(Math.max(n, min), max);
}
