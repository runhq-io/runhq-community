import { describe, it, expect } from 'vitest';
import { EndNodeExecutor } from './end.js';
import type { WorkflowNode } from '@runhq/server-protocol';

describe('EndNodeExecutor', () => {
  const exec = new EndNodeExecutor();
  const baseCtx = (ctx: Record<string, unknown> = {}) => ({
    runId: 'r', jobId: 'j', agentId: 'a',
    ctx,
    signal: new AbortController().signal,
    emit: () => {},
    getOutgoingEdges: () => [],
  });

  it('exposes the `end` type discriminator', () => {
    expect(exec.type).toBe('end');
  });

  it('returns the configured label so downstream subscribers can render it', async () => {
    const node: Extract<WorkflowNode, { type: 'end' }> = {
      id: 'e', type: 'end', position: { x: 0, y: 0 }, data: { label: 'Success' },
    };
    const out = await exec.execute(node, baseCtx());
    expect(out).toEqual({ label: 'Success' });
  });

  it('returns label=undefined when no label is set', async () => {
    const node: Extract<WorkflowNode, { type: 'end' }> = {
      id: 'e', type: 'end', position: { x: 0, y: 0 }, data: {},
    };
    const out = await exec.execute(node, baseCtx());
    expect(out).toEqual({ label: undefined });
  });
});
