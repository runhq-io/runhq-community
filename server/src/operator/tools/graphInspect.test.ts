import { describe, it, expect } from 'vitest';
import { graphInspect } from './graphInspect.js';
import type { OperatorServices, OperatorToolContext } from './ToolDefinition.js';

const ctx: OperatorToolContext = { channelId: 'ch_a', workflowId: 'wf_a', turnId: 'ot_a', callerId: 'user_a' };

function services(opts: {
  hasPerm?: (cb: string) => string | null;
  workflow?: { id: string; version: number; definition: { nodes: any[]; edges: any[] } } | null;
}): OperatorServices {
  return {
    workflowService: { getById: (_id: string) => opts.workflow ?? null } as any,
    workflowRunService: {} as any,
    runEventsStore: {} as any,
    channelService: {} as any,
    jobService: {} as any,
    hasChannelPermission: () => opts.hasPerm ? opts.hasPerm(ctx.callerId) : null,
  } as OperatorServices;
}

describe('graph_inspect tool', () => {
  it('definition has MCP shape: name, description, input_schema with type:object', () => {
    expect(graphInspect.definition.name).toBe('graph_inspect');
    expect(graphInspect.definition.description).toBeTruthy();
    expect(graphInspect.definition.input_schema.type).toBe('object');
  });

  it('authorize: returns "forbidden" string for caller without interact_agent', () => {
    const svc = services({ hasPerm: () => 'forbidden' });
    expect(graphInspect.authorize({}, ctx, svc)).toBe('forbidden');
  });

  it('execute summary=true returns YAML string', async () => {
    const svc = services({ workflow: { id: 'wf_a', version: 3, definition: { nodes: [{ id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } }], edges: [] } } });
    const r = await graphInspect.execute({}, ctx, svc);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.result).toContain('workflow: wf_a (v3)');
  });

  it('execute summary=false returns { definition, version }', async () => {
    const wf = { id: 'wf_a', version: 5, definition: { nodes: [], edges: [] } };
    const svc = services({ workflow: wf });
    const r = await graphInspect.execute({ summary: false }, ctx, svc);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.result).toEqual({ definition: wf.definition, version: 5 });
  });

  it('execute on missing workflow returns workflow_not_found', async () => {
    const svc = services({ workflow: null });
    const r = await graphInspect.execute({}, ctx, svc);
    expect(r).toEqual({ ok: false, error: 'workflow_not_found' });
  });
});
