/**
 * Which visual row of a textarea the caret is on — soft wraps included, which
 * the text alone cannot tell. A long line wraps at the pane's width, and ↑ on
 * its third row means "up a row", not "recall".
 *
 * The browser does not expose a textarea's line boxes, so the text is laid out
 * again in a mirror element with the same width and typography, split at the
 * caret into two spans: the rows the head span occupies say whether the caret
 * is on the first row, the rows of the tail span whether it is on the last.
 * A span's client rects are its line fragments: at least one per row, and
 * several on a row where the text changes direction (a bidi run) — so rows
 * are counted by where the rects sit, not how many there are. Without layout
 * (a test runner) the rects are empty, which reads as a single row.
 *
 * A newline inside either span makes rows the rects may not count (a trailing
 * newline ends a row without starting a box on the next), so the text is
 * checked for one first. At a soft-wrap point the caret belongs to both rows;
 * the answer there is the browser's own ambiguity, one row off at worst.
 */
import { caretOnFirstLine, caretOnLastLine } from '@runhq/ui';

/** Typography and box properties that decide where a textarea wraps. */
const WRAPPING_STYLES = [
  'font',
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'fontVariant',
  'fontStretch',
  'fontKerning',
  'fontFeatureSettings',
  'letterSpacing',
  'wordSpacing',
  'lineHeight',
  'textTransform',
  'textIndent',
  'tabSize',
  'wordBreak',
  'overflowWrap',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
] as const;

/**
 * How many rows a span's fragments sit on. Fragments on one row share its
 * middle; a fragment whose middle lies below the row so far is on the next.
 * (Not "overlaps": under negative leading — line-height below font-size —
 * the rects of adjacent rows overlap too.)
 */
function rowsOf(rects: DOMRectList): number {
  let rows = 0;
  let rowBottom = -Infinity;
  for (const rect of Array.from(rects).sort((a, b) => a.top - b.top)) {
    if ((rect.top + rect.bottom) / 2 >= rowBottom) {
      rows += 1;
      rowBottom = rect.bottom;
    }
  }
  return rows;
}

/** Rows occupied by the text before the caret and by the text after it. */
function rowsAroundCaret(el: HTMLTextAreaElement, caret: number): { head: number; tail: number } {
  const mirror = document.createElement('div');
  const computed = getComputedStyle(el);
  for (const property of WRAPPING_STYLES) mirror.style[property] = computed[property];
  Object.assign(mirror.style, {
    position: 'absolute',
    top: '0',
    left: '-9999px',
    visibility: 'hidden',
    pointerEvents: 'none',
    whiteSpace: 'pre-wrap',
    // clientWidth is the content box plus padding, minus any scrollbar —
    // exactly the width the textarea wraps in.
    boxSizing: 'border-box',
    border: '0',
    width: `${el.clientWidth}px`,
    overflow: 'hidden',
  } satisfies Partial<CSSStyleDeclaration>);
  const head = document.createElement('span');
  head.textContent = el.value.slice(0, caret);
  const tail = document.createElement('span');
  tail.textContent = el.value.slice(caret);
  mirror.append(head, tail);
  document.body.appendChild(mirror);
  try {
    return { head: rowsOf(head.getClientRects()), tail: rowsOf(tail.getClientRects()) };
  } finally {
    mirror.remove();
  }
}

export function caretOnFirstRow(el: HTMLTextAreaElement): boolean {
  const caret = el.selectionStart;
  if (caret === 0) return true;
  if (!caretOnFirstLine(el.value, caret)) return false;
  return rowsAroundCaret(el, caret).head <= 1;
}

export function caretOnLastRow(el: HTMLTextAreaElement): boolean {
  const caret = el.selectionEnd;
  if (caret >= el.value.length) return true;
  if (!caretOnLastLine(el.value, caret)) return false;
  return rowsAroundCaret(el, caret).tail <= 1;
}
