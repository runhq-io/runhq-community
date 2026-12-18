import { createContext, useContext, type ReactNode } from 'react';
import { useWorkflowStateStore, type NodeRuntimeState } from '../../stores/useWorkflowStateStore';

interface CanvasRuntime {
  /** Returns the runtime state for `nodeId` in the active channel, or 'idle'. */
  getNodeState: (nodeId: string) => NodeRuntimeState;
  /** Channel id this canvas is observing. */
  channelId: string | null;
}

export const CanvasRuntimeContext = createContext<CanvasRuntime | null>(null);

/**
 * Wraps a FlowCanvas subtree so individual node components can read their
 * runtime state via context. xyflow's NodeProps only expose the node's
 * static `data`, so we bridge through context rather than pumping state
 * via `data` (which would force a full prop-diff cycle on every event).
 */
export function CanvasRuntimeProvider({ channelId, children }: {
  channelId: string | null;
  children: ReactNode;
}) {
  // Subscribing to the inner Map lets every node component re-render
  // when ANY node's state changes; the cost is acceptable because
  // xyflow already memoizes node renders by data identity. If profiling
  // ever shows a bottleneck, we'd switch to per-node subscription
  // (Zustand's selector + custom equality on a single nodeId entry).
  const inner = useWorkflowStateStore(s => (channelId ? s.byChannel.get(channelId) : undefined));

  const value: CanvasRuntime = {
    channelId,
    getNodeState: (nodeId) => (inner?.get(nodeId) ?? 'idle'),
  };

  return <CanvasRuntimeContext.Provider value={value}>{children}</CanvasRuntimeContext.Provider>;
}

export function useNodeRuntimeState(nodeId: string): NodeRuntimeState {
  const ctx = useContext(CanvasRuntimeContext);
  if (!ctx) throw new Error('useNodeRuntimeState must be used inside <CanvasRuntimeProvider>');
  return ctx.getNodeState(nodeId);
}

export function useCanvasChannelId(): string | null {
  const ctx = useContext(CanvasRuntimeContext);
  if (!ctx) throw new Error('useCanvasChannelId must be used inside <CanvasRuntimeProvider>');
  return ctx.channelId;
}
