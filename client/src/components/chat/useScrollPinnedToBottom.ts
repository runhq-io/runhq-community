import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

/**
 * Keeps a scrollable conversation glued to the bottom (newest message) and
 * keeps it there as content grows — unless the user deliberately scrolls up.
 *
 * Why this exists
 * ---------------
 * The naive approach ("on load, requestAnimationFrame twice, then set
 * scrollTop = scrollHeight") scrolls exactly once, at a moment the content
 * height is not yet final. A conversation's height keeps growing *after* that
 * scroll as markdown, syntax-highlighted code blocks, workflow event lines and
 * (especially) lazily-decoded images finish laying out, and as the panel swaps
 * from its loading spinner to the message list. The browser anchors scrollTop
 * to the top while content grows below the viewport, so the user lands at the
 * very top of a tall conversation instead of the bottom.
 *
 * The deterministic fix is to observe the content wrapper with a
 * `ResizeObserver` and, while "pinned", re-assert the bottom on every size
 * change. No arbitrary timeouts, no guessing when layout has settled.
 *
 * Usage:
 *   const { scrollRef, contentRef, showScrollToBottom, scrollToBottom } =
 *     useScrollPinnedToBottom(agentId);
 *
 *   <div ref={scrollRef} className="overflow-y-auto …">
 *     <div ref={contentRef}> … messages … </div>
 *   </div>
 *
 * `resetKey` re-pins to the bottom whenever it changes (e.g. switching agents
 * without remounting the component).
 */
export function useScrollPinnedToBottom(resetKey: unknown) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);

  // Whether the view should stay glued to the bottom.
  const isPinnedRef = useRef(true);

  const scrollToBottomNow = useCallback(() => {
    const container = scrollRef.current;
    if (!container) return;
    container.scrollTop = container.scrollHeight;
  }, []);

  // Pinned state is derived purely from scroll position. This is
  // self-correcting: our own programmatic scroll-to-bottom lands *at* the
  // bottom, so the scroll event it triggers simply re-affirms "pinned" — no
  // fragile "ignore the next event" flag to leak (a programmatic scroll that
  // doesn't move the position emits no event, which would strand such a flag).
  useEffect(() => {
    const container = scrollRef.current;
    if (!container) return;

    const handleScroll = () => {
      const threshold = 100;
      const isAtBottom =
        container.scrollHeight - container.scrollTop - container.clientHeight < threshold;
      isPinnedRef.current = isAtBottom;
      setShowScrollToBottom(!isAtBottom);
    };

    container.addEventListener('scroll', handleScroll);
    return () => container.removeEventListener('scroll', handleScroll);
  }, []);

  // While pinned, keep the view glued to the bottom across every content size
  // change — initial load, the loading→messages swap, late image/markdown
  // reflow, and each newly streamed message.
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver(() => {
      if (isPinnedRef.current) scrollToBottomNow();
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [scrollToBottomNow]);

  // Re-pin to the bottom whenever the keyed conversation changes.
  useEffect(() => {
    isPinnedRef.current = true;
    setShowScrollToBottom(false);
  }, [resetKey]);

  // Floating "scroll to bottom" button: re-pin and jump to the latest message.
  const scrollToBottom = useCallback(() => {
    isPinnedRef.current = true;
    scrollToBottomNow();
    setShowScrollToBottom(false);
  }, [scrollToBottomNow]);

  return { scrollRef, contentRef, showScrollToBottom, scrollToBottom };
}
