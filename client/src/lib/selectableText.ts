/**
 * Whether a press on `target` belongs to the browser's own text selection.
 *
 * `#root` turns selection off for UI chrome and content areas turn it back on
 * (`index.css`). On a touch device the ONLY way to start a selection is a long
 * press, and on Android Chrome that native gesture is itself a `contextmenu`
 * event — so a long press has two possible owners: an app context menu on
 * chrome, or the browser's selection on content. The stylesheet already says
 * which one a spot is; this reads that answer instead of keeping a second list.
 *
 * `user-select: auto` defers to the parent (CSS UI 4), so the nearest
 * non-`auto` value up the tree decides. Media elements carry no text to select
 * and keep their long-press menus.
 */
export function isSelectableText(target: EventTarget | null): boolean {
  const start = target instanceof Element
    ? target
    : target instanceof Node ? target.parentElement : null;
  if (!start || start.matches('img, video, canvas')) return false;

  for (let el: Element | null = start; el; el = el.parentElement) {
    const style = getComputedStyle(el);
    const value = style.getPropertyValue('user-select') || style.getPropertyValue('-webkit-user-select');
    if (value && value !== 'auto') return value !== 'none';
  }
  return true;
}
