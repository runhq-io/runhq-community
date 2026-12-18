import { describe, it, expect } from 'vitest';
import { createOperatorMetrics } from './metrics.js';

describe('OperatorMetrics', () => {
  it('counts turn totals by status', () => {
    const m = createOperatorMetrics();
    m.incTurnTotal('completed');
    m.incTurnTotal('completed');
    m.incTurnTotal('failed');
    const snap = m.getSnapshot();
    expect(snap.turnTotal[JSON.stringify({ status: 'completed' })]).toBe(2);
    expect(snap.turnTotal[JSON.stringify({ status: 'failed' })]).toBe(1);
  });

  it('records turn duration observations as a histogram', () => {
    const m = createOperatorMetrics();
    m.observeTurnDuration('completed', 100);
    m.observeTurnDuration('completed', 200);
    m.observeTurnDuration('failed', 50);
    const snap = m.getSnapshot();
    const completedKey = JSON.stringify({ status: 'completed' });
    expect(snap.turnDurationMs[completedKey].count).toBe(2);
    expect(snap.turnDurationMs[completedKey].sum).toBe(300);
    expect(snap.turnDurationMs[completedKey].values).toEqual([100, 200]);
    expect(snap.turnDurationMs[JSON.stringify({ status: 'failed' })].count).toBe(1);
  });

  it('accumulates cache-read tokens; ignores non-positive values', () => {
    const m = createOperatorMetrics();
    m.addCacheReadTokens(50);
    m.addCacheReadTokens(0);
    m.addCacheReadTokens(-10); // ignored
    m.addCacheReadTokens(20);
    expect(m.getSnapshot().cacheReadTokensTotal).toBe(70);
  });

  it('counts tool calls by tool + status', () => {
    const m = createOperatorMetrics();
    m.incToolCall('graph_inspect', 'ok');
    m.incToolCall('graph_inspect', 'ok');
    m.incToolCall('graph_inspect', 'err');
    m.incToolCall('run_history', 'ok');
    const snap = m.getSnapshot();
    expect(snap.toolCallTotal[JSON.stringify({ status: 'ok', tool: 'graph_inspect' })]).toBe(2);
    expect(snap.toolCallTotal[JSON.stringify({ status: 'err', tool: 'graph_inspect' })]).toBe(1);
    expect(snap.toolCallTotal[JSON.stringify({ status: 'ok', tool: 'run_history' })]).toBe(1);
  });

  it('reset() clears every counter and histogram', () => {
    const m = createOperatorMetrics();
    m.incTurnTotal('completed');
    m.observeTurnDuration('completed', 100);
    m.addCacheReadTokens(50);
    m.incToolCall('graph_inspect', 'ok');
    m.reset();
    const snap = m.getSnapshot();
    expect(snap.turnTotal).toEqual({});
    expect(snap.turnDurationMs).toEqual({});
    expect(snap.cacheReadTokensTotal).toBe(0);
    expect(snap.toolCallTotal).toEqual({});
  });
});
