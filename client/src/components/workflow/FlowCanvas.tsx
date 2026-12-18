import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import {
  ReactFlow,
  Background,
  Controls,
  MarkerType,
  useReactFlow,
  useNodesInitialized,
  type Node,
  type Edge,
  type NodeChange,
  type EdgeChange,
  type Connection,
} from '@xyflow/react';
import type { WorkflowNode } from '@runhq/server-protocol';
import { nodeTypes } from './nodes';
import { AnimatedEdge } from './edges/AnimatedEdge';
import { CanvasContextMenu, type CanvasContextMenuPosition } from './CanvasContextMenu';
import { CanvasA11yLiveRegion } from './nodes/CanvasA11yLiveRegion';

const edgeTypes = { default: AnimatedEdge };

export interface FlowCanvasProps {
  nodes: Node[];
  edges: Edge[];
  readOnly?: boolean;
  onNodesChange?: (changes: NodeChange[]) => void;
  onEdgesChange?: (changes: EdgeChange[]) => void;
  onConnect?: (c: Connection) => void;
  onReconnect?: (oldEdge: Edge, newConnection: Connection) => void;
  onSelect?: (nodeId: string | null) => void;
  /**
   * Fires when a node is "activated" (double-clicked). Distinct from
   * `onSelect` (single-click → highlight + open inspector) so consumers can
   * hook an explicit "open this in a tab" gesture without hijacking the
   * inspector UX.
   */
  onNodeActivate?: (node: Node) => void;
  /** When provided, right-clicking the empty canvas opens a context menu that
   *  invokes this with a fully-formed node positioned at the cursor. */
  onAddNode?: (node: WorkflowNode) => void;
  /**
   * Programmatic recenter request from a parent (credential-request focus).
   * `token` increments on every request so re-focusing the same node still
   * triggers a recenter. Centering must happen inside the ReactFlow context,
   * so it's done by the `CenterOnNode` child rather than the parent editor.
   */
  centerRequest?: { nodeId: string; token: number } | null;
}

/**
 * The canvas in the app's own palette. React Flow draws from its `--xy-*`
 * variables; each is pointed at a token variable (client/tailwind.config.js),
 * which every theme re-points — so the canvas is the page (slate-900), nodes
 * are cards, edges are quiet and the selection is the accent, in Dark,
 * Daylight and Sand alike. `colorMode` stays "dark" only because the app is
 * written in dark-theme terms; nothing below reads its defaults.
 */
const tone = (family: string, step: number, alpha?: number) =>
  `rgb(var(--${family}-${step})${alpha === undefined ? '' : ` / ${alpha}`})`;
const CANVAS_THEME = {
  '--xy-background-color': tone('slate', 900),
  '--xy-background-pattern-dots-color': tone('slate', 600),
  '--xy-edge-stroke': tone('slate', 500),
  '--xy-edge-stroke-width': '1.5',
  '--xy-edge-stroke-selected': tone('blue', 300),
  '--xy-connectionline-stroke': tone('blue', 300),
  '--xy-connectionline-stroke-width': '1.5',
  '--xy-edge-label-background-color': tone('slate', 800),
  '--xy-edge-label-color': tone('slate', 200),
  '--xy-handle-background-color': tone('slate', 400),
  '--xy-handle-border-color': tone('slate', 800),
  '--xy-node-boxshadow-selected': 'none',
  '--xy-selection-background-color': tone('blue', 300, 0.08),
  '--xy-selection-border': `1px dashed ${tone('blue', 300, 0.6)}`,
  '--xy-controls-button-background-color': tone('slate', 800),
  '--xy-controls-button-background-color-hover': tone('slate', 700),
  '--xy-controls-button-color': tone('slate', 300),
  '--xy-controls-button-color-hover': tone('slate', 100),
  '--xy-controls-button-border-color': tone('slate', 700),
  '--xy-controls-box-shadow': 'none',
} as CSSProperties;

const FIT_VIEW_OPTIONS = { padding: 0.25, minZoom: 0.5, maxZoom: 1.25 } as const;

// Bind both Backspace (React Flow default) and Delete so the key behaves the
// way users expect on every keyboard layout — Mac laptops have Backspace, full
// keyboards have a dedicated Delete key, and Windows users reach for Delete.
const DELETE_KEYS = ['Backspace', 'Delete'] as const;

// Every edge represents directional flow (trigger → agent → next node). Render
// an arrow at the target end so the direction is always visible. Using
// `defaultEdgeOptions` means edges loaded from persistence inherit the marker
// without needing to migrate stored definitions.
const DEFAULT_EDGE_OPTIONS = {
  markerEnd: { type: MarkerType.ArrowClosed, width: 18, height: 18 },
} as const;

// Movement budget (pixels) between mousedown and mouseup before a press is
// reclassified from "click" to "drag/pan". Wired into xyflow's nodeClickDistance
// / paneClickDistance so onNodeClick / onPaneClick are suppressed past this
// threshold — preventing the inspector from popping open mid-drag.
const CLICK_DISTANCE = 5;

