// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React, { useRef } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { useAutoGrowTextarea } from './useAutoGrowTextarea';

/**
 * jsdom lays nothing out, so a textarea's `scrollHeight` is always 0 there.
 * This stands in for the browser: the content needs one line per newline, plus
 * one per `wrapAt` characters — and, like a real textarea, a locked height
 * that is TALLER than the content is what `scrollHeight` reports, so a hook
 * that forgets to reset to `auto` before measuring can never shrink.
 */
const LINE = 20;
function fakeLayout(el: HTMLTextAreaElement, layout: { wrapAt: number }) {
  Object.defineProperty(el, 'scrollHeight', {
    configurable: true,
    get() {
      if (layout.wrapAt === 0) return 0; // not laid out (display:none)
      const lines = el.value.split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(line.length / layout.wrapAt)), 0);
      const content = lines * LINE;
      const locked = el.style.height === 'auto' || el.style.height === '' ? 0 : parseInt(el.style.height, 10);
      return Math.max(content, locked);
    },
  });
}

const Harness: React.FC<{ value: string; layout: { wrapAt: number } }> = ({ value, layout }) => {
  const ref = useRef<HTMLTextAreaElement>(null);
  useAutoGrowTextarea(ref, value);
  return <textarea ref={(el) => { if (el && !Object.getOwnPropertyDescriptor(el, 'scrollHeight')) fakeLayout(el, layout); (ref as React.MutableRefObject<HTMLTextAreaElement | null>).current = el; }} value={value} readOnly />;
};

