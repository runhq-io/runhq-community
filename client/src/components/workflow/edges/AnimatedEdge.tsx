import { useEffect, useState } from 'react';
import { BaseEdge, getBezierPath, type EdgeProps } from '@xyflow/react';

/** Spec: 600ms marching-ants on each edge.traversed event. */
const EDGE_ANIMATION_MS = 600;

/**
 * Lightweight pub/sub so the edge component (rendered for every edge in
 * the canvas) can react to a per-edgeId pulse without subscribing each
 * edge to the WS event stream individually. The hook in
 * useWorkflowCanvasState calls `recordEdgeTraversal(edgeId)` whenever a
 * `workflow.edge.traversed` event arrives.
 */
type Listener = (edgeId: string) => void;
const listeners = new Set<Listener>();

export function recordEdgeTraversal(edgeId: string): void {
  for (const l of listeners) l(edgeId);
}

/**
 * Custom xyflow edge. All edges render uniformly (the canvas reads by node
 * type, not edge provenance — `data.addedBy` is intentionally not
 * visualized). The
 * only edge decoration is the transient traversal spotlight: the edge being
 * traversed marches for {@link EDGE_ANIMATION_MS} via the `wf-edge-traversed`
 * class (keyframes in index.css).
 */
export function AnimatedEdge(props: EdgeProps) {
  const [animating, setAnimating] = useState(false);

  useEffect(() => {
    const onTraversal: Listener = (edgeId) => {
      if (edgeId !== props.id) return;
      setAnimating(true);
      const t = setTimeout(() => setAnimating(false), EDGE_ANIMATION_MS);
      return () => clearTimeout(t);
    };
    listeners.add(onTraversal);
    return () => { listeners.delete(onTraversal); };
  }, [props.id]);

  const [edgePath] = getBezierPath({
    sourceX: props.sourceX, sourceY: props.sourceY,
    targetX: props.targetX, targetY: props.targetY,
    sourcePosition: props.sourcePosition, targetPosition: props.targetPosition,
  });

  return (
    <BaseEdge
      id={props.id}
      path={edgePath}
      style={props.style}
      markerEnd={props.markerEnd as string | undefined}
      className={animating ? 'wf-edge-traversed' : undefined}
    />
  );
}
