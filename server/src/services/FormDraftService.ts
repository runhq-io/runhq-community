import type { Database } from 'better-sqlite3';
import {
  MAX_FORM_DRAFT_LENGTH,
  type FormDraftKind,
  type FormDraftRecord,
} from '@runhq/server-protocol';

/**
 * The workspace server's copy of a person's unsent New Job / New Task form —
 * one row per (server, user, kind). See `formDrafts.ts` in the protocol for
 * why the browser keeps a second copy and how the two reconcile.
 *
 * Writes are last-writer-wins on the CLIENT's `updatedAt`, decided inside one
 * statement so two tabs racing cannot interleave a read and a write. A write
 * older than the stored row is not an error — it is a browser that was
 * offline catching up — so it is dropped and the caller is handed the newer
 * row to adopt instead.
 *
 * The draft itself is opaque here: the client owns each kind's shape.
 */
export class FormDraftService {
  constructor(private readonly sqlite: Database) {}

  get(serverId: string, userId: string, kind: FormDraftKind): FormDraftRecord | null {
    const row = this.sqlite
      .prepare('SELECT draft, updated_at FROM user_form_drafts WHERE server_id = ? AND user_id = ? AND kind = ?')
      .get(serverId, userId, kind) as { draft: string | null; updated_at: number } | undefined;
    return row ? { draft: row.draft, updatedAt: row.updated_at } : null;
  }

  /**
   * Store `record` unless the row already holds a later write; either way,
   * return what the row holds afterwards — the record every copy should now
   * agree on.
   */
  put(serverId: string, userId: string, kind: FormDraftKind, record: FormDraftRecord): FormDraftRecord {
    if (!isValidFormDraftRecord(record)) throw new Error('Invalid form draft');
    this.sqlite
      .prepare(
        `INSERT INTO user_form_drafts (server_id, user_id, kind, draft, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(server_id, user_id, kind)
         DO UPDATE SET draft = excluded.draft, updated_at = excluded.updated_at
         WHERE excluded.updated_at >= user_form_drafts.updated_at`,
      )
      .run(serverId, userId, kind, record.draft, record.updatedAt);
    return this.get(serverId, userId, kind)!;
  }
}

export function isValidFormDraftRecord(value: unknown): value is FormDraftRecord {
  if (typeof value !== 'object' || value === null) return false;
  const { draft, updatedAt } = value as { draft?: unknown; updatedAt?: unknown };
  if (typeof updatedAt !== 'number' || !Number.isSafeInteger(updatedAt) || updatedAt < 0) return false;
  if (draft === null) return true;
  return typeof draft === 'string' && draft.length <= MAX_FORM_DRAFT_LENGTH;
}
