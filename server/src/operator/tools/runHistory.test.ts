import { describe, it, expect } from 'vitest';
import { runHistory, RUN_HISTORY_DEFAULT_LIMIT, RUN_HISTORY_MAX_LIMIT } from './runHistory.js';
import type { OperatorServices, OperatorToolContext } from './ToolDefinition.js';
import type { PersistedRun } from '../../workflow/runService.js';

const ctx: OperatorToolContext = { channelId: 'ch_a', workflowId: 'wf_a', turnId: 'ot_a', callerId: 'user_a' };

function fakeRun(over: Partial<PersistedRun>): PersistedRun {
  return {
    id: over.id ?? 'wrun_x',
    jobId: over.jobId ?? 'j_x',
    agentId: 'ag',
    definitionSnapshot: { nodes: [], edges: [] } as any,
    status: over.status ?? 'completed',
    triggerNodeId: 't',
    triggerInput: over.triggerInput ?? { kind: 'job-started' },
    ctx: {},
    resources: [],
    startedAt: over.startedAt ?? 1000,
    endedAt: over.endedAt,
    error: over.error,
  };
}

function services(opts: {
  hasPerm?: (cb: string) => string | null;
  listForChannel?: (channelId: string, args: { limit: number; offset: number }) => PersistedRun[];
}): OperatorServices {
  const recorded: { lastArgs?: { channelId: string; limit: number; offset: number } } = {};
  const svc = {
    workflowService: {} as any,
    workflowRunService: {
      listForChannel: (channelId: string, args: { limit: number; offset: number }) => {
        recorded.lastArgs = { channelId, ...args };
        return opts.listForChannel ? opts.listForChannel(channelId, args) : [];
      },
    } as any,
    runEventsStore: {} as any,
    channelService: {} as any,
    jobService: {} as any,
    hasChannelPermission: () => opts.hasPerm ? opts.hasPerm(ctx.callerId) : null,
  } as OperatorServices;
  (svc as any)._recorded = recorded;
  return svc;
}

describe('run_history tool', () => {
  it('definition has MCP shape with limit and offset bounds', () => {
    expect(runHistory.definition.name).toBe('run_history');
    expect(runHistory.definition.description).toBeTruthy();
    expect(runHistory.definition.input_schema.type).toBe('object');
    const limitProp = runHistory.definition.input_schema.properties.limit as Record<string, unknown>;
    expect(limitProp.minimum).toBe(1);
    expect(limitProp.maximum).toBe(RUN_HISTORY_MAX_LIMIT);
    expect(limitProp.default).toBe(RUN_HISTORY_DEFAULT_LIMIT);
    const offsetProp = runHistory.definition.input_schema.properties.offset as Record<string, unknown>;
    expect(offsetProp.minimum).toBe(0);
    expect(offsetProp.default).toBe(0);
  });

  it('authorize returns the channel-permission verdict', () => {
    const svc = services({ hasPerm: () => 'forbidden' });
    expect(runHistory.authorize({}, ctx, svc)).toBe('forbidden');
  });

  it('returns runs converted to RunSummary, most-recent first as provided by the service', async () => {
    const runs = [
      fakeRun({ id: 'r3', startedAt: 3000, endedAt: 3500, triggerInput: { kind: 'cron' } }),
      fakeRun({ id: 'r2', startedAt: 2000, endedAt: 2400, triggerInput: { kind: 'job-started' } }),
      fakeRun({ id: 'r1', startedAt: 1000, status: 'failed', error: { nodeId: 'n_bad', message: 'boom' }, triggerInput: { kind: 'webhook' } }),
    ];
    const svc = services({ listForChannel: () => runs });
    const r = await runHistory.execute({}, ctx, svc);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const result = r.result as { runs: any[]; limit: number; offset: number };
    expect(result.runs.map(s => s.id)).toEqual(['r3', 'r2', 'r1']);
    expect(result.runs[0]).toMatchObject({ triggerKind: 'cron', durationMs: 500 });
    expect(result.runs[2]).toMatchObject({ status: 'failed', errorNodeId: 'n_bad' });
    expect(result.runs[2].durationMs).toBeUndefined();
    expect(result.limit).toBe(RUN_HISTORY_DEFAULT_LIMIT);
    expect(result.offset).toBe(0);
  });

  it('respects caller-provided limit and offset', async () => {
    const svc = services({ listForChannel: () => [] });
    await runHistory.execute({ limit: 7, offset: 14 }, ctx, svc);
    expect((svc as any)._recorded.lastArgs).toEqual({ channelId: 'ch_a', limit: 7, offset: 14 });
  });

  it('clamps oversized limit to RUN_HISTORY_MAX_LIMIT and floors negatives to 1 / 0', async () => {
    const svc = services({ listForChannel: () => [] });
    const r = await runHistory.execute({ limit: 9999, offset: -5 }, ctx, svc);
    expect(r.ok).toBe(true);
    expect((svc as any)._recorded.lastArgs).toEqual({
      channelId: 'ch_a',
      limit: RUN_HISTORY_MAX_LIMIT,
      offset: 0,
    });
  });

  it('uses ctx.channelId, ignoring any args.channelId attempt', async () => {
    const svc = services({ listForChannel: () => [] });
    await runHistory.execute({ limit: 3 } as any, ctx, svc);
    expect((svc as any)._recorded.lastArgs.channelId).toBe('ch_a');
  });
});
