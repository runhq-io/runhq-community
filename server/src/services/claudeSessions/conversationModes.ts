import type { Database } from 'better-sqlite3';
import type { TranscriptSettings } from './transcriptRecords.js';

/**
 * The permission mode each Claude Code conversation last ran in under a RunHQ
 * chat process — kept because nothing else keeps it.
 *
 * `--resume` does not restore a conversation's mode (a flagless resume comes
 * back in the user's default), so every relaunch has to pass one. The
 * transcript records the mode on each prompt, but a mode picked live in the
 * chat (set_permission_mode) writes nothing until the next prompt — verified
 * on 2.1.280 — so "switch to Ask before acting, then the server restarts"
 * would otherwise come back in the mode the user just left. That is the
 * dangerous direction: it silently undoes a downgrade out of bypass.
 *
 * Persisted, because a server restart is exactly when a relaunch happens.
 */
export interface RecordedPermissionMode {
  mode: string;
  /** When RunHQ's process started running in it (epoch ms). */
  setAt: number;
}

export interface ConversationModeLedger {
  get(claudeSessionId: string): RecordedPermissionMode | null;
  record(claudeSessionId: string, mode: string, setAt: number): void;
  /** The conversation left RunHQ's process for a terminal; its transcript speaks for it now. */
  forget(claudeSessionId: string): void;
}

export class SqliteConversationModeLedger implements ConversationModeLedger {
  constructor(private readonly sqlite: Database) {}

  get(claudeSessionId: string): RecordedPermissionMode | null {
    const row = this.sqlite
      .prepare('SELECT permission_mode, set_at FROM claude_conversation_modes WHERE claude_session_id = ?')
      .get(claudeSessionId) as { permission_mode: string; set_at: number } | undefined;
    return row ? { mode: row.permission_mode, setAt: row.set_at } : null;
  }

  record(claudeSessionId: string, mode: string, setAt: number): void {
    this.sqlite
      .prepare(
        `INSERT INTO claude_conversation_modes (claude_session_id, permission_mode, set_at) VALUES (?, ?, ?)
         ON CONFLICT(claude_session_id) DO UPDATE SET permission_mode = excluded.permission_mode, set_at = excluded.set_at`,
      )
      .run(claudeSessionId, mode, setAt);
  }

  forget(claudeSessionId: string): void {
    this.sqlite.prepare('DELETE FROM claude_conversation_modes WHERE claude_session_id = ?').run(claudeSessionId);
  }
}

/**
 * The mode a relaunch continues a conversation in: what RunHQ's process last
 * ran it in, unless the transcript holds a mode recorded after that — which
 * only another writer (a terminal `claude` the conversation went to since)
 * can have put there. RunHQ's own later prompts carry the mode it recorded,
 * and a prompt flushed late still carries the time it was made, so neither
 * outvotes a newer live change.
 *
 * Null when neither has anything to say.
 */
export function continuingPermissionMode(
  recorded: RecordedPermissionMode | null,
  onFile: Pick<TranscriptSettings, 'permissionMode' | 'permissionModeAt'> | null | undefined,
): string | null {
  if (!recorded) return onFile?.permissionMode ?? null;
  const newerOnFile = !!onFile?.permissionMode && onFile.permissionModeAt !== null && onFile.permissionModeAt > recorded.setAt;
  return newerOnFile ? onFile.permissionMode : recorded.mode;
}
