/**
 * wordDiff — intra-line diff for a paired before/after row.
 *
 * A line-level diff says "this line changed". For code that moves money that is
 * not enough: `const feeRate = 0.05` → `const feeRate = 0.5` is two nearly
 * identical rows, and the one character that matters is the one the eye skips.
 * Marking the exact changed runs is the difference between a review that catches
 * it and one that doesn't.
 *
 * Tokens are word / number runs, whitespace runs, and single punctuation chars,
 * so `limit` vs `limits` marks only the `s`, and `0.05` vs `0.5` marks only the
 * differing numeric token rather than the whole expression.
 *
 * Pure and dependency-free; the classic LCS DP is a few lines and beats pulling
 * in a diff library for single lines.
 */
import type { DiffLine } from '../diff/parsePatch';
import type { SplitHunk } from './splitRows';

/** A run of text on one side of a paired row, flagged as changed or not. */
export interface WordSpan {
  text: string;
  /** True when this run has no counterpart on the other side. */
  changed: boolean;
}

/**
 * Above this many tokens on either side the quadratic LCS stops being worth it
 * for a single line (a minified bundle line, a base64 blob). Such rows fall back
 * to whole-line emphasis, which is what the line-level tint already conveys.
 */
export const MAX_TOKENS = 200;

/**
 * Split a line into diff tokens: identifier/number runs, whitespace runs, and
 * individual punctuation characters.
 */
export function tokenize(line: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const isWord = (c: string) => /[A-Za-z0-9_$]/.test(c);
  const isSpace = (c: string) => /\s/.test(c);
  while (i < line.length) {
    const start = i;
    const c = line[i];
    if (isWord(c)) {
      while (i < line.length && isWord(line[i])) i++;
    } else if (isSpace(c)) {
      while (i < line.length && isSpace(line[i])) i++;
    } else {
      i++; // one punctuation char per token — maximum alignment resolution
    }
    tokens.push(line.slice(start, i));
  }
  return tokens;
}

/**
 * Longest common subsequence of two token lists, as a pair of boolean masks
 * marking which tokens are NOT part of the common subsequence.
 */
function lcsMasks(a: string[], b: string[]): { aChanged: boolean[]; bChanged: boolean[] } {
  const n = a.length;
  const m = b.length;
  // dp[i][j] = LCS length of a[i…] and b[j…]
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const aChanged = new Array<boolean>(n).fill(true);
  const bChanged = new Array<boolean>(m).fill(true);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      aChanged[i] = false;
      bChanged[j] = false;
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return { aChanged, bChanged };
}

/** Merge adjacent tokens sharing a changed flag into single spans. */
function coalesce(tokens: string[], changed: boolean[]): WordSpan[] {
  const spans: WordSpan[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const last = spans[spans.length - 1];
    if (last && last.changed === changed[i]) last.text += tokens[i];
    else spans.push({ text: tokens[i], changed: changed[i] });
  }
  return spans;
}

/**
 * Diff two lines at word level. Returns the spans to render on each side, or
 * null when word-level marking would be noise rather than signal — the lines
 * are identical, one is empty, they share nothing, or either is too long.
 * A null result means "keep the plain line-level emphasis".
 */
export function wordDiffLines(oldLine: string, newLine: string): { old: WordSpan[]; new: WordSpan[] } | null {
  if (oldLine === newLine) return null;
  if (oldLine.length === 0 || newLine.length === 0) return null;

  const a = tokenize(oldLine);
  const b = tokenize(newLine);
  if (a.length > MAX_TOKENS || b.length > MAX_TOKENS) return null;

  const { aChanged, bChanged } = lcsMasks(a, b);

  // Nothing in common (a wholesale rewrite): per-token marking would light up
  // the entire row and say less than the row tint already does.
  const commonTokens = aChanged.filter((c) => !c).length;
  if (commonTokens === 0) return null;

  // Ignore a "common" part that is only whitespace — two unrelated lines both
  // starting with an indent share their indent and nothing else.
  const meaningfulCommon = a.some((tok, i) => !aChanged[i] && tok.trim().length > 0);
  if (!meaningfulCommon) return null;

  return { old: coalesce(a, aChanged), new: coalesce(b, bChanged) };
}

/**
 * Word-diff every paired row of a file's aligned hunks, keyed by the diff line
 * it decorates. Computed once per file so both the unified and side-by-side
 * renderers show the SAME intra-line marks — the two views must never disagree
 * about which characters changed.
 */
export function wordSpansByLine(hunks: SplitHunk[]): Map<DiffLine, WordSpan[]> {
  const byLine = new Map<DiffLine, WordSpan[]>();
  for (const hunk of hunks) {
    for (const row of hunk.rows) {
      if (!row.paired || !row.left || !row.right) continue;
      const diff = wordDiffLines(row.left.content, row.right.content);
      if (!diff) continue;
      byLine.set(row.left, diff.old);
      byLine.set(row.right, diff.new);
    }
  }
  return byLine;
}
