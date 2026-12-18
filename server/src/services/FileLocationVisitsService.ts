import type { Database } from 'better-sqlite3';

/**
 * Where each person goes in the Files tool — a path typed into its path bar,
 * a file opened — so the path bar can offer the locations they use most, on
 * whichever browser or device they are on.
 *
 * One row per (server, user, path) with a visit count and the time of the last
 * visit. Suggestions are ranked by frecency: the count weighted by how
 * recently the location was last visited (the zoxide / browser-URL-bar model),
 * so a burst of clicking through files doesn't push out the paths used every
 * day, and a path not touched in weeks fades. A visit is one atomic upsert, so
 * two tabs counting at once never lose a visit.
 *
 * Bounded per person: past MAX_STORED_LOCATIONS the lowest-ranked rows go.
 */

export interface FileLocation {
  /** Absolute path, forward slashes, no trailing slash (except the root). */
  path: string;
  isDirectory: boolean;
}

/** How many locations a list returns — what the path bar offers. */
export const MAX_SUGGESTED_LOCATIONS = 8;
/** How many are kept per person — more than offered, so counts survive a burst of new visits. */
export const MAX_STORED_LOCATIONS = 50;
/** Longest path accepted. Far past any real path; keeps the store a list of paths. */
export const MAX_LOCATION_PATH_LENGTH = 1024;

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

/**
 * Frecency: the visit count weighted by the age of the last visit (×4 within
 * the hour, ×2 the day, ×1 the week, ×0.25 after). SQL with `?` ×3 bound to now.
 */
const FRECENCY_SQL = `visits * CASE
    WHEN ? - last_visited_at < ${HOUR} THEN 4
    WHEN ? - last_visited_at < ${DAY} THEN 2
    WHEN ? - last_visited_at < ${WEEK} THEN 1
    ELSE 0.25 END`;

/**
 * The canonical form of an absolute location (POSIX `/…` or Windows `C:/…`),
 * or null when `raw` is not one: forward slashes, no repeated or trailing
 * slash. Canonical so `/a/b/` and `/a//b` count as visits to the same place.
 */
export function normalizeLocationPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // No control characters: a path is shown back verbatim.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
  let p = raw.trim().replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  const windows = /^[A-Za-z]:(\/|$)/.test(p);
  if (!windows && !p.startsWith('/')) return null;
  if (windows && p.length === 2) p += '/';
  const root = windows ? 3 : 1;
  while (p.length > root && p.endsWith('/')) p = p.slice(0, -1);
  if (p.length > MAX_LOCATION_PATH_LENGTH) return null;
  return p;
}

interface Row {
  path: string;
  is_directory: number;
}

export class FileLocationVisitsService {
  constructor(private readonly sqlite: Database) {}

  /** This person's suggestions on this server, best first. */
  list(serverId: string, userId: string, now = Date.now()): FileLocation[] {
    const rows = this.sqlite
      .prepare(
        `SELECT path, is_directory FROM user_file_location_visits
         WHERE server_id = ? AND user_id = ?
         ORDER BY ${FRECENCY_SQL} DESC, last_visited_at DESC
         LIMIT ?`,
      )
      .all(serverId, userId, now, now, now, MAX_SUGGESTED_LOCATIONS) as Row[];
    return rows.map((r) => ({ path: r.path, isDirectory: r.is_directory === 1 }));
  }

  /**
   * Count one visit (the path must already be canonical — see
   * `normalizeLocationPath`), then drop this person's lowest-ranked rows past
   * the cap. Returns the suggestions as they stand afterwards.
   */
  recordVisit(serverId: string, userId: string, location: FileLocation, now = Date.now()): FileLocation[] {
    this.sqlite.transaction(() => {
      this.sqlite
        .prepare(
          `INSERT INTO user_file_location_visits (server_id, user_id, path, is_directory, visits, last_visited_at)
           VALUES (?, ?, ?, ?, 1, ?)
           ON CONFLICT(server_id, user_id, path) DO UPDATE SET
             visits = visits + 1,
             is_directory = excluded.is_directory,
             last_visited_at = MAX(last_visited_at, excluded.last_visited_at)`,
        )
        .run(serverId, userId, location.path, location.isDirectory ? 1 : 0, now);
      this.sqlite
        .prepare(
          `DELETE FROM user_file_location_visits
           WHERE server_id = ? AND user_id = ? AND path NOT IN (
             SELECT path FROM user_file_location_visits
             WHERE server_id = ? AND user_id = ?
             ORDER BY ${FRECENCY_SQL} DESC, last_visited_at DESC
             LIMIT ?
           )`,
        )
        .run(serverId, userId, serverId, userId, now, now, now, MAX_STORED_LOCATIONS);
    })();
    return this.list(serverId, userId, now);
  }

  /** Forget one location. Returns the suggestions as they stand afterwards. */
  forget(serverId: string, userId: string, path: string): FileLocation[] {
    this.sqlite
      .prepare('DELETE FROM user_file_location_visits WHERE server_id = ? AND user_id = ? AND path = ?')
      .run(serverId, userId, path);
    return this.list(serverId, userId);
  }
}
