// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { caretOnFirstRow, caretOnLastRow } from './textareaCaretRow';

/**
 * jsdom lays nothing out, so stand in for the browser's line boxes: text
 * wraps every 10 columns, rows start every 20px, and a span's client rects
 * are one per WORD on each row it touches — several fragments to a row, as a
 * browser gives for bidi runs — counted from the column and row its preceding
 * siblings end on, as a real inline continues the row it starts in. The
 * rects are taller than the rows are apart, as they are under negative
 * leading (line-height below font-size), so adjacent rows overlap. What is
 * under test is which spans are measured and how the rects are read into
 * rows — the real wrapping is the browser's, checked in Chromium.
 */
const COLUMNS = 10;
const ROW_HEIGHT = 20;
const RECT_HEIGHT = 24;
const original = HTMLElement.prototype.getClientRects;
/** The text of each row a span touches, starting at `startColumn` of its first. */
function rowsTouched(text: string, startColumn: number): string[] {
  if (!text) return [];
  let column = startColumn;
  const rows = [''];
  for (const ch of text) {
    if (ch === '\n' || column === COLUMNS) {
      rows.push('');
      column = 0;
      if (ch === '\n') continue;
    }
    rows[rows.length - 1] += ch;
    column += 1;
  }
  return rows;
}
beforeEach(() => {
  HTMLElement.prototype.getClientRects = function (this: HTMLElement) {
    let before = '';
    for (let n = this.previousSibling; n; n = n.previousSibling) before = (n.textContent ?? '') + before;
    const lastLine = before.slice(before.lastIndexOf('\n') + 1);
    const startRow = Math.max(0, rowsTouched(before, 0).length - 1);
    const rects = rowsTouched(this.textContent ?? '', lastLine.length % COLUMNS).flatMap((row, i) => {
      const top = (startRow + i) * ROW_HEIGHT;
      const fragments = Math.max(1, row.split(' ').filter(Boolean).length);
      return Array.from({ length: fragments }, () => ({ top, bottom: top + RECT_HEIGHT }) as DOMRect);
    });
    return rects as unknown as DOMRectList;
  };
});
afterEach(() => {
  HTMLElement.prototype.getClientRects = original;
  document.body.innerHTML = '';
});

function textarea(value: string, caret: number): HTMLTextAreaElement {
  const el = document.createElement('textarea');
  el.value = value;
  document.body.appendChild(el);
  el.setSelectionRange(caret, caret);
  return el;
}

describe('caretOnFirstRow / caretOnLastRow', () => {
  it('a short single line is one row: first and last at once', () => {
    const el = textarea('hello', 3);
    expect(caretOnFirstRow(el)).toBe(true);
    expect(caretOnLastRow(el)).toBe(true);
  });

  it('a long line wraps into rows the text alone cannot see', () => {
    const value = 'a'.repeat(25); // three rows of ten
    expect(caretOnFirstRow(textarea(value, 5))).toBe(true);
    expect(caretOnLastRow(textarea(value, 5))).toBe(false);
    expect(caretOnFirstRow(textarea(value, 15))).toBe(false);
    expect(caretOnLastRow(textarea(value, 15))).toBe(false);
    expect(caretOnFirstRow(textarea(value, 23))).toBe(false);
    expect(caretOnLastRow(textarea(value, 23))).toBe(true);
  });

  it('at the very start and the very end, whatever the length', () => {
    const value = 'a'.repeat(25);
    expect(caretOnFirstRow(textarea(value, 0))).toBe(true);
    expect(caretOnLastRow(textarea(value, 25))).toBe(true);
  });

  it('several fragments on one row are still one row — a bidi run, say', () => {
    const el = textarea('abc def', 7); // two words on the one row: two rects
    expect(caretOnFirstRow(el)).toBe(true);
    const mid = textarea('abc def gh', 4); // head 'abc ' and tail 'def gh' each in fragments
    expect(caretOnFirstRow(mid)).toBe(true);
    expect(caretOnLastRow(mid)).toBe(true);
  });

  it('a newline is a row boundary too', () => {
    const value = 'top\nbottom';
    expect(caretOnFirstRow(textarea(value, 3))).toBe(true);
    expect(caretOnLastRow(textarea(value, 3))).toBe(false);
    expect(caretOnFirstRow(textarea(value, 4))).toBe(false);
    expect(caretOnLastRow(textarea(value, 4))).toBe(true);
  });

  it('leaves nothing behind in the document', () => {
    const el = textarea('a'.repeat(25), 15);
    caretOnFirstRow(el);
    caretOnLastRow(el);
    expect(document.body.children).toHaveLength(1);
  });
});
