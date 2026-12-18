import { useLayoutEffect, useState, type RefObject } from 'react';

export interface AnchoredPopoverPos {
  top: number;
  left: number;
}

/** Gap between the anchor and the popover. */
const GAP = 4;
/** Minimum clearance kept from every viewport edge. */
const MARGIN = 8;

/**
 * Viewport-aware placement for a fixed-position portal popover anchored to a
 * trigger element: below the anchor when there is room, flipped above it when
 * a below placement would run off the bottom of the viewport (and clamped as
 * a last resort when it fits on neither side), aligned with the anchor's left
 * edge (`align: 'left'`, the default) or its right edge (`align: 'right'`,
 * for overflow menus on the far side of a row) and clamped inside the
 * viewport horizontally either way.
 *
 * The popover's height is only knowable once it has rendered, so callers must
 * render it whenever `open` is true and hide it until a position exists:
 *
 *   style={{ position: 'fixed', top: pos?.top ?? 0, left: pos?.left ?? 0,
 *            width, visibility: pos ? undefined : 'hidden' }}
 *
 * The measure runs in a layout effect on every commit while open — before
 * paint, so the hidden frame is never visible — which also re-places the
 * popover when its content changes height (e.g. a status line appearing).
 */
export function useAnchoredPopover(
  open: boolean,
  anchorRef: RefObject<HTMLElement | null>,
  popoverRef: RefObject<HTMLElement | null>,
  width: number,
  align: 'left' | 'right' = 'left',
): AnchoredPopoverPos | null {
  const [pos, setPos] = useState<AnchoredPopoverPos | null>(null);

  // Deliberately no dependency array: re-measure after every commit while
  // open (content changes move the popover's height). The equality guard
  // below stops the measure → setState loop.
  useLayoutEffect(() => {
    if (!open) {
      if (pos) setPos(null);
      return;
    }
    const anchor = anchorRef.current;
    const popover = popoverRef.current;
    if (!anchor || !popover) return;
    const r = anchor.getBoundingClientRect();
    const height = popover.getBoundingClientRect().height;
    const preferred = align === 'right' ? r.right - width : r.left;
    const left = Math.max(MARGIN, Math.min(preferred, window.innerWidth - width - MARGIN));
    let top = r.bottom + GAP;
    if (top + height > window.innerHeight - MARGIN) {
      const above = r.top - GAP - height;
      top = above >= MARGIN ? above : Math.max(MARGIN, window.innerHeight - MARGIN - height);
    }
    if (!pos || pos.top !== top || pos.left !== left) setPos({ top, left });
  });

  return pos;
}