/**
 * Fits the viewport once the ReactFlow instance reports that every node has
 * been measured. This is the deterministic signal — `fitView`'s prop form fires
 * synchronously at mount, before measurements complete and before the
 * container has its final width, so the calculated zoom is wrong. Reading
 * `useNodesInitialized()` removes the race entirely: the effect runs the
 * frame React commits with measurement state flipping to `true`.
 *
 * Mounted as a child of `<ReactFlow>` so it consumes the editor's internal
 * context (no extra `<ReactFlowProvider>` is required, which the existing
 * tests note is incompatible with the jsdom + RAF environment).
 */
function FitOnFirstMeasure() {
  const initialized = useNodesInitialized();
  const { fitView } = useReactFlow();
  const fittedRef = useRef(false);

  useEffect(() => {
    if (!initialized || fittedRef.current) return;
    fittedRef.current = true;
    fitView(FIT_VIEW_OPTIONS);
  }, [initialized, fitView]);

  return null;
}

/**
 * Centers the viewport on a node when the parent issues a `centerRequest`.
 * Must be a child of `<ReactFlow>` to consume the editor context (same
 * constraint as `FitOnFirstMeasure`). Keyed on the request token so a repeat
 * focus of the same node recenters again.
 */
function CenterOnNode({ request }: { request?: { nodeId: string; token: number } | null }) {
  const { getNode, setCenter, getZoom } = useReactFlow();
  const lastTokenRef = useRef<number | null>(null);

  useEffect(() => {
    if (!request || request.token === lastTokenRef.current) return;
    const node = getNode(request.nodeId);
    if (!node) return;
    lastTokenRef.current = request.token;
    const w = node.measured?.width ?? node.width ?? 0;
    const h = node.measured?.height ?? node.height ?? 0;
    void setCenter(
      node.position.x + w / 2,
      node.position.y + h / 2,
      { zoom: Math.max(getZoom(), 1), duration: 400 },
    );
  }, [request, getNode, setCenter, getZoom]);

  return null;
}

export function FlowCanvas(props: FlowCanvasProps) {
  const [menuPos, setMenuPos] = useState<CanvasContextMenuPosition | null>(null);
  const canAddNode = !props.readOnly && !!props.onAddNode;

  const onPaneContextMenu = useCallback(
    (event: React.MouseEvent | MouseEvent) => {
      if (!canAddNode) return;
      event.preventDefault();
      setMenuPos({ x: event.clientX, y: event.clientY });
    },
    [canAddNode],
  );

  const closeMenu = useCallback(() => setMenuPos(null), []);

  return (
    <ReactFlow
      nodes={props.nodes}
      edges={props.edges}
      onNodesChange={props.readOnly ? undefined : props.onNodesChange}
      onEdgesChange={props.readOnly ? undefined : props.onEdgesChange}
      onConnect={props.readOnly ? undefined : props.onConnect}
      onReconnect={props.readOnly ? undefined : props.onReconnect}
      // Inspector visibility is gesture-driven, not selection-driven. We intentionally
      // do NOT bridge xyflow's onSelectionChange to onSelect: xyflow flips selection
      // state on mousedown, which would pop the inspector open the instant the user
      // grabs a node to drag. Use onNodeClick/onPaneClick instead — combined with
      // nodeClickDistance/paneClickDistance, these fire only when mouseup lands within
      // CLICK_DISTANCE px of mousedown (a true "click", not a drag).
      onNodeClick={(_e, node) => props.onSelect?.(node.id)}
      onPaneClick={() => props.onSelect?.(null)}
      nodeClickDistance={CLICK_DISTANCE}
      paneClickDistance={CLICK_DISTANCE}
      onNodeDoubleClick={props.onNodeActivate ? (_e, node) => props.onNodeActivate!(node) : undefined}
      onPaneContextMenu={canAddNode ? onPaneContextMenu : undefined}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      defaultEdgeOptions={DEFAULT_EDGE_OPTIONS}
      deleteKeyCode={props.readOnly ? null : [...DELETE_KEYS]}
      nodesDraggable={!props.readOnly}
      nodesConnectable={!props.readOnly}
      elementsSelectable={!props.readOnly}
      proOptions={{ hideAttribution: true }}
      colorMode="dark"
      style={CANVAS_THEME}
    >
      <FitOnFirstMeasure />
      <CenterOnNode request={props.centerRequest} />
      <Background gap={20} size={1.25} />
      <Controls fitViewOptions={FIT_VIEW_OPTIONS} className="overflow-hidden rounded-lg border border-slate-700" />
      <CanvasA11yLiveRegion />
      {canAddNode && (
        <CanvasContextMenu
          position={menuPos}
          onClose={closeMenu}
          onAddNode={(node) => props.onAddNode!(node)}
        />
      )}
    </ReactFlow>
  );
}
