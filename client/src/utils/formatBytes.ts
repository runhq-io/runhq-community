/**
 * A byte count for a person: `512 B`, `3.4 MB`, `25 GB`. Binary units, one
 * decimal under ten, whole numbers above — the same reading the Git tab's
 * worktree sizes and the Storage section's figures share, so a size never
 * reads differently on two screens.
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[i]}`;
}
