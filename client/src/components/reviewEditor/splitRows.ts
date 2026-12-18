/**
 * splitRows — turn a parsed diff hunk into aligned side-by-side rows.
 *
 * A unified diff is a *sequence*: deletions then additions. A side-by-side view
 * needs them as *pairs*, so a reviewer reads "this became that" on one line
 * instead of hunting for the matching `+` further down. The transform is:
 * buffer consecutive del/add runs, and when the run ends emit `max(dels, adds)`
 * rows pairing index-wise, padding the shorter side with nulls.
 *
 * Index-wise pairing is what makes intra-line word diffing meaningful — row i of
 * a replacement run is the before/after of the same edit — and it is the same
 * alignment GitHub and VS Code's diff editor use.
 *
 * Pure and render-free so the alignment can be unit-tested on its own.
 */
import type { DiffFile, DiffHunk, DiffLine } from '../diff/parsePatch';

/** One rendered row of a side-by-side diff. At least one side is always set. */
export interface SplitRow {
  /** Old-side line, or null when this row is an unmatched addition. */
  left: DiffLine | null;
  /** New-side line, or null when this row is an unmatched deletion. */
  right: DiffLine | null;
  /**
   * True when both sides are set AND both are changed lines — i.e. this row is
   * one edit's before/after and is eligible for word-level highlighting.
   * Context rows (same line on both sides) are false.
   */
  paired: boolean;
}

/** A hunk's `@@ … @@` header plus its aligned rows. */
export interface SplitHunk {
  header: string;
  rows: SplitRow[];
}

/** Align one hunk's lines into side-by-side rows. */
export function splitHunkRows(hunk: DiffHunk): SplitRow[] {
  const rows: SplitRow[] = [];
  let dels: DiffLine[] = [];
  let adds: DiffLine[] = [];

  const flush = () => {
    if (dels.length === 0 && adds.length === 0) return;
    const n = Math.max(dels.length, adds.length);
    for (let i = 0; i < n; i++) {
      const left = dels[i] ?? null;
      const right = adds[i] ?? null;
      rows.push({ left, right, paired: left !== null && right !== null });
    }
    dels = [];
    adds = [];
  };

  for (const line of hunk.lines) {
    if (line.type === 'del') {
      dels.push(line);
    } else if (line.type === 'add') {
      adds.push(line);
    } else {
      flush();
      rows.push({ left: line, right: line, paired: false });
    }
  }
  flush();
  return rows;
}

/** Align every hunk of a file. */
export function splitFileRows(file: DiffFile): SplitHunk[] {
  return file.hunks.map((hunk) => ({ header: hunk.header, rows: splitHunkRows(hunk) }));
}

/**
 * Indices into a file's flattened unified line list at which each hunk starts —
 * the jump targets for "next/previous change". A hunk is by definition a
 * contiguous region of change, so its first line is the right place to land.
 */
export function changeAnchors(file: DiffFile): number[] {
  const anchors: number[] = [];
  let offset = 0;
  for (const hunk of file.hunks) {
    anchors.push(offset);
    offset += hunk.lines.length;
  }
  return anchors;
}
