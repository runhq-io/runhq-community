import { useEffect } from 'react';

/** `<input>` types that never raise a soft keyboard. */
const NON_TEXT_INPUT_TYPES = new Set([
  'button', 'checkbox', 'color', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit',
]);

/**
 * Whether focus on `el` can have a soft keyboard on screen: an editable text
 * field, a contenteditable, or a frame — whose own focused element we cannot
 * see (the preview is cross-origin), so it may be holding the keyboard up.
 * Open shadow roots are followed to the element that really has focus.
 */
export function mayHoldSoftKeyboard(el: Element | null): boolean {
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  if (!el) return false;
  if (el instanceof HTMLIFrameElement) return true;
  if (el instanceof HTMLTextAreaElement) return !el.readOnly && !el.disabled;
  if (el instanceof HTMLInputElement) {
    return !NON_TEXT_INPUT_TYPES.has(el.type) && !el.readOnly && !el.disabled;
  }
  return el instanceof HTMLElement && el.isContentEditable;
}

/**
 * How much of the layout viewport's bottom the on-screen keyboard covers, in
 * CSS px: the layout viewport's height minus the visual viewport's, both read
 * at the same instant — and only while something that takes typing has focus.
 *
 * On iOS the keyboard never resizes the layout viewport (`100dvh` keeps its
 * height) and only shrinks the visual one, so the difference is the keyboard.
 * On Android `interactive-widget=resizes-content` (index.html) makes the
 * keyboard shrink the layout viewport itself, both heights move together and
 * this stays 0 — `100dvh` alone already fits.
 *
 * Focus is the gate because the visual viewport is not trustworthy on its own:
 * iOS 26 keeps reporting the keyboard-up height after the keyboard is
 * dismissed, until the next touch gesture (WebKit bug 297779, FB19889436), and
 * reports a transient short viewport while a tab is restored. Read alone, that
 * left the whole app cut off at the keyboard's top edge until the person
 * dragged. A soft keyboard is only ever up for a focused text field, and
 * dismissing it blurs the field, so with no such focus the inset is 0 whatever
 * the viewport says.
 *
 * It is a DIFFERENCE, never an absolute height: the shell's height is
 * `100dvh`, which the browser keeps current by itself.
 *
 * `focused` defaults to the document's active element; a `focusout` passes the
 * element focus is moving to, so a hop between fields keeps the keyboard's
 * inset rather than dropping it for a frame.
 */
export function measureKeyboardInset(
  win: Window,
  focused: Element | null = win.document.activeElement,
): number {
  const vv = win.visualViewport;
  if (!vv || !mayHoldSoftKeyboard(focused)) return 0;
  return Math.max(0, Math.round(win.innerHeight - vv.height));
}

/**
 * Publishes {@link measureKeyboardInset} as `--keyboard-inset` on <html>; the
 * shell is `calc(100dvh - var(--keyboard-inset))` (`.h-viewport`, index.css),
 * so the composer and terminal stay above the keyboard.
 *
 * Re-measured on every event that can change either height or whether a
 * keyboard can be up: focus entering or leaving a field, the visual viewport's
 * `resize`, the window's `resize` (rotation, toolbar), and the page coming
 * back — `pageshow` (bfcache restore) and `visibilitychange` (tab foregrounded).
 */
export function useKeyboardInset() {
  useEffect(() => {
    const root = document.documentElement;
    const publish = (focused?: Element | null) => {
      root.style.setProperty('--keyboard-inset', `${measureKeyboardInset(window, focused)}px`);
    };
    const update = () => publish();
    const onFocusOut = (e: FocusEvent) => {
      publish(e.relatedTarget instanceof Element ? e.relatedTarget : null);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') update();
    };

    update();
    const vv = window.visualViewport;
    vv?.addEventListener('resize', update);
    window.addEventListener('resize', update);
    window.addEventListener('pageshow', update);
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('focusin', update);
    document.addEventListener('focusout', onFocusOut);
    return () => {
      vv?.removeEventListener('resize', update);
      window.removeEventListener('resize', update);
      window.removeEventListener('pageshow', update);
      document.removeEventListener('visibilitychange', onVisibility);
      document.removeEventListener('focusin', update);
      document.removeEventListener('focusout', onFocusOut);
      root.style.removeProperty('--keyboard-inset');
    };
  }, []);
}
