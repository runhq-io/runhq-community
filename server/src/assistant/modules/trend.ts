/**
 * Trend — the prior equivalent period, and the change against it.
 *
 * Every read tool that answers for a window answers for TWO: the one asked
 * for and the same-length one immediately before it, so the model can say
 * "MRR up 8% while CAC doubled" instead of reciting point-in-time numbers,
 * and never has to do arithmetic it can get wrong. The rules that make that
 * safe live here, once:
 *
 *  - A change from a ZERO base has no percentage. Not 100%, not Infinity:
 *    `percent` is null and the model says "from zero".
 *  - A figure that was never recorded is not a zero. Callers pass `null`
 *    rather than substituting 0, and a null on either side yields nulls all
 *    the way through — "we do not know" must never render as "no change".
 *  - The prior window is the same length, ending the instant before the
 *    current one begins. That is the same rule the BE's revenue overview
 *    already uses for its own `previous` block (its `previousWindow`), so
 *    the dates reported for it
 *    are the dates it actually measured.
 */

/** A window as the cloud states it: whole days (`YYYY-MM-DD`) or instants (ISO). */
export interface TrendWindow {
  from: string;
  to: string;
}

/** A change against the prior window: `percent` is null when the base was zero. */
export interface Delta {
  absolute: number;
  percent: number | null;
}

/**
 * A change in a figure that is DERIVED rather than reported (CAC, ROAS), so
 * it carries its own two values — they appear nowhere else in the payload.
 * Any of them is null when that side was not answerable (no customers to
 * divide by, no spend to divide by, no prior window at all).
 */
export interface DerivedDelta {
  current: number | null;
  previous: number | null;
  absolute: number | null;
  percent: number | null;
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** Percentages are rounded to one decimal: "up 8.3%" is as fine as a model needs. */
function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Two decimals for a derived ratio — a CAC of 41.67 should not read as 42. */
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * The percentage change from `previous` to `current`, or null when there is
 * no answer: a zero base (any increase from nothing is infinite, not 100%)
 * or a value that is not a finite number.
 */
export function percentChange(current: number, previous: number): number | null {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous === 0) return null;
  return round1(((current - previous) / previous) * 100);
}

/** The absolute and percent change between two reported figures. */
export function delta(current: number, previous: number): Delta {
  return { absolute: round2(current - previous), percent: percentChange(current, previous) };
}

/** The same, for a derived figure that may be unanswerable on either side. */
export function derivedDelta(current: number | null, previous: number | null): DerivedDelta {
  if (current === null || previous === null) return { current, previous, absolute: null, percent: null };
  return { current, previous, absolute: round2(current - previous), percent: percentChange(current, previous) };
}

/**
 * A derived rate (CAC = spend / customers, ROAS = revenue / spend). Null when
 * the denominator is zero — dividing by nobody is not "a CAC of 0", which is
 * the best possible CAC and the exact opposite of what happened.
 */
export function ratio(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return null;
  return round2(numerator / denominator);
}

/**
 * The window of equal length immediately before `window`, in the same units
 * the caller stated it in: whole days in, whole days out; instants in,
 * instants out. Null when the window cannot be read as dates at all — a
 * window we cannot place has no "before".
 */
export function previousWindow(window: TrendWindow): TrendWindow | null {
  const dateOnly = DATE_ONLY.test(window.from) && DATE_ONLY.test(window.to);
  const fromMs = Date.parse(dateOnly ? `${window.from}T00:00:00.000Z` : window.from);
  const toMs = Date.parse(dateOnly ? `${window.to}T23:59:59.999Z` : window.to);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs < fromMs) return null;
  const prevTo = fromMs - 1;
  const prevFrom = prevTo - (toMs - fromMs);
  const format = (ms: number) => (dateOnly ? new Date(ms).toISOString().slice(0, 10) : new Date(ms).toISOString());
  return { from: format(prevFrom), to: format(prevTo) };
}

/** Whether two windows name the same period (used to reuse a prefetched read). */
export function sameWindow(a: TrendWindow | null, b: TrendWindow | null): boolean {
  return a !== null && b !== null && a.from === b.from && a.to === b.to;
}
