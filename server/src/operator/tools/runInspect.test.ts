import { describe, it, expect } from 'vitest';
import { runInspect, RUN_INSPECT_DEFAULT_EVENT_LIMIT, RUN_INSPECT_MAX_EVENT_LIMIT } from './runInspect.js';
import type { OperatorServices, OperatorToolContext } from './ToolDefinition.js';
import type { PersistedRun } from '../../workflow/runService.js';
import type { PersistedRunEvent } from '../../workflow/runEventsStore.js';

const ctx: OperatorToolContext = { channelId: 'ch_a', workflowId: 'wf_a', turnId: 'ot_a', callerId: 'user_a' };

function fakeRun(over: Partial<PersistedRun>): PersistedRun {
  return {
    id: over.id ?? 'wrun_z',
    jobId: over.jobId ?? 'j_z',
    agentId: 'ag',
    definitionSnapshot: { nodes: [], edges: [] } as any,
    status: over.status ?? 'completed',
    triggerNodeId: 't',
    triggerInput: over.triggerInput ?? { kind: 'job-started' },
    ctx: {},
    resources: [],
    startedAt: over.startedAt ?? 1000,
    endedAt: over.endedAt ?? 2000,
    error: over.error,
  };
}

function fakeEvents(n: number, runId = 'wrun_z'): PersistedRunEvent[] {
  return Array.from({ length: n }, (_, i) => ({
    seq: i + 1,
    type: 'workflow.step.started' as any,
    nodeId: `n${i}`,
    payload: { type: 'workflow.step.started', runId, nodeId: `n${i}` } as any,
    occurredAt: 100 + i,
  }));
}

interface ServiceOpts {
  run?: PersistedRun | null;
  events?: PersistedRunEvent[];
  total?: number;
  jobChannelId?: string | null;
  hasPerm?: () => string | null;
}

function services(opts: ServiceOpts): OperatorServices {
  const recorded: { listArgs?: { runId: string; limit: number; offset: number } } = {};
  const svc = {
    workflowService: {} as any,
    workflowRunService: {
      get: (_id: string) => opts.run ?? null,
    } as any,
    runEventsStore: {
      list: (args: { runId: string; limit: number; offset: number }) => {
        recorded.listArgs = args;
        const all = opts.events ?? [];
        return all.slice(args.offset, args.offset + args.limit);
      },
      count: (_runId: string) => opts.total ?? (opts.events?.length ?? 0),
    } as any,
    channelService: {} as any,
    jobService: {
      get: (_jobId: string) => opts.jobChannelId !== undefined
        ? { channelId: opts.jobChannelId } as any
        : { channelId: ctx.channelId } as any,
    } as any,
    hasChannelPermission: () => opts.hasPerm ? opts.hasPerm() : null,
  } as OperatorServices;
  (svc as any)._recorded = recorded;
  return svc;
}

describe('run_inspect tool', () => {
  it('definition has runId required and event-window bounds', () => {
    expect(runInspect.definition.name).toBe('run_inspect');
    expect(runInspect.definition.input_schema.required).toEqual(['runId']);
    const lim = runInspect.definition.input_schema.properties.eventLimit as Record<string, unknown>;
    expect(lim.minimum).toBe(1);
    expect(lim.maximum).toBe(RUN_INSPECT_MAX_EVENT_LIMIT);
    expect(lim.default).toBe(RUN_INSPECT_DEFAULT_EVENT_LIMIT);
  });

  it('returns first 50 events by default and reports hasMore=true when total exceeds the window', async () => {
    const all = fakeEvents(120);
    const svc = services({ run: fakeRun({}), events: all, total: 120 });
    const r = await runInspect.execute({ runId: 'wrun_z' }, ctx, svc);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const result = r.result as any;
    expect(result.events).toHaveLength(RUN_INSPECT_DEFAULT_EVENT_LIMIT);
    expect(result.events[0].seq).toBe(1);
    expect(result.eventOffset).toBe(0);
    expect(result.eventLimit).toBe(RUN_INSPECT_DEFAULT_EVENT_LIMIT);
    expect(result.eventTotal).toBe(120);
    expect(result.hasMore).toBe(true);
    expect(result.run).toMatchObject({ id: 'wrun_z', status: 'completed' });
  });

  it('eventOffset paging returns non-overlapping pages and toggles hasMore to false on the last page', async () => {
    const all = fakeEvents(60);
    const svc = services({ run: fakeRun({}), events: all, total: 60 });
    const page1 = await runInspect.execute({ runId: 'wrun_z', eventLimit: 30, eventOffset: 0 }, ctx, svc);
    const page2 = await runInspect.execute({ runId: 'wrun_z', eventLimit: 30, eventOffset: 30 }, ctx, svc);
    expect(page1.ok && page2.ok).toBe(true);
    if (!page1.ok || !page2.ok) return;
    const r1 = page1.result as any;
    const r2 = page2.result as any;
    expect(r1.events.map((e: any) => e.seq)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    expect(r2.events.map((e: any) => e.seq)).toEqual(Array.from({ length: 30 }, (_, i) => i + 31));
    expect(r1.hasMore).toBe(true);
    expect(r2.hasMore).toBe(false);
  });

  it('returns run_not_found for an unknown runId', async () => {
    const svc = services({ run: null });
    const r = await runInspect.execute({ runId: 'nope' }, ctx, svc);
    expect(r).toEqual({ ok: false, error: 'run_not_found' });
  });

  it('returns cross_channel_forbidden when the run\'s job belongs to a different channel', async () => {
    const svc = services({ run: fakeRun({}), jobChannelId: 'ch_OTHER' });
    const r = await runInspect.execute({ runId: 'wrun_z' }, ctx, svc);
    expect(r).toEqual({ ok: false, error: 'cross_channel_forbidden' });
  });

  it('clamps eventLimit to RUN_INSPECT_MAX_EVENT_LIMIT', async () => {
    const svc = services({ run: fakeRun({}), events: fakeEvents(10), total: 10 });
    await runInspect.execute({ runId: 'wrun_z', eventLimit: 9999 }, ctx, svc);
    const args = (svc as any)._recorded.listArgs;
    expect(args.limit).toBe(RUN_INSPECT_MAX_EVENT_LIMIT);
  });
});
