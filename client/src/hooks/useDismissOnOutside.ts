import { useEffect, type RefObject } from 'react';

/**
 * Close a transient surface (context menu, popover) the way every one of
 * them closes: a mousedown outside it, or Escape. Listens only while `open`,
 * so a closed surface costs nothing. `onDismiss` is told WHICH of the two it
 * was (callers that don't care simply ignore the argument) and is read
 * through a ref-free closure — pass a stable callback or accept a
 * re-subscribe on change.
 *
 * `inside` is the surface itself and, for a popover, its TRIGGER too: a real
 * press is mousedown then click, so a trigger left "outside" would dismiss
 * on the mousedown only for its own click to reopen — it could never close
 * what it opened.
 */
export interface DismissOnOutsideOptions {
  /**
   * Treat a press inside an overlay layer painted ABOVE this surface's own
   * layer as not-outside.
   *
   * For a surface that HOSTS live controls (the job header's and the task
   * modal's ⋯ menu host the PR-audit chip and the preview control), the
   * popover a hosted control opens is portalled to <body> and lands over the
   * menu. Dismissing on a press in there would unmount the control between
   * mousedown and click, so the click would never reach it.
   *
   * "Layer" means a direct child of <body>: the app's own tree (`#root`) is
   * one, and every portalled modal or popover is another, stacked in DOM
   * order. The surface's layer is the one holding its FIRST `inside` element
   * (the trigger, for a popover) — `#root` for the job header, the task
   * modal's portal for the task modal. A press in a LATER layer is above it;
   * a press in its own layer or an earlier one is a genuine press outside.
   *
   * Off by default: for an ordinary popover, a press in a surface above it
   * genuinely is a press elsewhere.
   */
  ignoreOverlaysAbove?: boolean;
}

/** The direct child of <body> that contains `node`, if any. */
function bodyLayerOf(node: Node | null | undefined): Element | null {
  for (let el: Node | null | undefined = node; el; el = el.parentNode) {
    if (el.parentNode === document.body) return el as Element;
  }
  return null;
}

/**
 * Why the surface is closing. A surface that moved focus into itself hands
 * focus back to its trigger on `escape` — and must NOT on `outside`, where
 * that would steal focus from whatever the user just pressed.
 */
export type DismissReason = 'outside' | 'escape';

export function useDismissOnOutside(
  open: boolean,
  inside: RefObject<HTMLElement | null> | readonly RefObject<HTMLElement | null>[],
  onDismiss: (reason: DismissReason) => void,
  options?: DismissOnOutsideOptions,
): void {
  const ignoreOverlaysAbove = options?.ignoreOverlaysAbove ?? false;
  useEffect(() => {
    if (!open) return;
    const refs = Array.isArray(inside) ? inside : [inside as RefObject<HTMLElement | null>];
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (refs.some((ref) => ref.current?.contains(target))) return;
      if (ignoreOverlaysAbove) {
        const ownLayer = bodyLayerOf(refs[0]?.current);
        const pressedLayer = bodyLayerOf(target);
        if (
          ownLayer && pressedLayer && pressedLayer !== ownLayer
          && ownLayer.compareDocumentPosition(pressedLayer) & Node.DOCUMENT_POSITION_FOLLOWING
        ) return;
      }
      onDismiss('outside');
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onDismiss('escape');
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, inside, onDismiss, ignoreOverlaysAbove]);
}
