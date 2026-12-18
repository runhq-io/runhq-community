import { describe, it, expect } from 'vitest';
import { buildResult } from './AgentRun.js';
import type { RouteCell } from './routeTool.js';
import type { AgentRunStartOptions } from './types.js';

/**
 * `buildResult` assembles the AgentRunResult from the run translator + the
 * route cell. The route() tool captures `{ edgeId, reason }` on the cell; this
 * test pins that the reason is threaded onto the result so workflow executors
 * (and ultimately the engine's edge.traversed event) can explain *why* the
 * agent advanced — not just *which* edge it took.
 */

// Minimal translator stub — buildResult only reads `.stats`.
const translatorStub = {
  stats: {
    lastAssistantText: 'done',
    lastVisibleText: 'done',
    inputTokens: 10,
    outputTokens: 5,
    toolCallCount: 1,
    failureCount: 0,
    terminalFailure: undefined,
  },
} as never;

const workflowNodeOpts = {
  surface: 'workflow-node',
  outgoingEdges: [{ id: 'e1' }, { id: 'e2', data: { isDefault: true } }],
} as unknown as AgentRunStartOptions;

describe('buildResult — route reason threading', () => {
  it('threads routeCell.decision.reason onto result.routeReason', () => {
    const routeCell: RouteCell = { decision: { edgeId: 'e1', reason: 'the draft is complete' } };
    const result = buildResult(translatorStub, routeCell, workflowNodeOpts, false);
    expect(result.takenEdgeId).toBe('e1');
    expect(result.routeReason).toBe('the draft is complete');
  });

  it('leaves routeReason unset when route() recorded no reason', () => {
    const routeCell: RouteCell = { decision: { edgeId: 'e1', reason: null } };
    const result = buildResult(translatorStub, routeCell, workflowNodeOpts, false);
    expect(result.takenEdgeId).toBe('e1');
    expect(result.routeReason ?? undefined).toBeUndefined();
  });

  it('does not set routeReason when the loop fell back without routing', () => {
    const routeCell: RouteCell = { decision: null };
    const result = buildResult(translatorStub, routeCell, workflowNodeOpts, false);
    // Fallback path resolves an edge but there is no agent rationale.
    expect(result.routeReason ?? undefined).toBeUndefined();
  });
});
