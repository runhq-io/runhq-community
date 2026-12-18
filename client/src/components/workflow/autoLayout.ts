import * as dagre from '@dagrejs/dagre';
import type { WorkflowNode } from '@runhq/server-protocol';

// Type-default node dimensions used when xyflow hasn't measured a node yet
// (i.e., on first paint before mount, or in the cold-viewer case). Once
// xyflow stamps `measured.{width,height}` after a real render pass, those
// override these defaults — `autoLayout` reads `measured` first.
const NODE_SIZE_DEFAULTS: Record<WorkflowNode['type'], { width: number; height: number }> = {
  trigger:  { width: 200, height: 60 },
  terminal: { width: 220, height: 80 },
  http:     { width: 220, height: 80 },
  file:     { width: 220, height: 80 },
  chat:     { width: 220, height: 80 },
  worktree: { width: 200, height: 70 },
  'live-coder': { width: 220, height: 70 },
  end:      { width: 160, height: 60 },
};

// Structural input shape — both xyflow's `Node` and the protocol's
// `WorkflowNode` satisfy this without casts.
export interface LayoutNodeInput {
  id: string;
  type: string;
  position: { x: number; y: number };
  measured?: { width?: number; height?: number };
  width?: number;
  height?: number;
}

export interface LayoutEdgeInput {
  source: string;
  target: string;
}

export function autoLayout<N extends LayoutNodeInput>(
  nodes: N[],
  edges: LayoutEdgeInput[],
): N[] {
  if (nodes.length === 0) return nodes;
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: 'LR', ranksep: 90, nodesep: 50 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of nodes) {
    const fallback = NODE_SIZE_DEFAULTS[n.type as WorkflowNode['type']] ?? { width: 200, height: 80 };
    const width  = n.measured?.width  ?? n.width  ?? fallback.width;
    const height = n.measured?.height ?? n.height ?? fallback.height;
    g.setNode(n.id, { width, height });
  }
  for (const e of edges) g.setEdge(e.source, e.target);
  dagre.layout(g);
  return nodes.map(n => {
    const { x, y, width, height } = g.node(n.id);
    // dagre returns node centers; xyflow stores top-left corners. Convert.
    return { ...n, position: { x: x - width / 2, y: y - height / 2 } };
  });
}

export function hasUnpositionedNodes(
  nodes: { position?: { x: number; y: number } | null }[],
  sentinel: { x: number; y: number },
): boolean {
  // A node with NO position is, by definition, unpositioned — treat it the
  // same as one parked at the server sentinel so it gets laid out (rather than
  // crashing on the deref). `autoLayout` assigns positions to every node, so
  // routing these through it is safe and produces a valid graph.
  return nodes.some(n => !n.position || (n.position.x === sentinel.x && n.position.y === sentinel.y));
}
