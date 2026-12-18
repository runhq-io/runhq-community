import { describe, it, expect } from 'vitest';
import { graphValidate } from './graphValidate.js';
import { WorkflowValidationError } from '../../workflow/service.js';
import type { OperatorServices, OperatorToolContext } from './ToolDefinition.js';

const ctx: OperatorToolContext = { channelId: 'ch_a', workflowId: 'wf_a', turnId: 'ot_a', callerId: 'user_a' };

function services(opts: {
  workflow?: { id: string; version: number; definition: { nodes: any[]; edges: any[] } } | null;
  validate?: (def: unknown) => void;
}): OperatorServices {
  return {
    workflowService: {
      getById: () => opts.workflow ?? null,
      validate: opts.validate ?? (() => {}),
    } as any,
    workflowRunService: {} as any,
    runEventsStore: {} as any,
    channelService: {} as any,
    jobService: {} as any,
    hasChannelPermission: () => null,
  } as OperatorServices;
}

describe('graph_validate tool', () => {
  it('definition has empty properties + no required', () => {
    expect(graphValidate.definition.input_schema.properties).toEqual({});
    expect(graphValidate.definition.input_schema.required).toBeUndefined();
  });

  it('valid graph returns { errors: [] }', async () => {
    const svc = services({ workflow: { id: 'wf', version: 1, definition: { nodes: [], edges: [] } }, validate: () => {} });
    const r = await graphValidate.execute({}, ctx, svc);
    expect(r).toEqual({ ok: true, result: { errors: [] } });
  });

  it('graph with cycle returns errors', async () => {
    const svc = services({
      workflow: { id: 'wf', version: 1, definition: { nodes: [], edges: [] } },
      validate: () => { throw new WorkflowValidationError('cycle detected at n_a'); },
    });
    const r = await graphValidate.execute({}, ctx, svc);
    expect(r.ok).toBe(true);
    if (r.ok) expect((r.result as any).errors).toContain('cycle detected at n_a');
  });

  it('missing workflow returns workflow_not_found', async () => {
    const svc = services({ workflow: null });
    const r = await graphValidate.execute({}, ctx, svc);
    expect(r).toEqual({ ok: false, error: 'workflow_not_found' });
  });
});
