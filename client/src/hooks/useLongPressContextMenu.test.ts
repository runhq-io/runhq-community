// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useLongPressContextMenu } from './useLongPressContextMenu';

// The real selection rules from index.css.
const CSS = `
  #root { user-select: none; -webkit-user-select: none; }
  .selectable-content, .selectable-content * { user-select: text; -webkit-user-select: text; }
`;

function touch(target: Element, type: 'touchstart' | 'touchend') {
  const event = new Event(type, { bubbles: true }) as Event & { touches: unknown[] };
  const point = { clientX: 10, clientY: 10, screenX: 10, screenY: 10 };
  Object.defineProperty(event, 'touches', { value: type === 'touchstart' ? [point] : [] });
  target.dispatchEvent(event);
}

/** Dispatches what the browser fires when its long-press starts a selection; true if the page cancelled it. */
function selectionCancelled(target: Element): boolean {
  return !target.dispatchEvent(new Event('selectstart', { bubbles: true, cancelable: true }));
}

describe('useLongPressContextMenu', () => {
  let menus: EventTarget[];
  const onMenu = (e: Event) => menus.push(e.target!);

  beforeEach(() => {
    vi.useFakeTimers();
    (window as unknown as { ontouchstart: null }).ontouchstart = null;
    document.head.innerHTML = `<style>${CSS}</style>`;
    document.body.innerHTML = `
      <div id="root">
        <button id="chrome">Jobs</button>
        <div class="selectable-content"><p><strong id="text">Long dictation may scroll out of sight.</strong></p></div>
      </div>`;
    menus = [];
    document.addEventListener('contextmenu', onMenu);
    renderHook(() => useLongPressContextMenu());
  });

  afterEach(() => {
    document.removeEventListener('contextmenu', onMenu);
    vi.useRealTimers();
    delete (window as unknown as { ontouchstart?: null }).ontouchstart;
  });

  it('leaves a long press on chat text to the browser selection', () => {
    const text = document.getElementById('text')!;
    touch(text, 'touchstart');
    expect(selectionCancelled(text)).toBe(false);
    vi.advanceTimersByTime(600);
    expect(selectionCancelled(text)).toBe(false);
    expect(menus).toEqual([]);
    touch(text, 'touchend');
  });

  it('still turns a long press on UI chrome into a context menu', () => {
    const chrome = document.getElementById('chrome')!;
    touch(chrome, 'touchstart');
    expect(selectionCancelled(chrome)).toBe(true);
    vi.advanceTimersByTime(600);
    expect(menus).toEqual([chrome]);
    touch(chrome, 'touchend');
  });
});
