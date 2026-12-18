import { useEffect } from 'react';
import { isSelectableText } from '../lib/selectableText';

export const LONG_PRESS_DURATION = 500; // ms
export const MOVE_THRESHOLD = 10; // px — cancel if finger moves more than this

/**
 * Global hook that synthesizes `contextmenu` events from long-press (tap-and-hold)
 * touches on mobile. Install once at the App level — all existing onContextMenu
 * handlers automatically work on mobile with no per-component changes.
 *
 * - Fires a native `contextmenu` MouseEvent after 500ms hold
 * - Cancels on finger move (>10px) or touch end
 * - Vibrates on trigger (if supported)
 * - Prevents the ghost click that follows touchend
 * - Only active on touch devices (coarse pointer)
 * - Stays out of selectable text: there a long press is the ONLY way to select
 *   on a phone, so it belongs to the browser (see `isSelectableText`)
 */
export function useLongPressContextMenu() {
  useEffect(() => {
    // Skip on non-touch devices
    if (!('ontouchstart' in window)) return;

    let timer: ReturnType<typeof setTimeout> | null = null;
    let startX = 0;
    let startY = 0;
    let fired = false;
    let preventNextClick = false;

    function clear() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    }

    // Prevent text selection from starting during a long press hold
    function onSelectStart(e: Event) {
      if (timer || fired) {
        e.preventDefault();
      }
    }

    function onTouchStart(e: TouchEvent) {
      // A new gesture: the ghost click of the last long press, if the browser
      // was going to send one, came before this touch. Browsers often send
      // none (and a hold that turned into a drag never does), so a flag left
      // standing would eat this gesture's own tap.
      preventNextClick = false;

      // Only handle single-finger touches
      if (e.touches.length !== 1) {
        clear();
        return;
      }

      fired = false;
      clear();

      const target = e.target as Element;
      if (isSelectableText(target)) return;

      const touch = e.touches[0];
      startX = touch.clientX;
      startY = touch.clientY;
      timer = setTimeout(() => {
        timer = null;
        fired = true;
        preventNextClick = true;

        // Haptic feedback
        if (navigator.vibrate) {
          navigator.vibrate(50);
        }

        // Dispatch a synthetic contextmenu event on the touched element.
        // React's event delegation will pick this up and route it to
        // the nearest onContextMenu handler.
        const contextEvent = new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: startX,
          clientY: startY,
          screenX: touch.screenX,
          screenY: touch.screenY,
          button: 2,
          buttons: 2,
        });
        target.dispatchEvent(contextEvent);
      }, LONG_PRESS_DURATION);
    }

    function onTouchMove(e: TouchEvent) {
      if (!timer) return;
      const touch = e.touches[0];
      const dx = touch.clientX - startX;
      const dy = touch.clientY - startY;
      if (dx * dx + dy * dy > MOVE_THRESHOLD * MOVE_THRESHOLD) {
        clear();
      }
    }

    function onTouchEnd(_e: TouchEvent) {
      clear();
      if (fired) {
        // Prevent the ghost click that follows a long press
        fired = false;
      }
    }

    function onTouchCancel() {
      clear();
      fired = false;
    }

    function onClick(e: MouseEvent) {
      if (preventNextClick) {
        preventNextClick = false;
        e.stopPropagation();
        e.preventDefault();
      }
    }

    // Use capture phase so we intercept before any component handlers
    document.addEventListener('touchstart', onTouchStart, { passive: true });
    document.addEventListener('touchmove', onTouchMove, { passive: true });
    document.addEventListener('touchend', onTouchEnd, { passive: true });
    document.addEventListener('touchcancel', onTouchCancel, { passive: true });
    // Capture phase for click suppression after long press
    document.addEventListener('click', onClick, true);
    // Suppress text selection during long press
    document.addEventListener('selectstart', onSelectStart);

    return () => {
      clear();
      document.removeEventListener('touchstart', onTouchStart);
      document.removeEventListener('touchmove', onTouchMove);
      document.removeEventListener('touchend', onTouchEnd);
      document.removeEventListener('touchcancel', onTouchCancel);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('selectstart', onSelectStart);
    };
  }, []);
}
