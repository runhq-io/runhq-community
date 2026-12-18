import { useEffect, useRef, type RefObject } from 'react';
import { LONG_PRESS_DURATION, MOVE_THRESHOLD } from './useLongPressContextMenu';

/**
 * Drag with a finger: press and hold to lift an item, then move to drag it.
 *
 * On a touch screen a hold already means something — `useLongPressContextMenu`
 * turns it into the item's context menu — and HTML5 drag-and-drop, which a
 * mouse drives, is not started by a finger the same way in mobile browsers. So
 * a list that reorders by `draggable` alone cannot be reordered on a phone: the
 * hold opens the menu, and that is all it can do.
 *
 * This is the platform's own answer (iOS and Android home screens; SortableJS
 * and dnd-kit's TouchSensor work the same way): the hold LIFTS the item — and
 * its menu shows, as before — then
 *   - moving the finger past the slop starts the drag (the caller puts the
 *     menu away in `onStart`), and the page no longer scrolls under it;
 *   - letting go without moving leaves the menu up — a plain long press.
 * A finger that moves BEFORE the hold elapses is a scroll and is left alone.
 *
 * The hold and the slop are the long-press hook's own, so the item lifts at
 * the instant its menu opens and the two gestures cannot disagree about what a
 * hold is.
 *
 * `touchmove` is listened to on `window`, non-passive, from mount: whether the
 * page may scroll is decided by the first cancelable `touchmove`, and iOS only
 * honours `preventDefault` from a listener that was registered non-passive
 * before the gesture began. It returns at once unless an item is lifted.
 *
 * While a drag is near the top or bottom edge of `scrollRef`, the list scrolls
 * itself, so an item can travel further than one screen.
 */
export interface TouchHoldDragOptions<T> {
  /** The list the drag happens in; it auto-scrolls at its edges. */
  scrollRef: RefObject<HTMLElement | null>;
  /** What a touch on `target` would pick up — null where nothing is draggable. */
  pick: (target: Element) => T | null;
  /** The hold elapsed: `item` is lifted and follows the finger once it moves. */
  onLift?: (item: T) => void;
  /** The finger moved with `item` lifted: the drag begins. */
  onStart: (item: T, x: number, y: number) => void;
  /** The dragging finger is at (x, y), viewport coordinates — also after an auto-scroll. */
  onMove: (x: number, y: number) => void;
  /** The drag is over: dropped where the finger came up, or taken away (`dropped` false). */
  onEnd: (dropped: boolean) => void;
  /** A lifted item was let go without being dragged. */
  onRelease?: () => void;
}

/** How close to the list's edge (px) the finger must be for it to scroll. */
const EDGE = 48;
/** The fastest it scrolls (px per frame), with the finger at the very edge. */
const MAX_SCROLL_STEP = 14;

type Gesture<T> =
  | { phase: 'idle' }
  | { phase: 'pressing' | 'lifted' | 'dragging'; item: T; startX: number; startY: number; x: number; y: number };