describe('useAutoGrowTextarea', () => {
  let container: HTMLDivElement; let root: Root;
  beforeEach(() => { container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container); });
  afterEach(() => { act(() => root.unmount()); container.remove(); });

  const textarea = () => container.querySelector('textarea') as HTMLTextAreaElement;
  const show = (value: string, layout: { wrapAt: number }) => act(() => { root.render(<Harness value={value} layout={layout} />); });

  it('locks the height to the content on mount and grows with each added line', async () => {
    const layout = { wrapAt: 100 };
    await show('one', layout);
    expect(textarea().style.height).toBe(`${LINE}px`);

    await show('one\ntwo\nthree', layout);
    expect(textarea().style.height).toBe(`${3 * LINE}px`);
  });

  it('shrinks back when lines are removed', async () => {
    const layout = { wrapAt: 100 };
    await show('one\ntwo\nthree', layout);
    expect(textarea().style.height).toBe(`${3 * LINE}px`);

    await show('', layout);
    expect(textarea().style.height).toBe(`${LINE}px`);
  });

  it('counts a border-box textarea’s borders into its height', async () => {
    // scrollHeight is the padding box; a 1px border top and bottom would
    // otherwise cut the last line short by 2px.
    const BORDERS = 2;
    const Bordered: React.FC<{ value: string }> = ({ value }) => {
      const ref = useRef<HTMLTextAreaElement>(null);
      useAutoGrowTextarea(ref, value);
      return (
        <textarea
          ref={(el) => {
            if (el && !Object.getOwnPropertyDescriptor(el, 'offsetHeight')) {
              const content = () => el.value.split('\n').length * LINE;
              const box = () => (el.style.height === 'auto' || el.style.height === '' ? LINE + BORDERS : parseInt(el.style.height, 10));
              Object.defineProperty(el, 'offsetHeight', { configurable: true, get: box });
              Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => box() - BORDERS });
              Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => Math.max(content(), box() - BORDERS) });
            }
            (ref as React.MutableRefObject<HTMLTextAreaElement | null>).current = el;
          }}
          value={value}
          readOnly
        />
      );
    };
    await act(() => { root.render(<Bordered value={'one\ntwo'} />); });
    expect(textarea().style.height).toBe(`${2 * LINE + BORDERS}px`);
    expect(textarea().style.overflowY).toBe('hidden');
  });

  it('leaves the height alone while the textarea has no layout', async () => {
    // A hidden textarea reports scrollHeight 0; locking it to 0px would keep
    // it invisible once shown.
    await show('one\ntwo', { wrapAt: 0 });
    expect(textarea().style.height).toBe('');
  });

  describe('with a scrollbar that takes width (a classic, always-shown scrollbar)', () => {
    /**
     * A textarea scrolls (overflow: auto) whenever its content is taller than
     * its box, and a classic scrollbar takes `steal` characters of width from
     * the text, which re-wraps. Collapsing the box to `auto` to measure makes
     * every multi-line text overflow, so a measure that leaves the scrollbar
     * free to appear wraps the text narrower than it is shown.
     */
    function scrollbarLayout(el: HTMLTextAreaElement, layout: { wrapAt: number; steal: number; max: number }) {
      const lines = (wrap: number) => el.value.split('\n').reduce((n, line) => n + Math.max(1, Math.ceil(line.length / wrap)), 0);
      const box = () => (el.style.height === 'auto' || el.style.height === '' ? LINE : Math.min(parseInt(el.style.height, 10), layout.max));
      const scrolls = () => el.style.overflowY !== 'hidden' && lines(layout.wrapAt) * LINE > box();
      const content = () => lines(scrolls() ? layout.wrapAt - layout.steal : layout.wrapAt) * LINE;
      Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => Math.max(content(), box()) });
      Object.defineProperty(el, 'clientHeight', { configurable: true, get: box });
      Object.defineProperty(el, 'offsetHeight', { configurable: true, get: box }); // no borders
    }
    const ScrollbarHarness: React.FC<{ value: string; layout: { wrapAt: number; steal: number; max: number } }> = ({ value, layout }) => {
      const ref = useRef<HTMLTextAreaElement>(null);
      useAutoGrowTextarea(ref, value);
      return <textarea ref={(el) => { if (el && !Object.getOwnPropertyDescriptor(el, 'scrollHeight')) scrollbarLayout(el, layout); (ref as React.MutableRefObject<HTMLTextAreaElement | null>).current = el; }} value={value} readOnly />;
    };
    const showWithScrollbar = (value: string, layout: { wrapAt: number; steal: number; max: number }) =>
      act(() => { root.render(<ScrollbarHarness value={value} layout={layout} />); });

    it('does not grow a line early as the text nears the end of a line', async () => {
      // 18 characters: one full line and most of a second at the shown width
      // (10). With a scrollbar the measure would see a width of 8 — 3 lines —
      // and leave an empty line under the text until the next word wraps into it.
      const layout = { wrapAt: 10, steal: 2, max: 10 * LINE };
      await showWithScrollbar('abcdefghijklmnopqr', layout);
      expect(textarea().style.height).toBe(`${2 * LINE}px`);
      expect(textarea().style.overflowY).toBe('hidden');
    });

    it('scrolls inside once the content passes its max-height', async () => {
      const layout = { wrapAt: 10, steal: 2, max: 3 * LINE };
      await showWithScrollbar('a'.repeat(50), layout);
      expect(textarea().style.overflowY).toBe('');

      await showWithScrollbar('abc', layout); // back under the ceiling: no scrollbar
      expect(textarea().style.height).toBe(`${LINE}px`);
      expect(textarea().style.overflowY).toBe('hidden');
    });
  });

  describe('when the textarea gets narrower or wider', () => {
    type Callback = (entries: { contentRect: { width: number } }[]) => void;
    let observers: { callback: Callback; observed: Element[] }[];
    // Animation frames run only when a test says the browser has reached the
    // next frame, so "during the observer callback" and "after it" are distinct.
    let frames: Map<number, FrameRequestCallback>;
    let nextFrame: number;
    const runFrame = () => act(() => {
      const due = [...frames.values()];
      frames.clear();
      for (const cb of due) cb(0);
    });
    beforeEach(() => {
      observers = [];
      frames = new Map();
      nextFrame = 1;
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frames.set(nextFrame, cb); return nextFrame++; });
      vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
      vi.stubGlobal('ResizeObserver', class {
        observed: Element[] = [];
        constructor(public callback: Callback) { observers.push(this); }
        observe(el: Element) { this.observed.push(el); }
        disconnect() { this.observed = []; }
      });
    });
    afterEach(() => { vi.unstubAllGlobals(); });

    const resize = (width: number) => act(() => { for (const o of observers) o.callback([{ contentRect: { width } }]); });

    it('re-measures, because the same text wraps to a different number of lines', async () => {
      const layout = { wrapAt: 10 };
      await show('abcdefghij', layout);
      expect(textarea().style.height).toBe(`${LINE}px`);
      expect(observers[0].observed).toEqual([textarea()]);

      layout.wrapAt = 5; // the pane got narrower: 10 chars now need 2 lines
      await resize(50);
      await runFrame();
      expect(textarea().style.height).toBe(`${2 * LINE}px`);
    });

    it('never resizes the textarea from inside its own observer callback', async () => {
      // A size change to the observed element made while its notification is
      // being delivered cannot be delivered in the same frame: the browser
      // reports "ResizeObserver loop completed with undelivered notifications".
      const layout = { wrapAt: 10 };
      await show('abcdefghij', layout);
      await resize(100);
      await runFrame();
      expect(textarea().style.height).toBe(`${LINE}px`);

      layout.wrapAt = 5;
      const heightsSeenDuringDelivery: string[] = [];
      await act(() => {
        for (const o of observers) {
          const before = textarea().style.height;
          o.callback([{ contentRect: { width: 50 } }]);
          heightsSeenDuringDelivery.push(before, textarea().style.height);
        }
      });
      expect(heightsSeenDuringDelivery).toEqual([`${LINE}px`, `${LINE}px`]);

      await runFrame(); // the next frame, before its layout: now it re-wraps
      expect(textarea().style.height).toBe(`${2 * LINE}px`);
    });

    it('measures once per frame however many width changes arrive', async () => {
      const layout = { wrapAt: 10 };
      await show('abcdefghij', layout);
      await resize(100);
      await resize(90);
      await resize(80);
      expect(frames.size).toBe(1);
    });

    it('ignores its own height changes', async () => {
      // Every measure changes the height, and every height change is a resize
      // event; only a WIDTH change re-wraps text, so only that re-measures.
      const layout = { wrapAt: 10 };
      await show('abcdefghij', layout);
      const heightReads = vi.fn();
      const desc = Object.getOwnPropertyDescriptor(textarea(), 'scrollHeight')!;
      Object.defineProperty(textarea(), 'scrollHeight', { configurable: true, get() { heightReads(); return desc.get!.call(textarea()); } });

      await resize(100); // the width the observer first saw is unknown → measured once
      await runFrame();
      const oneMeasure = heightReads.mock.calls.length;
      expect(oneMeasure).toBeGreaterThan(0);
      await resize(100); // same width again (a height-only resize): nothing to do
      await runFrame();
      expect(heightReads).toHaveBeenCalledTimes(oneMeasure);
    });

    it('stops observing on unmount', async () => {
      await show('one', { wrapAt: 10 });
      expect(observers[0].observed).toHaveLength(1);
      act(() => root.unmount());
      expect(observers[0].observed).toHaveLength(0);
      root = createRoot(container); // afterEach unmounts a root
    });

    it('drops a pending measure on unmount', async () => {
      await show('one', { wrapAt: 10 });
      await resize(100);
      expect(frames.size).toBe(1);
      act(() => root.unmount());
      expect(frames.size).toBe(0);
      root = createRoot(container); // afterEach unmounts a root
    });
  });
});
