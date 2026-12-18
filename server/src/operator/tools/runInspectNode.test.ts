import { describe, it, expect } from 'vitest';
import { runInspectNode } from './runInspectNode.js';
import type { OperatorServices, OperatorToolContext } from './ToolDefinition.js';
import type { PersistedRun, PersistedStep } from '../../workflow/runService.js';
import type { PersistedRunEvent } from '../../workflow/runEventsStore.js';

const ctx: OperatorToolContext = { channelId: 'ch_a', workflowId: 'wf_a', turnId: 'ot_a', callerId: 'user_a' };

function fakeRun(over: Partial<PersistedRun>): PersistedRun {
  return {
    id: over.id ?? 'wrun_z',
    jobId: over.jobId ?? 'j_z',
    agentId: 'ag',
    definitionSnapshot: { nodes: [], edges: [] } as any,
    status: 'completed',
    triggerNodeId: 't',
    triggerInput: { kind: 'job-started' },
    ctx: {},
    resources: [],
    startedAt: 1000,
    endedAt: 2000,
  };
}

function fakeStep(over: Partial<PersistedStep>): PersistedStep {
  return {
    id: 'wst_1',
    runId: 'wrun_z',
    nodeId: 'n_target',
    nodeType: 'terminal',
    status: 'completed' as any,
    input: { x: 1 },
    output: { y: 2 },
    error: undefined,
    startedAt: 1100,
    endedAt: 1500,
    durationMs: 400,
    ...over,
  };
}

interface Opts {
  run?: PersistedRun | null;
  step?: PersistedStep | null;
  events?: PersistedRunEvent[];
  jobChannelId?: string | null;
}

function services(opts: Opts): OperatorServices {
  return {
    workflowService: {} as any,
    workflowRunService: {
      get: () => opts.run ?? null,
      getStepByNode: () => opts.step ?? null,
    } as any,
    runEventsStore: {
      listByNode: () => opts.events ?? [],
    } as any,
    channelService: {} as any,
    jobService: {
      get: () => opts.jobChannelId !== undefined
        ? { channelId: opts.jobChannelId } as any
        : { channelId: ctx.channelId } as any,
    } as any,
    hasChannelPermission: () => null,
  } as OperatorServices;
}

describe('run_inspect_node tool', () => {
  it('definition requires runId and nodeId', () => {
    expect(runInspectNode.definition.name).toBe('run_inspect_node');
    expect(runInspectNode.definition.input_schema.required).toEqual(['runId', 'nodeId']);
  });

  it('returns step row + per-node events when both exist', async () => {
    const events: PersistedRunEvent[] = [
      { seq: 2, type: 'workflow.step.started' as any, nodeId: 'n_target', payload: { x: 1 } as any, occurredAt: 1100 },
      { seq: 5, type: 'workflow.step.completed' as any, nodeId: 'n_target', payload: { y: 2 } as any, occurredAt: 1500 },
    ];
    const svc = services({ run: fakeRun({}), step: fakeStep({}), events });
    const r = await runInspectNode.execute({ runId: 'wrun_z', nodeId: 'n_target' }, ctx, svc);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const result = r.result as any;
    expect(result.step).toMatchObject({ id: 'wst_1', nodeId: 'n_target', status: 'completed', output: { y: 2 } });
    expect(result.events.map((e: any) => e.seq)).toEqual([2, 5]);
    // The per-node response intentionally omits the redundant `nodeId` on each event.
    expect(result.events[0]).not.toHaveProperty('nodeId');
  });

  it('returns step:null and events:[] when the node has no step or events', async () => {
    const svc = services({ run: fakeRun({}), step: null, events: [] });
    const r = await runInspectNode.execute({ runId: 'wrun_z', nodeId: 'n_missing' }, ctx, svc);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.result).toEqual({ step: null, events: [] });
  });

  it('returns run_not_found when the run does not exist', async () => {
    const svc = services({ run: null });
    const r = await runInspectNode.execute({ runId: 'nope', nodeId: 'n' }, ctx, svc);
    expect(r).toEqual({ ok: false, error: 'run_not_found' });
  });

  it('returns cross_channel_forbidden when the run belongs to another channel', async () => {
    const svc = services({ run: fakeRun({}), step: fakeStep({}), jobChannelId: 'ch_OTHER' });
    const r = await runInspectNode.execute({ runId: 'wrun_z', nodeId: 'n_target' }, ctx, svc);
    expect(r).toEqual({ ok: false, error: 'cross_channel_forbidden' });
  });

  it('serialises step.endedAt and step.error as null when absent', async () => {
    const svc = services({
      run: fakeRun({}),
      step: fakeStep({ endedAt: undefined, error: undefined, output: undefined }),
      events: [],
    });
    const r = await runInspectNode.execute({ runId: 'wrun_z', nodeId: 'n_target' }, ctx, svc);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const step = (r.result as any).step;
    expect(step.endedAt).toBeNull();
    expect(step.error).toBeNull();
    expect(step.output).toBeNull();
  });
});
