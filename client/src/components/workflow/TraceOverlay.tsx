import { useWorkflowStore, type ToolEventRecord } from '../../stores/workflowStore';

export type TraceStatus = 'running' | 'completed' | 'failed';

export function useNodeStatusMap(runId: string | null): Map<string, TraceStatus> {
  const steps = useWorkflowStore(s => (runId ? s.steps.get(runId) ?? [] : []));
  const map = new Map<string, TraceStatus>();
  for (const step of steps) {
    if (step.status === 'running' || step.status === 'completed' || step.status === 'failed') {
      // Last status for a given nodeId wins (steps in order).
      map.set(step.nodeId, step.status as TraceStatus);
    }
  }
  return map;
}

/**
 * Tool call records for a specific node within an active run, in chronological
 * order. Returns an empty array when no run is selected or the node hasn't
 * fired any tool calls. Re-renders incrementally as new `workflow.step.tool`
 * events arrive.
 */
export function useToolEventsForNode(runId: string | null, nodeId: string | null): ToolEventRecord[] {
  return useWorkflowStore(s => {
    if (!runId || !nodeId) return [];
    return (s.toolEvents.get(runId) ?? []).filter(r => r.nodeId === nodeId);
  });
}

/**
 * Per-node tool-call counts for the active run — used by FlowCanvas/UI
 * surfaces that want to show a small badge ("🔧 3") on each node without
 * subscribing to the full event stream.
 */
export function useToolCountByNode(runId: string | null): Map<string, number> {
  return useWorkflowStore(s => {
    const map = new Map<string, number>();
    if (!runId) return map;
    for (const r of s.toolEvents.get(runId) ?? []) {
      map.set(r.nodeId, (map.get(r.nodeId) ?? 0) + 1);
    }
    return map;
  });
}
