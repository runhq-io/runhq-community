import { describe, it, expect } from 'vitest';
import { getRunState } from './runState.js';
import type { PersistedStep } from './runService.js';
import type { PersistedRunEvent } from './runEventsStore.js';
import type { WorkflowDefinition } from '@runhq/server-protocol';

function buildDeps(opts: {
  def: WorkflowDefinition;
  steps?: PersistedStep[];
  events?: PersistedRunEvent[];
}) {
  return {
    runSvc: { listSteps: (_runId: string) => opts.steps ?? [] },
    eventsStore: {
      list: (_args: { runId: string; limit: number; offset: number }) => opts.events ?? [],
    },
    workflowSvc: {
      getJobWorkflow: (_jobId: string) => ({
        id: 'jw_1',
        jobId: 'job_x',
        agentId: null,
        definition: opts.def,
        forkedFromVersion: 1,
        forkedAt: 0,
        updatedAt: 0,
      }),
    },
  };
}

const DEF: WorkflowDefinition = {
  nodes: [
    { id: 'trigger_AAA', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } } as any,
    { id: 'agent_BBB', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo', instructions: '' } } as any,
    { id: 'http_CCC', type: 'http', position: { x: 0, y: 0 }, data: { url: 'https://x.com/api', method: 'POST' } } as any,
  ],
  edges: [
    { id: 'edge_E1', source: 'trigger_AAA', target: 'agent_BBB' },
    { id: 'edge_E2', source: 'agent_BBB', target: 'http_CCC' },
  ],
};

function step(partial: Partial<PersistedStep> & Pick<PersistedStep, 'nodeId' | 'status'>): PersistedStep {
  return {
    id: partial.id ?? 'step_' + Math.random().toString(36).slice(2, 8),
    runId: partial.runId ?? 'run_x',
    nodeId: partial.nodeId,
    nodeType: partial.nodeType ?? ('agent' as any),
    status: partial.status,
    input: partial.input,
    output: partial.output,
    error: partial.error,
    startedAt: partial.startedAt ?? 1,
    endedAt: partial.endedAt,
    durationMs: partial.durationMs,
  };
}

function edgeTraversedEvent(opts: {
  seq: number;
  runId?: string;
  edgeId: string;
  fromNodeId?: string;
  toNodeId?: string;
  occurredAt: number;
}): PersistedRunEvent {
  const runId = opts.runId ?? 'run_x';
  return {
    seq: opts.seq,
    type: 'workflow.edge.traversed',
    nodeId: null,
    payload: {
      type: 'workflow.edge.traversed',
      runId,
      edgeId: opts.edgeId,
      fromNodeId: opts.fromNodeId ?? 'trigger_AAA',
      toNodeId: opts.toNodeId ?? 'agent_BBB',
      occurredAt: opts.occurredAt,
    },
    occurredAt: opts.occurredAt,
  };
}

describe('getRunState', () => {
  it('all pending when no steps recorded', () => {
    const deps = buildDeps({ def: DEF });
    const s = getRunState(deps as any, 'job_x', 'run_x');
    expect(s.nodes.trigger_AAA.status).toBe('pending');
    expect(s.nodes.agent_BBB.status).toBe('pending');
    expect(s.nodes.http_CCC.status).toBe('pending');
    expect(s.edges.edge_E1.taken).toBe(false);
    expect(s.edges.edge_E2.taken).toBe(false);
  });

  it('done for nodes with a completed step', () => {
    const deps = buildDeps({
      def: DEF,
      steps: [
        step({ nodeId: 'trigger_AAA', nodeType: 'trigger' as any, status: 'completed', startedAt: 1, endedAt: 2 }),
      ],
    });
    const s = getRunState(deps as any, 'job_x', 'run_x');
    expect(s.nodes.trigger_AAA.status).toBe('done');
    expect(s.nodes.trigger_AAA.attempts).toBe(1);
    expect(s.nodes.trigger_AAA.lastFinishedAt).toBe(2);
  });

  it('failed surfaces lastError', () => {
    const deps = buildDeps({
      def: DEF,
      steps: [
        step({ nodeId: 'agent_BBB', status: 'failed', error: 'rate limit', startedAt: 1, endedAt: 2 }),
      ],
    });
    const s = getRunState(deps as any, 'job_x', 'run_x');
    expect(s.nodes.agent_BBB.status).toBe('failed');
    expect(s.nodes.agent_BBB.lastError).toBe('rate limit');
    expect(s.nodes.agent_BBB.lastFinishedAt).toBe(2);
  });

  it('counts attempts across multiple step records for the same node', () => {
    const deps = buildDeps({
      def: DEF,
      steps: [
        step({ nodeId: 'agent_BBB', status: 'failed', error: 'first', startedAt: 1, endedAt: 2 }),
        step({ nodeId: 'agent_BBB', status: 'completed', startedAt: 3, endedAt: 4 }),
      ],
    });
    const s = getRunState(deps as any, 'job_x', 'run_x');
    expect(s.nodes.agent_BBB.attempts).toBe(2);
    expect(s.nodes.agent_BBB.status).toBe('done');
    // Retain lastError across a later success — "this failed before but recovered" signal.
    expect(s.nodes.agent_BBB.lastError).toBe('first');
    expect(s.nodes.agent_BBB.lastFinishedAt).toBe(4);
  });

  it('marks edge taken from workflow.edge.traversed event', () => {
    const deps = buildDeps({
      def: DEF,
      events: [
        edgeTraversedEvent({ seq: 1, edgeId: 'edge_E1', occurredAt: 100 }),
      ],
    });
    const s = getRunState(deps as any, 'job_x', 'run_x');
    expect(s.edges.edge_E1.taken).toBe(true);
    expect(s.edges.edge_E1.takenAt).toBe(100);
    expect(s.edges.edge_E2.taken).toBe(false);
  });

  it('running status for a step still in flight', () => {
    const deps = buildDeps({
      def: DEF,
      steps: [
        step({ nodeId: 'agent_BBB', status: 'running', startedAt: 1 }),
      ],
    });
    const s = getRunState(deps as any, 'job_x', 'run_x');
    expect(s.nodes.agent_BBB.status).toBe('running');
    expect(s.nodes.agent_BBB.attempts).toBe(1);
  });

  it('skipped status is projected from a skipped step', () => {
    const deps = buildDeps({
      def: DEF,
      steps: [
        step({ nodeId: 'http_CCC', nodeType: 'http' as any, status: 'skipped', startedAt: 1, endedAt: 2 }),
      ],
    });
    const s = getRunState(deps as any, 'job_x', 'run_x');
    expect(s.nodes.http_CCC.status).toBe('skipped');
  });

  it('returns empty maps when getJobWorkflow returns null', () => {
    const deps = {
      runSvc: { listSteps: () => [] },
      eventsStore: { list: () => [] },
      workflowSvc: { getJobWorkflow: () => null },
    };
    const s = getRunState(deps as any, 'job_missing', 'run_x');
    expect(s.runId).toBe('run_x');
    expect(s.jobId).toBe('job_missing');
    expect(s.nodes).toEqual({});
    expect(s.edges).toEqual({});
  });
});
