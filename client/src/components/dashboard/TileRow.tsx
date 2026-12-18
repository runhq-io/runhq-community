/**
 * Balanced rows of tiles.
 *
 * A dashboard's figures are a run of like-sized tiles whose count is not the
 * designer's to choose — it is however many tools the user has enabled. A
 * fixed grid then leaves a ragged last row (six abreast, then one alone), and
 * `auto-fill` does the same at every width. These lay a run out as rows that
 * are as EVEN as the width allows and always full: seven tiles where four fit
 * are four and three, not six and one; the last row's tiles grow to fill it.
 *
 * Measured, not media-queried: the dashboards render inside panes whose width
 * has nothing to do with the viewport's.
 */
import React, { useCallback, useEffect, useState } from 'react';

/**
 * Which row-size each tile is laid out at: as many units as fit at
 * `minWidth` each decide how many rows the run takes, and the units are then
 * spread over those rows as evenly as they go — the shorter rows FIRST, so a
 * run of seven where four fit reads three over four, the way a dashboard's
 * leading figures read as a headline over the detail beneath them.
 *
 * Returns, per tile, the unit count of the row it lands in (its tile style's
 * denominator). Unmeasured (the first paint, or an environment without
 * layout), every tile shares one row.
 */
export function rowShares(spans: readonly number[], width: number, minWidth: number, gap: number): number[] {
  const units = spans.reduce((n, s) => n + s, 0);
  if (units === 0) return [];
  if (width <= 0) return spans.map(() => units);
  const fit = Math.max(1, Math.floor((width + gap) / (minWidth + gap)));
  const rows = Math.ceil(units / fit);
  const base = Math.floor(units / rows);
  const longer = units % rows; // the last `longer` rows hold one unit more
  const capacity = (row: number) => base + (row >= rows - longer ? 1 : 0);
  // Fill row by row; a wide tile that would overrun its row starts the next —
  // except on the last row, which takes the slack rather than spilling one
  // tile onto a row of its own.
  const rowOf: number[] = [];
  const filled: number[] = [];
  let row = 0;
  for (const span of spans) {
    if (row < rows - 1 && (filled[row] ?? 0) > 0 && (filled[row] ?? 0) + span > capacity(row)) row += 1;
    rowOf.push(row);
    filled[row] = (filled[row] ?? 0) + span;
  }
  return rowOf.map((r) => Math.max(filled[r]!, 1));
}

/**
 * One tile's style: `span` of `perRow` shares of the row, gaps included.
 * A hair under the exact share, so sub-pixel rounding can never push the last
 * tile of a full row onto the next; `flex-grow` takes up the slack, and is
 * what widens the tiles of a shorter last row to fill it.
 */
export function tileStyle(span: number, perRow: number, gap: number): React.CSSProperties {
  const share = Math.min(span, perRow);
  const basis = `calc((100% - ${(perRow - 1) * gap}px) * ${share / perRow} + ${(share - 1) * gap}px - 0.5px)`;
  return { flex: `1 1 ${basis}`, minWidth: 0 };
}

/**
 * A forced line break inside a wrapping row: where one band of tiles ends and
 * the next begins. Its negative margin cancels the row gap it would otherwise
 * add on top of the one already between the bands.
 */
export function bandBreak(gap: number): React.CSSProperties {
  return { flexBasis: '100%', height: 0, marginTop: -gap };
}

export interface MeasuredRow {
  /** A callback ref: the row is measured from the moment it mounts, whenever that is. */
  ref: (el: HTMLElement | null) => void;
  /** The container's inner width; 0 until measured. */
  width: number;
  /** A wrapping row with `gap` between tiles and between lines. */
  style: React.CSSProperties;
}

/** A wrapping row that knows its own width. */
export function useMeasuredRow(gap: number): MeasuredRow {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    observer.observe(el);
    return () => observer.disconnect();
  }, [el]);
  const ref = useCallback((node: HTMLElement | null) => setEl(node), []);
  return { ref, width, style: { display: 'flex', flexWrap: 'wrap', alignItems: 'stretch', gap: `${gap}px` } };
}
