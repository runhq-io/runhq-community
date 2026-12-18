// Compact relative-time formatter for "x ago" labels (e.g. PR merge/close
// chips). Unlike TodoView's `formatTime`, this keeps counting in days/months/
// years past the 24h mark instead of switching to an absolute date, so a chip
// can read "Merged 3d ago" rather than "Merged Jun 24".

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MONTH = 30 * DAY;
const YEAR = 365 * DAY;

/** Format the elapsed time since `ts` (epoch ms) as a compact "x ago" string. */
export function formatRelativeTime(ts: number, now: number = Date.now()): string {
  const diff = now - ts;
  if (diff < MINUTE) return 'just now';
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)}m ago`;
  if (diff < DAY) return `${Math.floor(diff / HOUR)}h ago`;
  if (diff < MONTH) return `${Math.floor(diff / DAY)}d ago`;
  if (diff < YEAR) return `${Math.floor(diff / MONTH)}mo ago`;
  return `${Math.floor(diff / YEAR)}y ago`;
}

/**
 * Elapsed time as a bare duration — "5m", "2h", "3d" — for labels that supply
 * their own preposition ("Queued for 5m"). Returns null under a minute, where
 * there is no honest number to print yet and the caller should say nothing.
 */
export function formatCompactDuration(ms: number): string | null {
  if (ms < MINUTE) return null;
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)}m`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)}h`;
  return `${Math.floor(ms / DAY)}d`;
}