export function useTouchHoldDrag<T>(options: TouchHoldDragOptions<T>): void {
  // The latest callbacks, read at event time: the listeners are installed once.
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    if (!('ontouchstart' in window)) return;

    let gesture: Gesture<T> = { phase: 'idle' };
    let timer: ReturnType<typeof setTimeout> | null = null;
    let frame = 0;

    function reset() {
      if (timer) clearTimeout(timer);
      timer = null;
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      gesture = { phase: 'idle' };
    }

    function autoScroll() {
      frame = 0;
      if (gesture.phase !== 'dragging') return;
      const el = optionsRef.current.scrollRef.current;
      if (el) {
        const box = el.getBoundingClientRect();
        const edge = Math.min(EDGE, box.height / 4);
        let step = 0;
        if (gesture.y < box.top + edge) step = -MAX_SCROLL_STEP * (1 - (gesture.y - box.top) / edge);
        else if (gesture.y > box.bottom - edge) step = MAX_SCROLL_STEP * (1 - (box.bottom - gesture.y) / edge);
        if (step !== 0) {
          const before = el.scrollTop;
          el.scrollTop = before + Math.round(step);
          // The rows moved under a finger that did not: what it is over changed.
          if (el.scrollTop !== before) optionsRef.current.onMove(gesture.x, gesture.y);
        }
      }
      frame = requestAnimationFrame(autoScroll);
    }

    function onTouchStart(e: TouchEvent) {
      if (e.touches.length !== 1) {
        // A second finger: a pinch or a two-finger scroll, never a drag.
        if (gesture.phase === 'dragging') optionsRef.current.onEnd(false);
        else if (gesture.phase === 'lifted') optionsRef.current.onRelease?.();
        reset();
        return;
      }
      reset();
      const target = e.target instanceof Element ? e.target : null;
      const list = optionsRef.current.scrollRef.current;
      if (!target || !list || !list.contains(target)) return;
      const item = optionsRef.current.pick(target);
      if (item == null) return;
      const touch = e.touches[0];
      gesture = { phase: 'pressing', item, startX: touch.clientX, startY: touch.clientY, x: touch.clientX, y: touch.clientY };
      timer = setTimeout(() => {
        timer = null;
        if (gesture.phase !== 'pressing') return;
        gesture = { ...gesture, phase: 'lifted' };
        optionsRef.current.onLift?.(gesture.item);
      }, LONG_PRESS_DURATION);
    }

    function onTouchMove(e: TouchEvent) {
      if (gesture.phase === 'idle') return;
      const touch = e.touches[0];
      if (!touch) return;
      const dx = touch.clientX - gesture.startX;
      const dy = touch.clientY - gesture.startY;
      const pastSlop = dx * dx + dy * dy > MOVE_THRESHOLD * MOVE_THRESHOLD;
      if (gesture.phase === 'pressing') {
        // Moved before the hold: the finger is scrolling the list.
        if (pastSlop) reset();
        return;
      }
      // Lifted: the page stays put under the item, even for the jitter of a
      // finger that is about to let go.
      if (e.cancelable) e.preventDefault();
      gesture = { ...gesture, x: touch.clientX, y: touch.clientY };
      if (gesture.phase === 'lifted') {
        if (!pastSlop) return;
        gesture = { ...gesture, phase: 'dragging' };
        optionsRef.current.onStart(gesture.item, gesture.x, gesture.y);
        frame = requestAnimationFrame(autoScroll);
      }
      optionsRef.current.onMove(gesture.x, gesture.y);
    }

    function onTouchEnd() {
      if (gesture.phase === 'dragging') optionsRef.current.onEnd(true);
      else if (gesture.phase === 'lifted') optionsRef.current.onRelease?.();
      reset();
    }

    function onTouchCancel() {
      if (gesture.phase === 'dragging') optionsRef.current.onEnd(false);
      else if (gesture.phase === 'lifted') optionsRef.current.onRelease?.();
      reset();
    }

    // A browser that does start its own drag from a held finger would take the
    // gesture away (and `touchcancel` it) mid-hold; this one is ours.
    function onDragStart(e: DragEvent) {
      if (gesture.phase !== 'idle') e.preventDefault();
    }

    window.addEventListener('touchstart', onTouchStart, { passive: true });
    window.addEventListener('touchmove', onTouchMove, { passive: false });
    window.addEventListener('touchend', onTouchEnd, { passive: true });
    window.addEventListener('touchcancel', onTouchCancel, { passive: true });
    window.addEventListener('dragstart', onDragStart, true);
    return () => {
      reset();
      window.removeEventListener('touchstart', onTouchStart);
      window.removeEventListener('touchmove', onTouchMove);
      window.removeEventListener('touchend', onTouchEnd);
      window.removeEventListener('touchcancel', onTouchCancel);
      window.removeEventListener('dragstart', onDragStart, true);
    };
  }, []);
}
