import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';

/**
 * Per-user UI preferences: small opaque strings, keyed by (server, user, key),
 * so a choice a person makes in the UI follows them to another browser or
 * device instead of living in one browser's localStorage.
 *
 * Nothing here knows what any preference MEANS. The client owns the
 * vocabulary — the same stance `TabLayoutService` takes about tab ids — so a
 * key this server has never heard of round-trips unchanged and a new
 * preference never needs a schema migration.
 *
 * What this layer DOES enforce is that the store stays a preference store and
 * not a general blob dump: keys are short identifiers and values are bounded.
 * Storage is per-user and unauthenticated writers cannot reach it (every
 * `/api/*` route is bearer-authenticated), but a bound is still what keeps one
 * user from filling the workspace's database with a preference key.
 */

/** Keys are short identifiers — no paths, no separators, no user-supplied text. */
export const MAX_PREFERENCE_KEY_LENGTH = 64;
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Values are UI state, not documents. 4KB is far more than any preference
 * needs (`chat` is 4 bytes) while still leaving room for a small JSON blob.
 */
export const MAX_PREFERENCE_VALUE_LENGTH = 4096;

export function isValidPreferenceKey(key: unknown): key is string {
  return (
    typeof key === 'string' &&
    key.length > 0 &&
    key.length <= MAX_PREFERENCE_KEY_LENGTH &&
    KEY_PATTERN.test(key)
  );
}

export function isValidPreferenceValue(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_PREFERENCE_VALUE_LENGTH;
}

export class UserUiPreferencesService {
  constructor(private readonly sqlite: Database) {}

  /** Every preference this user has set on this server, as a plain map. */
  getAll(serverId: string, userId: string): Record<string, string> {
    const rows = this.sqlite
      .prepare('SELECT key, value FROM user_ui_preferences WHERE server_id = ? AND user_id = ?')
      .all(serverId, userId) as Array<{ key: string; value: string }>;
    const out: Record<string, string> = {};
    for (const row of rows) out[row.key] = row.value;
    return out;
  }

  /** One preference, or null when the user has never set it. */
  get(serverId: string, userId: string, key: string): string | null {
    const row = this.sqlite
      .prepare('SELECT value FROM user_ui_preferences WHERE server_id = ? AND user_id = ? AND key = ?')
      .get(serverId, userId, key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  /**
   * Upsert one preference. Throws on a key or value that fails the bounds
   * above — the route turns that into a 400 rather than storing it.
   */
  set(serverId: string, userId: string, key: string, value: string): string {
    if (!isValidPreferenceKey(key)) throw new Error('Invalid preference key');
    if (!isValidPreferenceValue(value)) throw new Error('Invalid preference value');
    const now = Date.now();
    this.sqlite
      .prepare(
        `INSERT INTO user_ui_preferences (id, server_id, user_id, key, value, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(server_id, user_id, key)
         DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(randomUUID(), serverId, userId, key, value, now, now);
    return value;
  }
}
