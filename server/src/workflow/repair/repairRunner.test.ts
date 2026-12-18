import { describe, it, expect } from 'vitest';
import { buildRepairDecisionTool, type RepairDecisionCapture } from './repairDecisionTool.js';
import { buildRepairRunner } from './repairRunner.js';
import type { AgentRunStartOptions } from '../../agent/types.js';

describe('repair_decision tool', () => {
  it('captures a retry decision', async () => {
    const cap: RepairDecisionCapture = { value: null };
    const t = buildRepairDecisionTool(cap);
    const r = await t.handle({ action: 'retry', reason: 'fixed the URL' });
    expect(r.success).toBe(true);
    expect(cap.value).toEqual({ action: 'retry', reason: 'fixed the URL' });
  });

  it('captures reroute with targetNodeId', async () => {
    const cap: RepairDecisionCapture = { value: null };
    await buildRepairDecisionTool(cap).handle({ action: 'reroute', targetNodeId: 'n2', reason: 'skip broken node' });
    expect(cap.value).toEqual({ action: 'reroute', targetNodeId: 'n2', reason: 'skip broken node' });
  });

  it('rejects an unknown action', async () => {
    const cap: RepairDecisionCapture = { value: null };
    const r = await buildRepairDecisionTool(cap).handle({ action: 'explode', reason: 'x' });
    expect(r.success).toBe(false);
    expect(cap.value).toBeNull();
  });

  it('rejects reroute without targetNodeId', async () => {
    const cap: RepairDecisionCapture = { value: null };
    const r = await buildRepairDecisionTool(cap).handle({ action: 'reroute', reason: 'x' });
    expect(r.success).toBe(false);
  });
});

describe('RepairRunner', () => {
  // Minimal fake AgentRun starter: invokes the repair_decision tool the way the
  // real loop would, then resolves. Lets us assert the runner returns the decision.
  function fakeStarter(call: (opts: AgentRunStartOptions & { userMessage: string }) => Promise<void>) {
    return (opts: AgentRunStartOptions & { userMessage: string }) => {
      const handle = {
        on: () => handle,
        result: (async () => { await call(opts); return { finalText: '', tokensConsumed: 0 }; })(),
      };
      return handle as never;
    };
  }

  const baseDeps = {
    resolveAgent: () => ({ id: 'a1', serverId: 's1', config: {} }),
    workflowService: { getJobWorkflow: () => ({ definition: { nodes: [], edges: [] } }) } as never,
  };

  it('returns the decision the agent recorded via repair_decision', async () => {
    const runAgent = fakeStarter(async (opts) => {
      const tool = opts.additionalTools?.find(t => t.definition.name === 'repair_decision');
      await tool!.handle({ action: 'retry', reason: 'patched url' });
    });
    const runner = buildRepairRunner({ ...baseDeps, runAgent } as never);
    const decision = await runner.attempt({
      node: { id: 'n1', type: 'http', data: {} } as never,
      error: 'boom',
      exec: { jobId: 'j1', runId: 'r1', agentId: 'a1', ctx: {}, signal: new AbortController().signal, getOutgoingEdges: () => [] } as never,
    });
    expect(decision).toEqual({ action: 'retry', reason: 'patched url' });
  });

  it('defaults to abort when the agent ends without deciding', async () => {
    const runAgent = fakeStarter(async () => { /* no decision */ });
    const runner = buildRepairRunner({ ...baseDeps, runAgent } as never);
    const decision = await runner.attempt({
      node: { id: 'n1', type: 'http', data: {} } as never,
      error: 'boom',
      exec: { jobId: 'j1', runId: 'r1', agentId: 'a1', ctx: {}, signal: new AbortController().signal, getOutgoingEdges: () => [] } as never,
    });
    expect(decision.action).toBe('abort');
  });
});
