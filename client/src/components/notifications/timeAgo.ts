/**
 * Compact relative-time formatter for notification rows.
 *
 * Returns "just now" / "5m ago" / "3h ago" / "2d ago" / a short locale date.
 * Always paired with an absolute ISO `title=` on the surrounding element so
 * hover still reveals the exact timestamp.
 *
 * Pure: callers re-call on render to refresh. Cheap (no Intl allocations).
 */
export function timeAgo(iso: string, now: number = Date.now()): string {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return '';
  const diffMs = Math.max(0, now - then);
  const sec = Math.floor(diffMs / 1000);
  if (sec < 45) return 'just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day}d ago`;
  const wk = Math.floor(day / 7);
  if (wk < 5) return `${wk}w ago`;
  // Past a month: show a short date so reading "12w ago" doesn't get silly.
  return new Date(iso).toLocaleDateString();
}
