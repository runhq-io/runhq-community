import { describe, it, expect } from 'vitest';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import { shouldWorkflowTakeOver } from './modifyWorkflow.js';

/**
 * Regression for the "make daily blog post → empty 18ms run, no graph"
 * bug. jobs.ts set `routedToWorkflow = true` whenever the
 * job's workflow had a job-started trigger — but the planner-free seed is
 * *only* a job-started trigger. That forced shouldAutoStart=false, skipped
 * `routeJobKickoff` (the design loop) entirely, and fired the empty seed
 * trigger. An unbuilt seed must NOT take over — it must fall through to the
 * design loop so the pipeline is actually built.
 */
const def = (nodes: any[]): WorkflowDefinition => ({ nodes, edges: [] } as WorkflowDefinition);

describe('shouldWorkflowTakeOver', () => {
  it('UNBUILT SEED (job-started trigger only) → false (must reach the design loop)', () => {
    expect(shouldWorkflowTakeOver(def([
      { id: 't', type: 'trigger', data: { kind: 'job-started' } },
    ]))).toBe(false);
  });

  it('unbuilt seed (trigger + end, no work nodes) → false', () => {
    expect(shouldWorkflowTakeOver(def([
      { id: 't', type: 'trigger', data: { kind: 'job-started' } },
      { id: 'e', type: 'end', data: {} },
    ]))).toBe(false);
  });

  it('BUILT pipeline with a job-started trigger → true (takes over, unchanged)', () => {
    expect(shouldWorkflowTakeOver(def([
      { id: 't', type: 'trigger', data: { kind: 'job-started' } },
      { id: 'c', type: 'chat', data: {} },
      { id: 'h', type: 'http', data: {} },
      { id: 'e', type: 'end', data: {} },
    ]))).toBe(true);
  });

  it('built pipeline but NO job-started trigger (e.g. cron only) → false', () => {
    expect(shouldWorkflowTakeOver(def([
      { id: 't', type: 'trigger', data: { kind: 'cron' } },
      { id: 'c', type: 'chat', data: {} },
    ]))).toBe(false);
  });

  it('empty graph → false', () => {
    expect(shouldWorkflowTakeOver(def([]))).toBe(false);
  });
});
