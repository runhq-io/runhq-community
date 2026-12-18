// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useNodeStatusMap, useToolEventsForNode, useToolCountByNode } from './TraceOverlay';
import { useWorkflowStore } from '../../stores/workflowStore';

beforeEach(() => {
  useWorkflowStore.setState({
    jobWorkflows: new Map(),
    agentWorkflows: new Map(),
    runs: new Map(),
    steps: new Map(),
    toolEvents: new Map(),
  });
});

describe('useNodeStatusMap', () => {
  it('returns empty map when runId is null', () => {
    const { result } = renderHook(() => useNodeStatusMap(null));
    expect(result.current.size).toBe(0);
  });

  it('returns empty map when runId has no steps', () => {
    const { result } = renderHook(() => useNodeStatusMap('r1'));
    expect(result.current.size).toBe(0);
  });

  it('reflects step statuses for the active run', () => {
    useWorkflowStore.setState({
      steps: new Map([['r1', [
        { id: 's1', runId: 'r1', nodeId: 'n1', nodeType: 'agent', status: 'running', startedAt: 0 },
        { id: 's2', runId: 'r1', nodeId: 'n2', nodeType: 'agent', status: 'completed', startedAt: 1 },
      ]]]) as any,
    });
    const { result } = renderHook(() => useNodeStatusMap('r1'));
    expect(result.current.get('n1')).toBe('running');
    expect(result.current.get('n2')).toBe('completed');
  });

  it('last step status for a nodeId wins', () => {
    useWorkflowStore.setState({
      steps: new Map([['r1', [
        { id: 's1', runId: 'r1', nodeId: 'n1', nodeType: 'agent', status: 'running', startedAt: 0 },
        { id: 's2', runId: 'r1', nodeId: 'n1', nodeType: 'agent', status: 'completed', startedAt: 1 },
      ]]]) as any,
    });
    const { result } = renderHook(() => useNodeStatusMap('r1'));
    expect(result.current.get('n1')).toBe('completed');
  });

  it('handles failed status', () => {
    useWorkflowStore.setState({
      steps: new Map([['r1', [
        { id: 's1', runId: 'r1', nodeId: 'n1', nodeType: 'agent', status: 'failed', startedAt: 0 },
      ]]]) as any,
    });
    const { result } = renderHook(() => useNodeStatusMap('r1'));
    expect(result.current.get('n1')).toBe('failed');
  });

  it('ignores steps from other runs', () => {
    useWorkflowStore.setState({
      steps: new Map([
        ['r1', [{ id: 's1', runId: 'r1', nodeId: 'n1', nodeType: 'agent', status: 'completed', startedAt: 0 }]],
        ['r2', [{ id: 's2', runId: 'r2', nodeId: 'n2', nodeType: 'agent', status: 'running', startedAt: 0 }]],
      ]) as any,
    });
    const { result } = renderHook(() => useNodeStatusMap('r1'));
    expect(result.current.get('n1')).toBe('completed');
    expect(result.current.has('n2')).toBe(false);
  });
});

describe('useToolEventsForNode', () => {
  it('returns empty array when runId or nodeId is null', () => {
    const { result: r1 } = renderHook(() => useToolEventsForNode(null, 'n1'));
    const { result: r2 } = renderHook(() => useToolEventsForNode('r1', null));
    expect(r1.current).toEqual([]);
    expect(r2.current).toEqual([]);
  });

  it('filters events to the requested nodeId', () => {
    useWorkflowStore.setState({
      toolEvents: new Map([['r1', [
        { id: 't1', nodeId: 'n1', toolName: 'task_status', startedAt: 0 },
        { id: 't2', nodeId: 'n2', toolName: 'terminal_run', startedAt: 1 },
        { id: 't3', nodeId: 'n1', toolName: 'task_comment', startedAt: 2 },
      ]]]) as any,
    });
    const { result } = renderHook(() => useToolEventsForNode('r1', 'n1'));
    expect(result.current.map(e => e.toolName)).toEqual(['task_status', 'task_comment']);
  });
});

describe('useToolCountByNode', () => {
  it('counts tool events per node for the given run', () => {
    useWorkflowStore.setState({
      toolEvents: new Map([['r1', [
        { id: 't1', nodeId: 'n1', toolName: 'task_status', startedAt: 0 },
        { id: 't2', nodeId: 'n1', toolName: 'task_comment', startedAt: 1 },
        { id: 't3', nodeId: 'n2', toolName: 'terminal_run', startedAt: 2 },
      ]]]) as any,
    });
    const { result } = renderHook(() => useToolCountByNode('r1'));
    expect(result.current.get('n1')).toBe(2);
    expect(result.current.get('n2')).toBe(1);
  });

  it('returns empty map when runId is null', () => {
    const { result } = renderHook(() => useToolCountByNode(null));
    expect(result.current.size).toBe(0);
  });
});
