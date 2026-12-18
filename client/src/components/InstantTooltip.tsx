import React, { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

/** Breathing room between the trigger and the bubble. */
const GAP = 4;
/** How close to a viewport edge the bubble may come. */
const EDGE = 8;
/** Matches the bubble's `max-w-[20rem]`; the width assumed before it is measured. */
const TOOLTIP_MAX_W = 320;

/**
 * Where the bubble goes: under the trigger, flipped over it when there is no
 * room, and never off an edge.
 *
 * Pure, and takes the bubble's MEASURED size rather than assuming one, because
 * the thing that makes vertical placement matter is exactly the thing that
 * cannot be assumed: a tooltip's height is its content's. A job row's status
 * tooltip is one line for "Running", and ten for a deployed ticket whose PR
 * merged and whose audit errored with a raw error in it — hovering that row
 * near the bottom of the jobs list put half the bubble under the window.
 *
 * Fits neither way (the content is taller than the viewport): sit as low as the
 * top edge allows. Nothing a placement can do makes it fit, and this at least
 * keeps the bubble's first line — the badge saying what it is about — on screen.
 */
export function placeTooltip(
  trigger: { top: number; bottom: number; left: number },
  bubble: { width: number; height: number },
  viewport: { width: number; height: number },
): { top: number; left: number } {
  const left = Math.max(EDGE, Math.min(trigger.left, viewport.width - bubble.width - EDGE));
  const below = trigger.bottom + GAP;
  const above = trigger.top - GAP - bubble.height;
  if (below + bubble.height + EDGE <= viewport.height) return { top: below, left };
  if (above >= EDGE) return { top: above, left };
  return { top: Math.max(EDGE, viewport.height - EDGE - bubble.height), left };
}

/**
 * A zero-delay tooltip, shown on hover and while a focusable trigger has focus. Portaled to <body> with fixed
 * positioning so it escapes any ancestor's `overflow` clipping (sidebars,
 * cramped toolbars), and clamped to the viewport so long copy can't run
 * off-screen. `label` is a ReactNode, so callers can pass rich content
 * (emphasis, multiple lines). The bubble is `pointer-events-none` — it's a true
 * tooltip, never interactive — which also lets it sit over a disabled control
 * whose own pointer events are suppressed.
 *
 * Placement is two passes, and both happen before the browser paints: the
 * bubble is first put under the trigger at an assumed size, then
 * {@link placeTooltip} is re-run in a layout effect against what it actually
 * measured. That is the only way to know whether it fits below, and a layout
 * effect is why the correction costs no visible jump.
 */
export const InstantTooltip: React.FC<{
  label: React.ReactNode;
  children: React.ReactNode;
  /** Held open by the caller (a toggletip pinned by a tap), whatever the pointer and focus do. */
  open?: boolean;
}> = ({ label, children, open = false }) => {
  const triggerRef = useRef<HTMLSpanElement>(null);
  const bubbleRef = useRef<HTMLSpanElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const visible = hovered || focused || open;
  // The trigger's rect, captured as the bubble opens: the bubble is measured later, and
  // re-reading the trigger then would re-measure a row that may have scrolled.
  const [anchor, setAnchor] = useState<{ top: number; bottom: number; left: number } | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const viewport = () => ({ width: window.innerWidth, height: window.innerHeight });

  // Pass one, as it opens: the bubble does not exist yet, so assume the widest it may be
  // and no height — i.e. exactly where it has always gone, under the trigger.
  useLayoutEffect(() => {
    if (!visible) { setAnchor(null); setPos(null); return; }
    const r = triggerRef.current?.getBoundingClientRect();
    if (!r) return;
    const rect = { top: r.top, bottom: r.bottom, left: r.left };
    setAnchor(rect);
    setPos(placeTooltip(rect, { width: TOOLTIP_MAX_W, height: 0 }, viewport()));
  }, [visible]);

  // Pass two: place it against its real size. Depends on `anchor` alone, so the
  // `setPos` it performs cannot re-trigger it.
  useLayoutEffect(() => {
    const bubble = bubbleRef.current;
    if (!anchor || !bubble) return;
    const r = bubble.getBoundingClientRect();
    const next = placeTooltip(anchor, { width: r.width, height: r.height }, viewport());
    setPos((p) => (p && p.top === next.top && p.left === next.left ? p : next));
  }, [anchor]);

  return (
    <span
      ref={triggerRef}
      className="relative inline-flex"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      // A focusable trigger shows it too: the keyboard. A tap on a phone is not
      // a reliable focus (iOS Safari never focuses a tapped button) — a caller
      // that must work on touch pins it with `open` (HelpTip does).
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
    >
      {children}
      {pos && createPortal(
        <span
          ref={bubbleRef}
          role="tooltip"
          className="pointer-events-none fixed z-[100] max-w-[20rem] px-2 py-1 rounded bg-slate-900 border border-slate-700 text-[11px] leading-snug text-slate-200 whitespace-normal break-words shadow-lg"
          style={{ top: pos.top, left: pos.left }}
        >
          {label}
        </span>,
        document.body,
      )}
    </span>
  );
};
