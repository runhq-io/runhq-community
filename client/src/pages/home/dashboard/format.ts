/**
 * Formatting for the account Dashboard's stat tiles and server cards.
 *
 * The same honesty rule as the Marketing tab's `format.ts`: a figure the
 * backend could not answer — revenue where nothing is tracking, AI spend on a
 * server whose bill is someone else's — renders as an em dash, never as a
 * zero that would read as "free" or "no traffic".
 */
import type { DashboardMoney } from '@/api/homeDashboardApi';
import { NO_VALUE, formatMoney } from '@/lib/numberFormat';

export { NO_VALUE };

/** Auto-compact counts for tiles: 1,284 / 12.9K / 4.2M — shared with the app (`@runhq/ui`). */
export { formatCompact } from '@runhq/ui/lib/formatCompact';

/**
 * Revenue as the BE reports it — per currency. One currency is one figure;
 * several are listed side by side, because adding them would invent money.
 */
export function formatRevenue(revenue: DashboardMoney[]): string {
  if (revenue.length === 0) return NO_VALUE;
  return revenue.map((r) => formatMoney(r.amount, r.currency)).join(' · ');
}

/** AI spend in cents → dollars; null means "not your bill", not zero. */
export function formatSpendCents(cents: number | null): string {
  if (cents === null || !Number.isFinite(cents)) return NO_VALUE;
  // The ledger keeps sub-cent precision; a displayed bill has whole cents.
  return `$${(Math.round(cents) / 100).toFixed(2)}`;
}

const MONTH_DAY: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric', timeZone: 'UTC' };
const MONTH_DAY_YEAR: Intl.DateTimeFormatOptions = { ...MONTH_DAY, year: 'numeric' };

/** "Aug 18 – Sep 16, 2026" for a `YYYY-MM-DD` window; both years shown when they differ. */
export function formatWindow(from: string, to: string): string {
  const a = new Date(`${from}T00:00:00Z`);
  const b = new Date(`${to}T00:00:00Z`);
  const sameYear = a.getUTCFullYear() === b.getUTCFullYear();
  const start = a.toLocaleDateString('en-US', sameYear ? MONTH_DAY : MONTH_DAY_YEAR);
  const end = b.toLocaleDateString('en-US', MONTH_DAY_YEAR);
  return `${start} – ${end}`;
}

/** "Sep 16" for a `YYYY-MM-DD` day (sparkline hover). */
export function formatDay(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', MONTH_DAY);
}
