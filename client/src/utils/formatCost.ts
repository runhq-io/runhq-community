/**
 * Format an API cost given in cents as a dollar string. Smaller amounts get more
 * decimal places so sub-cent costs stay legible (e.g. `$0.0042`), while larger
 * amounts collapse to the usual two places (`$12.34`). The returned string always
 * includes the `$` prefix.
 */
export function formatCost(cents: number): string {
  if (cents < 1) return `$${(cents / 100).toFixed(4)}`;
  if (cents < 10) return `$${(cents / 100).toFixed(3)}`;
  return `$${(cents / 100).toFixed(2)}`;
}
