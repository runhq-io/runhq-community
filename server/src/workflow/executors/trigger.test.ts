import { describe, it, expect } from 'vitest';
import { TriggerNodeExecutor } from './trigger.js';
import type { WorkflowNode } from '@runhq/server-protocol';

describe('TriggerNodeExecutor', () => {
  const exec = new TriggerNodeExecutor();
  const baseCtx = (ctx: Record<string, unknown> = {}) => ({
    runId: 'r', jobId: 'j', agentId: 'a',
    ctx,
    signal: new AbortController().signal,
    emit: () => {},
    getOutgoingEdges: () => [],
  });

  const triggerNode: Extract<WorkflowNode, { type: 'trigger' }> = {
    id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' },
  };

  it('returns the value at ctx.$trigger', async () => {
    const out = await exec.execute(triggerNode, baseCtx({ $trigger: { message: 'hi' } }));
    expect(out).toEqual({ message: 'hi' });
  });

  it('returns empty object when $trigger is missing', async () => {
    const out = await exec.execute(triggerNode, baseCtx({}));
    expect(out).toEqual({});
  });

  it('returns empty object when $trigger is null', async () => {
    const out = await exec.execute(triggerNode, baseCtx({ $trigger: null }));
    expect(out).toEqual({});
  });

  it('exposes type discriminator', () => {
    expect(exec.type).toBe('trigger');
  });
});
