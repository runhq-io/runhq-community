import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useReactFlow } from '@xyflow/react';
import type { WorkflowNode } from '@runhq/server-protocol';
import { nodeDotClass } from './nodes/nodeStyles';
import { PALETTE_ITEMS, PALETTE_GROUPS, makePaletteNode } from './NodePalette';

export interface CanvasContextMenuPosition {
  /** Viewport-space cursor coordinates captured at right-click. */
  x: number;
  y: number;
}

export interface CanvasContextMenuProps {
  /** When non-null the menu is rendered at this viewport-space position. */
  position: CanvasContextMenuPosition | null;
  onClose: () => void;
  /** Called with a fully-formed node positioned at the cursor (in flow coords). */
  onAddNode: (node: WorkflowNode) => void;
}

const MENU_WIDTH = 200;
const MENU_MAX_HEIGHT = 360;
const VIEWPORT_PADDING = 8;

/**
 * Context menu surfaced on right-click of the canvas pane. Reuses the same
 * `PALETTE_ITEMS` source as the sidebar/modal so the available node types
 * stay in lockstep across all entry points.
 *
 * Must be rendered as a descendant of `<ReactFlow>` so `useReactFlow()` can
 * resolve the editor's internal context and project viewport coordinates into
 * flow coordinates — the menu drops new nodes exactly where the user clicked.
 */
export function CanvasContextMenu({ position, onClose, onAddNode }: CanvasContextMenuProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const { screenToFlowPosition } = useReactFlow();

  useEffect(() => {
    if (!position) return;
    const onKey = (e: KeyboardEvent) => {
      // The topmost layer owns Escape: caught on the way down (capture) and
      // stopped, so a page-level Escape handler (Server settings closes on it)
      // doesn't also fire and tear down the page under this layer.
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose(); }
    };
    const onDocPointerDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    window.addEventListener('keydown', onKey, true);
    // `mousedown` (not `click`) so a left-click that *also* selects a node
    // closes the menu before the click is interpreted by xyflow.
    //
    // Capture phase is required: xyflow uses d3-zoom internally, whose
    // `mousedown.zoom` handler on the pane calls `event.stopImmediatePropagation()`
    // (d3-zoom's `nopropagation`). A bubble-phase window listener never sees
    // the event, so clicks on the canvas would not close the menu.
    window.addEventListener('mousedown', onDocPointerDown, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('mousedown', onDocPointerDown, true);
    };
  }, [position, onClose]);

  if (!position) return null;

  // Clamp so the menu never opens off-screen, regardless of where the user
  // right-clicked. Falls back to flush-against-viewport-edge if the click was
  // very near the bottom/right.
  const left = Math.max(
    VIEWPORT_PADDING,
    Math.min(position.x, window.innerWidth - MENU_WIDTH - VIEWPORT_PADDING),
  );
  const top = Math.max(
    VIEWPORT_PADDING,
    Math.min(position.y, window.innerHeight - MENU_MAX_HEIGHT - VIEWPORT_PADDING),
  );

  const handlePick = (item: typeof PALETTE_ITEMS[number]) => {
    const node = makePaletteNode(item);
    node.position = screenToFlowPosition({ x: position.x, y: position.y });
    onAddNode(node);
    onClose();
  };

  return createPortal(
    <div
      ref={ref}
      role="menu"
      aria-label="Add node"
      className="fixed z-50 overflow-y-auto rounded-lg border border-slate-700 bg-slate-800 py-1 shadow-xl"
      style={{ left, top, width: MENU_WIDTH, maxHeight: MENU_MAX_HEIGHT }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {PALETTE_GROUPS.map((group, gIdx) => {
        const items = PALETTE_ITEMS.filter(i => i.group === group);
        if (items.length === 0) return null;
        return (
          <div key={group} className={gIdx > 0 ? 'mt-1 border-t border-slate-700/70 pt-1' : ''}>
            <div className="px-3 pb-0.5 pt-1.5 text-xs font-medium text-slate-400">{group}</div>
            {items.map(item => (
              <button
                key={`${item.type}-${item.label}`}
                type="button"
                role="menuitem"
                onClick={() => handlePick(item)}
                className="flex w-full items-center gap-2.5 px-3 py-1.5 text-sm text-slate-200 transition-colors hover:bg-slate-700/60"
              >
                <span className={`h-2 w-2 shrink-0 rounded-full ${nodeDotClass(item.type)}`} />
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        );
      })}
    </div>,
    document.body,
  );
}
