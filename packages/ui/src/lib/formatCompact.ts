/**
 * How a dashboard tile writes a count — shared by the web's tiles
 * (client/src/pages/home/dashboard/format.ts re-exports it) and the app's
 * Overview, so the same figure reads the same on both.
 */

/** The em dash every unanswerable figure renders as — never a zero. */
const NO_VALUE = '—';

/** Auto-compact counts for tiles: 1,284 / 12.9K / 4.2M. */
export function formatCompact(value: number): string {
  if (!Number.isFinite(value)) return NO_VALUE;
  const abs = Math.abs(value);
  if (abs < 10_000) return value.toLocaleString('en-US');
  const unit = abs >= 1_000_000 ? { div: 1_000_000, suffix: 'M' } : { div: 1_000, suffix: 'K' };
  const scaled = value / unit.div;
  const digits = Math.abs(scaled) >= 100 ? 0 : 1;
  return `${scaled.toFixed(digits).replace(/\.0$/, '')}${unit.suffix}`;
}
