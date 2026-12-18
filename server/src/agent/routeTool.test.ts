import { describe, it, expect } from 'vitest';
import type { WorkflowEdge } from '@runhq/server-protocol';
import { buildRouteTool, type RouteCell } from './routeTool.js';

function edge(id: string, isDefault = false): WorkflowEdge {
  return {
    id,
    sourceId: 'n1',
    targetId: 'n2',
    data: isDefault ? { isDefault: true } : {},
  } as unknown as WorkflowEdge;
}

describe('buildRouteTool', () => {
  it('exposes an enum of the outgoing edge ids', () => {
    const cell: RouteCell = { decision: null };
    const tool = buildRouteTool([edge('e1'), edge('e2'), edge('e3')], cell);
    const props = (tool.definition.input_schema as unknown as { properties: { edgeId: { enum: string[] } } }).properties;
    expect(props.edgeId.enum).toEqual(['e1', 'e2', 'e3']);
  });

  it('captures the routing decision on success and invokes onRouted', async () => {
    const cell: RouteCell = { decision: null };
    let stopped = 0;
    const tool = buildRouteTool([edge('e1'), edge('e2')], cell, () => { stopped += 1; });
    const result = await tool.handle({ edgeId: 'e2', reason: 'condition met' });
    expect(result.success).toBe(true);
    expect(cell.decision).toEqual({ edgeId: 'e2', reason: 'condition met' });
    expect(stopped).toBe(1);
  });

  it('returns a failure (and does NOT call onRouted) when edgeId is invalid', async () => {
    const cell: RouteCell = { decision: null };
    let stopped = 0;
    const tool = buildRouteTool([edge('e1'), edge('e2')], cell, () => { stopped += 1; });
    const result = await tool.handle({ edgeId: 'nope', reason: 'wrong' });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).toContain('not in the outgoing edge list');
    expect(cell.decision).toBeNull();
    expect(stopped).toBe(0);
  });

  it('returns a failure when edgeId is missing entirely', async () => {
    const cell: RouteCell = { decision: null };
    const tool = buildRouteTool([edge('e1')], cell);
    const result = await tool.handle({});
    expect(result.success).toBe(false);
    expect(cell.decision).toBeNull();
  });

  it('captures null reason when not supplied', async () => {
    const cell: RouteCell = { decision: null };
    const tool = buildRouteTool([edge('e1')], cell);
    await tool.handle({ edgeId: 'e1' });
    expect(cell.decision).toEqual({ edgeId: 'e1', reason: null });
  });

  it('survives without an onRouted callback', async () => {
    const cell: RouteCell = { decision: null };
    const tool = buildRouteTool([edge('e1')], cell);
    const result = await tool.handle({ edgeId: 'e1' });
    expect(result.success).toBe(true);
    expect(cell.decision?.edgeId).toBe('e1');
  });
});
