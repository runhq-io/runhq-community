import { useLayoutEffect, type RefObject } from 'react';

/**
 * Grow a textarea to fit what is typed in it, instead of scrolling one visible
 * line. The height is re-measured on every value change and whenever the
 * textarea's width changes (a split-pane drag re-wraps the same text), and is
 * left alone while the element has no layout (hidden — it would lock to 0px).
 *
 * The floor is the textarea's own `rows`; the ceiling is its CSS `max-height`,
 * past which it scrolls inside. Neither is decided here. Below the ceiling it
 * does not scroll at all (`overflow-y: hidden`), so a scrollbar never takes
 * width from the text it is sizing.
 */
export function useAutoGrowTextarea(ref: RefObject<HTMLTextAreaElement | null>, value: string): void {
  useLayoutEffect(() => {
    if (ref.current) fitToContent(ref.current);
  }, [ref, value]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    // Every measure changes the height, and every height change is a resize
    // event; only a width change re-wraps the text, so only that re-measures.
    let width: number | null = null;
    // The fit is NOT done inside the observer callback: it resizes the very
    // element being observed, and a size change at the depth just delivered
    // cannot be delivered again in the same frame — the browser reports it as
    // "ResizeObserver loop completed with undelivered notifications". Fitting
    // in the next frame, before its layout, lets the new height go through
    // ordinary layout; the observer then sees a height-only change and skips it.
    let frame: number | null = null;
    const ro = new ResizeObserver((entries) => {
      const next = entries[entries.length - 1]?.contentRect.width;
      if (next === undefined || next === width) return;
      width = next;
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        fitToContent(el);
      });
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [ref]);
}

function fitToContent(el: HTMLTextAreaElement): void {
  // Measure with scrolling off. Collapsing to `auto` makes any multi-line text
  // overflow, and while it overflows a classic (always-shown) scrollbar takes
  // its width from the text, which re-wraps narrower than it is shown: near
  // the end of a line the last word drops to a line of its own in the measure,
  // so the box grew a line before the text did — an empty line that the word
  // then jumped into a few keystrokes later.
  el.style.overflowY = 'hidden';
  // Reset first: a height locked taller than the content is what
  // `scrollHeight` would report, so without this it could never shrink.
  el.style.height = 'auto';
  const content = el.scrollHeight;
  if (content === 0) {
    el.style.height = '';
    el.style.overflowY = '';
    return;
  }
  // `scrollHeight` is the padding box; a border-box height also holds the
  // borders, without which a bordered field is cut short by their width.
  el.style.height = `${content + el.offsetHeight - el.clientHeight}px`;
  // Scrolling comes back only where the content is taller than the box — past
  // the CSS `max-height` — so a scrollbar is drawn only when there is
  // something to scroll to.
  el.style.overflowY = el.scrollHeight > el.clientHeight ? '' : 'hidden';
}
