/**
 * recentServers — a most-recently-used (MRU) list of server ids, persisted to
 * localStorage. Drives the quick list in the server-name switcher dropdown so
 * the servers a user actually moves between float to the top, independent of
 * the API `sortOrder`/`updatedAt` heuristics.
 *
 * The single-id `last_server_id` key (used by HomeRedirect) is kept in sync at
 * the same call sites, but this list is what powers the switcher's "recent N".
 */
const KEY = 'runhq:recent-servers';

/** Maximum number of ids retained. The switcher only surfaces a handful, but a
 *  slightly larger backing list keeps ordering stable as the user roams. */
export const MAX_RECENT = 20;

export function getRecentServerIds(): string[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** Move `id` to the front (most-recent-first), de-duplicating and capping. */
export function pushRecentServer(id: string): void {
  if (!id) return;
  try {
    const next = [id, ...getRecentServerIds().filter((x) => x !== id)].slice(0, MAX_RECENT);
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* ignore quota / availability errors — recency is best-effort */
  }
}
