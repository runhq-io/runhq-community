import { describe, it, expect } from 'vitest';
import { workflowDefinitionSchema, workflowNodeSchema, triggerDataSchema } from './workflowZod.js';
import type { WorkflowEvent } from './workflow.js';

describe('workflowDefinitionSchema', () => {
  it('accepts a minimal valid graph', () => {
    const ok = workflowDefinitionSchema.safeParse({
      nodes: [
        { id: 't', type: 'trigger',  position: { x: 0, y: 0 },   data: { kind: 'job-started' } },
        { id: 'a', type: 'terminal', position: { x: 100, y: 0 }, data: { command: 'echo hi' } },
      ],
      edges: [{ id: 'e1', source: 't', target: 'a' }],
    });
    expect(ok.success).toBe(true);
  });

  it('rejects unknown node types', () => {
    const r = workflowDefinitionSchema.safeParse({
      nodes: [{ id: 'x', type: 'unknown', position: { x: 0, y: 0 }, data: {} }],
      edges: [],
    });
    expect(r.success).toBe(false);
  });

  it('rejects edges referencing missing nodes', () => {
    const r = workflowDefinitionSchema.safeParse({
      nodes: [{ id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } }],
      edges: [{ id: 'e1', source: 't', target: 'missing' }],
    });
    expect(r.success).toBe(false);
  });
});

describe('workflowNodeSchema discriminated union', () => {
  it('routes by type field', () => {
    const r = workflowNodeSchema.safeParse({ id: 'h', type: 'http', position: { x: 0, y: 0 }, data: { method: 'GET', url: 'https://example.com' } });
    expect(r.success).toBe(true);
  });
});

describe('triggerDataSchema', () => {
  it('accepts kind: job-started', () => {
    const r = triggerDataSchema.safeParse({ kind: 'job-started' });
    expect(r.success).toBe(true);
  });

  it('accepts kind: job-started with optional label', () => {
    const r = triggerDataSchema.safeParse({ kind: 'job-started', label: 'My label' });
    expect(r.success).toBe(true);
  });

  it('rejects unknown kind', () => {
    const r = triggerDataSchema.safeParse({ kind: 'unknown' });
    expect(r.success).toBe(false);
  });
});

describe('WorkflowEvent — workflow.graph.mutated variant', () => {
  it('accepts a workflow.graph.mutated event', () => {
    const ev: WorkflowEvent = {
      type: 'workflow.graph.mutated',
      runId: 'run_1',
      jobId: 'job_1',
      byNodeId: 'n1',
      ops: [],
      occurredAt: 0,
    };
    expect(ev.type).toBe('workflow.graph.mutated');
  });
});
