// @vitest-environment jsdom
/**
 * Real-path tests for the chat bottom-pinning hook.
 *
 * Bug being guarded against
 * -------------------------
 * Opening a Job UI showed the agent chat scrolled to the very TOP instead of
 * the bottom. Root cause: the conversation's content height keeps growing
 * *after* the initial scroll (loading-spinner → message list swap, then
 * markdown / code blocks / images finishing layout). A one-shot scroll set
 * scrollTop once against a too-short height; the browser then anchored
 * scrollTop near the top while content grew below.
 *
 * These tests drive the REAL hook with the REAL mechanisms it depends on:
 *   - the hook's own refs attached to real DOM nodes,
 *   - real 'scroll' events dispatched on the real scroll element,
 *   - the ResizeObserver callback invoked the way a browser invokes it when
 *     observed content changes size (jsdom performs no layout, so the test
 *     plays the browser's role of firing the resize — the hook logic under
 *     test still runs for real).
 *
 * jsdom does not compute layout, so scrollHeight/clientHeight are stubbed on
 * the real elements. scrollTop is a real, writable property in jsdom.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, cleanup, act, fireEvent } from '@testing-library/react';
import { useScrollPinnedToBottom } from './useScrollPinnedToBottom';

// --- Controllable ResizeObserver standing in for the browser's ----------------
let resizeCallbacks: ResizeObserverCallback[] = [];
class MockResizeObserver {
  cb: ResizeObserverCallback;
  constructor(cb: ResizeObserverCallback) {
    this.cb = cb;
    resizeCallbacks.push(cb);
  }
  observe() {}
  unobserve() {}
  disconnect() {
    resizeCallbacks = resizeCallbacks.filter((c) => c !== this.cb);
  }
}
/**
 * Simulate the browser noticing the observed content changed size. A real
 * browser, after a programmatic scrollTop change, also emits a 'scroll' event;
 * jsdom does not, so we replay that here to keep the path faithful.
 */
function fireResize(scrollEl?: HTMLElement) {
  act(() => {
    resizeCallbacks.forEach((cb) => cb([], {} as ResizeObserver));
  });
  if (scrollEl) fireEvent.scroll(scrollEl);
}

function Harness({ resetKey }: { resetKey: unknown }) {
  const { scrollRef, contentRef, showScrollToBottom, scrollToBottom } =
    useScrollPinnedToBottom(resetKey);
  return (
    <div>
      <div data-testid="scroll" ref={scrollRef}>
        <div data-testid="content" ref={contentRef}>
          conversation
        </div>
      </div>
      <span data-testid="show">{String(showScrollToBottom)}</span>
      <button data-testid="btn" type="button" onClick={scrollToBottom}>
        to bottom
      </button>
    </div>
  );
}

// jsdom performs no layout: scrollHeight/clientHeight read 0 and scrollTop is
// not persisted. Back them with real fields on the element so the hook's real
// arithmetic runs against meaningful geometry.
function prepareEl(el: HTMLElement) {
  let top = 0;
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => top,
    set: (v: number) => {
      top = v;
    },
  });
}

function setLayout(
  el: HTMLElement,
  { scrollHeight, clientHeight }: { scrollHeight: number; clientHeight: number },
) {
  Object.defineProperty(el, 'scrollHeight', { configurable: true, value: scrollHeight });
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: clientHeight });
}

describe('useScrollPinnedToBottom', () => {
  beforeEach(() => {
    resizeCallbacks = [];
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver =
      MockResizeObserver;
  });
  afterEach(() => cleanup());

  it('pins to the bottom when content grows AFTER mount (the reported bug)', () => {
    const { getByTestId } = render(<Harness resetKey="agent-1" />);
    const scroll = getByTestId('scroll');
    prepareEl(scroll);

    // T0: panel mounted showing a short loading spinner. Pinned by default.
    setLayout(scroll, { scrollHeight: 120, clientHeight: 400 });
    fireResize(scroll);
    expect(scroll.scrollTop).toBe(120);

    // T1: loading -> message list swap; conversation is now tall. A one-shot
    // scroll would leave scrollTop near the top of this tall content.
    setLayout(scroll, { scrollHeight: 4000, clientHeight: 400 });
    fireResize(scroll);
    // FIXED: glued to the bottom, not stranded at the top.
    expect(scroll.scrollTop).toBe(4000);

    // T2: a late image finishes decoding, growing content further.
    setLayout(scroll, { scrollHeight: 5200, clientHeight: 400 });
    fireResize(scroll);
    expect(scroll.scrollTop).toBe(5200);
    expect(getByTestId('show').textContent).toBe('false');
  });

  it('stops pinning once the user scrolls up, and shows the jump button', () => {
    const { getByTestId } = render(<Harness resetKey="agent-1" />);
    const scroll = getByTestId('scroll');
    prepareEl(scroll);
    setLayout(scroll, { scrollHeight: 4000, clientHeight: 400 });
    fireResize(scroll);
    expect(scroll.scrollTop).toBe(4000);

    // User drags up to read history.
    scroll.scrollTop = 500;
    fireEvent.scroll(scroll);
    expect(getByTestId('show').textContent).toBe('true');

    // New content arrives (no scrollTop change -> no browser scroll event):
    // must NOT yank the user back down.
    setLayout(scroll, { scrollHeight: 6000, clientHeight: 400 });
    fireResize();
    expect(scroll.scrollTop).toBe(500);
  });

  it('re-pins when the user clicks the scroll-to-bottom button', () => {
    const { getByTestId } = render(<Harness resetKey="agent-1" />);
    const scroll = getByTestId('scroll');
    prepareEl(scroll);
    setLayout(scroll, { scrollHeight: 4000, clientHeight: 400 });
    fireResize(scroll);

    scroll.scrollTop = 200;
    fireEvent.scroll(scroll);
    expect(getByTestId('show').textContent).toBe('true');

    fireEvent.click(getByTestId('btn'));
    // The programmatic jump lands at the bottom; the scroll event it triggers
    // must re-affirm pinned, not re-unpin.
    fireEvent.scroll(scroll);
    expect(scroll.scrollTop).toBe(4000);
    expect(getByTestId('show').textContent).toBe('false');

    // Still pinned: later growth keeps following the bottom.
    setLayout(scroll, { scrollHeight: 7000, clientHeight: 400 });
    fireResize(scroll);
    expect(scroll.scrollTop).toBe(7000);
  });

  it('re-pins to the bottom when the conversation key changes (agent switch)', () => {
    const { getByTestId, rerender } = render(<Harness resetKey="agent-1" />);
    const scroll = getByTestId('scroll');
    prepareEl(scroll);
    setLayout(scroll, { scrollHeight: 4000, clientHeight: 400 });
    fireResize(scroll);

    // User scrolled up in agent-1.
    scroll.scrollTop = 100;
    fireEvent.scroll(scroll);
    expect(getByTestId('show').textContent).toBe('true');

    // Switch to a different agent (component is reused, not remounted).
    rerender(<Harness resetKey="agent-2" />);
    expect(getByTestId('show').textContent).toBe('false');

    setLayout(scroll, { scrollHeight: 3000, clientHeight: 400 });
    fireResize(scroll);
    expect(scroll.scrollTop).toBe(3000);
  });
});
