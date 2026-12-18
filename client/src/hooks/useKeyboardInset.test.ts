// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { useKeyboardInset, measureKeyboardInset } from './useKeyboardInset';

/** A phone's two viewports, mutable without firing any event — the way iOS
 *  can change them while a tab is restored. */
class FakeVisualViewport extends EventTarget {
  height: number;
  constructor(height: number) { super(); this.height = height; }
}

let vv: FakeVisualViewport;
const setViewports = (layout: number, visual: number) => {
  Object.defineProperty(window, 'innerHeight', { configurable: true, value: layout });
  vv.height = visual;
};
const inset = () => document.documentElement.style.getPropertyValue('--keyboard-inset');
/** A text field with focus — the only state in which a soft keyboard is up. */
const focusField = () => {
  const field = document.createElement('textarea');
  document.body.appendChild(field);
  field.focus();
  return field;
};

beforeEach(() => {
  vv = new FakeVisualViewport(0);
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv });
});
afterEach(() => {
  vi.restoreAllMocks();
  document.documentElement.style.removeProperty('--keyboard-inset');
  (document.activeElement as HTMLElement | null)?.blur();
  document.body.replaceChildren();
});

describe('useKeyboardInset', () => {
  it('publishes no absolute height, so a transient small viewport at mount cannot stick', () => {
    // The tab is restored at half height, then grows back with no resize event.
    setViewports(422, 422);
    renderHook(() => useKeyboardInset());
    setViewports(844, 844);

    // Nothing but the keyboard inset is set: the shell is `100dvh`, which the
    // browser keeps at 844 itself.
    expect(inset()).toBe('0px');
    expect(document.documentElement.style.getPropertyValue('--vh')).toBe('');
  });

  it('is the height the keyboard covers while it is up (iOS: layout viewport unchanged)', () => {
    setViewports(844, 844);
    renderHook(() => useKeyboardInset());
    focusField();
    setViewports(844, 508);
    vv.dispatchEvent(new Event('resize'));
    expect(inset()).toBe('336px');

    setViewports(844, 844);
    vv.dispatchEvent(new Event('resize'));
    expect(inset()).toBe('0px');
  });

  it('stays 0 when the keyboard resizes the layout viewport (Android resizes-content)', () => {
    setViewports(800, 800);
    renderHook(() => useKeyboardInset());
    setViewports(480, 480);
    window.dispatchEvent(new Event('resize'));
    expect(inset()).toBe('0px');
  });

  it.each([
    ['pageshow (bfcache restore)', () => window.dispatchEvent(new Event('pageshow'))],
    ['visibilitychange (tab foregrounded)', () => document.dispatchEvent(new Event('visibilitychange'))],
    ['window resize', () => window.dispatchEvent(new Event('resize'))],
  ])('re-measures on %s when the keyboard went away without a visual-viewport resize', (_name, fire) => {
    setViewports(844, 508); // left with the keyboard up
    focusField();
    renderHook(() => useKeyboardInset());
    expect(inset()).toBe('336px');

    setViewports(844, 844);
    fire();
    expect(inset()).toBe('0px');
  });

  it('drops to 0 when the field loses focus, though iOS 26 leaves visualViewport.height stale', () => {
    // WebKit 297779 / FB19889436: after the keyboard is dismissed iOS 26 keeps
    // reporting the keyboard-up visual viewport until the next gesture. The
    // shell used to stay that short — the page cut off at the keyboard's top
    // edge until the person dragged.
    setViewports(844, 844);
    renderHook(() => useKeyboardInset());
    const field = focusField();
    setViewports(844, 508);
    vv.dispatchEvent(new Event('resize'));
    expect(inset()).toBe('336px');

    field.blur(); // keyboard dismissed — and the viewport is never corrected
    vv.dispatchEvent(new Event('resize'));
    expect(inset()).toBe('0px');
  });

  it('ignores a short visual viewport while nothing that takes typing has focus', () => {
    setViewports(844, 508); // a stale report on page load / tab restore
    renderHook(() => useKeyboardInset());
    expect(inset()).toBe('0px');
  });

  it('keeps the inset when focus moves straight to another field (the keyboard stays up)', () => {
    setViewports(844, 508);
    renderHook(() => useKeyboardInset());
    focusField();
    expect(inset()).toBe('336px');
    // Every value published across the hop: the focusout must already know
    // focus is landing on a field, or the shell jumps to full height for a
    // frame and back.
    const published: string[] = [];
    const style = document.documentElement.style;
    const setProperty = style.setProperty.bind(style);
    vi.spyOn(style, 'setProperty').mockImplementation((name, value, priority) => {
      if (name === '--keyboard-inset') published.push(String(value));
      setProperty(name, value, priority);
    });
    focusField();
    expect(published).not.toHaveLength(0);
    expect(published.every((v) => v === '336px')).toBe(true);
  });

  it('removes the inset on unmount', () => {
    setViewports(844, 508);
    focusField();
    const { unmount } = renderHook(() => useKeyboardInset());
    unmount();
    expect(inset()).toBe('');
  });
});

describe('measureKeyboardInset', () => {
  it('is 0 without a visual viewport and never negative', () => {
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: null });
    expect(measureKeyboardInset(window)).toBe(0);
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv });
    focusField();
    setViewports(800, 812);
    expect(measureKeyboardInset(window)).toBe(0);
  });

  it.each([
    ['a text input', () => Object.assign(document.createElement('input'), { type: 'text' }), 336],
    ['a search input', () => Object.assign(document.createElement('input'), { type: 'search' }), 336],
    ['a checkbox', () => Object.assign(document.createElement('input'), { type: 'checkbox' }), 0],
    ['a read-only textarea', () => Object.assign(document.createElement('textarea'), { readOnly: true }), 0],
    ['a button', () => document.createElement('button'), 0],
    ['a frame (its own focus is out of sight)', () => document.createElement('iframe'), 336],
  ])('with focus on %s', (_name, make, expected) => {
    setViewports(844, 508);
    const el = make();
    expect(measureKeyboardInset(window, el)).toBe(expected);
  });

  it('counts a contenteditable', () => {
    setViewports(844, 508);
    const el = document.createElement('div');
    el.contentEditable = 'true';
    // jsdom does not implement isContentEditable.
    Object.defineProperty(el, 'isContentEditable', { value: true });
    expect(measureKeyboardInset(window, el)).toBe(336);
  });
});

describe('shell height CSS', () => {
  const css = readFileSync(resolve(__dirname, '../index.css'), 'utf8');
  const rule = (selector: string) => {
    const m = css.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`));
    return m?.[1] ?? '';
  };

  // `.h-viewport` (the app shell) also sits below RunHQ desktop's own title
  // bar (--titlebar-height, 0 on the web) since 9b45e3b1d.
  it.each([
    ['html, body, #root', 'height: calc(100dvh - var(--keyboard-inset, 0px));'],
    ['.h-viewport', 'height: calc(100dvh - var(--keyboard-inset, 0px) - var(--titlebar-height));'],
  ])('%s is the live dynamic viewport less the keyboard', (sel, height) => {
    expect(rule(sel)).toContain(height);
    expect(rule(sel)).not.toContain('--vh');
  });
});
