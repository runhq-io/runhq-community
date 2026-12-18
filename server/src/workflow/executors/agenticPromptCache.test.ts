import { describe, it, expect } from 'vitest';
import { buildAgenticRunArgs } from './agenticBase.js';
import type { ExecutionContext } from './base.js';

// Fake engine that yields a non-empty workflow topology (legacy formatTopology
// path: getRunState undefined → formatTopology(def, cursorId)).
const engine = {
  getJobDefinition: () => ({
    nodes: [
      { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'cron', schedule: '0 0 1 * *' } },
      { id: 'n1', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo' } },
    ],
    edges: [{ id: 'e', source: 't', target: 'n1' }],
    flags: { allowAgentModification: true },
  }),
  getRunState: () => undefined,
} as any;

// Fake memory store exposing a growing namespace summary.
const memory = { namespaceSummary: () => [{ namespace: 'posted', count: 3 }] } as any;

function exec(over: Partial<ExecutionContext> = {}): ExecutionContext {
  return {
    runId: 'run-1', jobId: 'job-1', agentId: 'agent-1',
    ctx: { $job: { allTaskDetails: 'Publish a daily blog' } },
    signal: new AbortController().signal,
    emit: () => {}, getOutgoingEdges: () => [],
    memory,
    ...over,
  } as ExecutionContext;
}

const node = { id: 'n1', type: 'terminal', position: { x: 0, y: 0 }, data: {} } as any;
const agent = { id: 'agent-1', name: 'A', serverId: 's1', config: {} } as any;

describe('buildAgenticRunArgs — prompt-cache stability (volatile content out of system)', () => {
  it('keeps run-volatile topology + memory summary OUT of the cached system prompt', () => {
    const r = buildAgenticRunArgs({
      agent, node, exec: exec(),
      baseToolPolicyInclude: ['terminal_run'],
      nodeScopedTools: [],
      instructions: 'DO THE THING',
      userMessage: 'Begin.',
      workflowService: { getJobWorkflow: () => ({ definition: {} }) } as any,
      engine,
    });
    // System layers: stable instructions + objective only — NO topology, NO memory summary.
    expect(r.promptLayers!.stepInstructions).toBe('DO THE THING');
    expect((r.promptLayers as any).workflowTopology).toBeUndefined();
    expect(r.promptLayers!.stepInstructions).not.toMatch(/workflow_topology|Cross-run memory|posted/);
    expect(JSON.stringify(r.promptLayers!)).not.toMatch(/workflow_topology|Cross-run memory/);
  });

  it('moves topology + memory summary into the first user turn (after the cache breakpoint)', () => {
    const r = buildAgenticRunArgs({
      agent, node, exec: exec(),
      baseToolPolicyInclude: ['terminal_run'],
      nodeScopedTools: [],
      instructions: 'DO THE THING',
      userMessage: 'Begin.',
      workflowService: { getJobWorkflow: () => ({ definition: {} }) } as any,
      engine,
    });
    expect(r.userMessage).toMatch(/<workflow_topology>/);
    expect(r.userMessage).toMatch(/posted/);       // memory namespace summary present
    expect(r.userMessage).toMatch(/Begin\.$/);     // original kickoff preserved at the end
  });

  it('system prompt layers are byte-identical across two runs with DIFFERENT topology', () => {
    // Run A: cursor at n1. Run B: a different live topology (cursor + statuses
    // differ run-to-run). The cached system layers must not change.
    const engineB = {
      getJobDefinition: engine.getJobDefinition,
      getRunState: () => undefined,
    } as any;
    const a = buildAgenticRunArgs({
      agent, node, exec: exec({ runId: 'run-A' }),
      baseToolPolicyInclude: ['terminal_run'], nodeScopedTools: [],
      instructions: 'DO THE THING', userMessage: 'Begin.',
      workflowService: { getJobWorkflow: () => ({ definition: {} }) } as any, engine,
    });
    const b = buildAgenticRunArgs({
      agent, node: { ...node, id: 'n1' }, exec: exec({ runId: 'run-B' }),
      baseToolPolicyInclude: ['terminal_run'], nodeScopedTools: [],
      instructions: 'DO THE THING', userMessage: 'Begin.',
      workflowService: { getJobWorkflow: () => ({ definition: {} }) } as any, engine: engineB,
    });
    // The system layers (what gets the cache_control breakpoint) are identical →
    // the prefix is reused across runs instead of rewritten.
    expect(JSON.stringify(a.promptLayers!)).toBe(JSON.stringify(b.promptLayers!));
  });
});
