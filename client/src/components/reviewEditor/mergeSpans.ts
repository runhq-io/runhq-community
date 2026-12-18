/**
 * mergeSpans — combine the two independent partitions of a diff line into the
 * one span list the renderer emits.
 *
 * A line carries two orthogonal decorations:
 *   - syntax colour, from `highlightDiff` (One Dark token spans)
 *   - "this run changed", from `wordDiff` (intra-line word diff)
 *
 * They partition the same string at different offsets, so rendering both means
 * intersecting them: split wherever either boundary falls. Keeping this pure
 * (and separate from JSX) is what makes the intersection testable — it is the
 * one place a subtle off-by-one would silently corrupt what a reviewer reads.
 */
import type { CodeSpan } from '../diff/highlightDiff';
import type { WordSpan } from './wordDiff';

/** A run of text with its syntax colour and whether the word diff changed it. */
export interface RenderSpan {
  text: string;
  /** One Dark hex colour, or null for unstyled text. */
  color: string | null;
  /** True when the intra-line diff marked this run as changed. */
  changed: boolean;
}

/** Per-character "changed" mask, or null when the spans don't cover `content`. */
function changedMask(content: string, wordSpans: WordSpan[]): boolean[] | null {
  const mask: boolean[] = [];
  for (const span of wordSpans) {
    for (let i = 0; i < span.text.length; i++) mask.push(span.changed);
  }
  // A partition that doesn't reconstruct the line means the two views disagree
  // about the text; drop the word diff rather than mis-highlight.
  return mask.length === content.length ? mask : null;
}

/**
 * Intersect syntax spans and word-diff spans over `content`.
 *
 * Either input may be null (no known language / no meaningful word diff). When
 * a span list doesn't reconstruct `content` exactly it is discarded, so a
 * mismatch degrades to plainer output and never to wrong output.
 */
export function mergeSpans(
  content: string,
  codeSpans: CodeSpan[] | null | undefined,
  wordSpans: WordSpan[] | null | undefined,
): RenderSpan[] {
  const covers = (spans: { text: string }[]) =>
    spans.reduce((n, s) => n + s.text.length, 0) === content.length;

  const base: CodeSpan[] =
    codeSpans && codeSpans.length > 0 && covers(codeSpans)
      ? codeSpans
      : [{ text: content, color: null }];

  const mask = wordSpans && wordSpans.length > 0 ? changedMask(content, wordSpans) : null;
  if (!mask) return base.map((s) => ({ text: s.text, color: s.color, changed: false }));

  const out: RenderSpan[] = [];
  let offset = 0;
  for (const span of base) {
    let start = 0;
    while (start < span.text.length) {
      const changed = mask[offset + start];
      let end = start + 1;
      while (end < span.text.length && mask[offset + end] === changed) end++;
      out.push({ text: span.text.slice(start, end), color: span.color, changed });
      start = end;
    }
    offset += span.text.length;
  }
  return out;
}
