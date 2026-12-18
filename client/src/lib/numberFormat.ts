/**
 * The figure formatting every surface shares — a dashboard tile, a tool's
 * table, a settings line — so a figure reads the same wherever it is shown.
 *
 * One rule runs through all of it: a figure that could not be answered comes
 * in as `null`, and `null` renders as an em dash. Never "0", never "∞", never
 * "NaN": an unknown shown as a number reads as a fact.
 */

/** The em dash every unanswerable figure renders as. */
export const NO_VALUE = '—';

const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: '$',
  EUR: '€',
  GBP: '£',
  JPY: '¥',
  CAD: 'CA$',
  AUD: 'A$',
};

export function currencySymbol(code: string): string {
  return CURRENCY_SYMBOLS[code?.toUpperCase()] ?? `${code} `;
}

/** Money, always with its currency — two currencies are never interchangeable. */
export function formatMoney(value: number | null | undefined, currency = 'USD'): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return NO_VALUE;
  const symbol = currencySymbol(currency);
  const abs = Math.abs(value);
  // Whole amounts lose the cents: a table of £1,240 reads faster than £1,240.00,
  // and the cents matter only when they are actually there.
  const digits = Number.isInteger(value) ? 0 : 2;
  const formatted = abs.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return `${value < 0 ? '-' : ''}${symbol}${formatted}`;
}

/**
 * The change from `previous` to `current` as a signed ratio, or null when
 * there is nothing to compare against (a previous of zero would be ∞).
 */
export function deltaRatio(current: number, previous: number): number | null {
  if (previous === 0) return null;
  return (current - previous) / Math.abs(previous);
}

/** A change ratio as a signed percentage: "+12.5%", "−3.0%", "0.0%". */
export function formatDelta(ratio: number | null): string {
  if (ratio === null || !Number.isFinite(ratio)) return NO_VALUE;
  const pct = ratio * 100;
  const sign = pct > 0 ? '+' : pct < 0 ? '−' : '';
  return `${sign}${Math.abs(pct).toFixed(Math.abs(pct) >= 100 ? 0 : 1)}%`;
}
