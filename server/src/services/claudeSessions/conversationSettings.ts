import type { Database } from 'better-sqlite3';
import { isClaudeEffortLevel, type ClaudeEffortLevel } from './sessionSettings.js';

/**
 * The model and `--effort` the person chose for each Claude Code conversation
 * run under a RunHQ chat process — kept because nothing else keeps the choice.
 *
 * Every relaunch of a conversation — the pane's Restart, Continue after it
 * ended, a rewind of the conversation, a re-open after a server restart, a
 * take-over from the terminal — spawns a new `claude`, and most name neither
 * setting. Without this, each came back on whatever the CLI decides alone:
 *
 * - Effort is a spawn-time flag the transcript never records: a flagless
 *   resume runs at the CLI's default level.
 * - Model: a flagless `--resume` runs on the model of the last answer in the
 *   transcript it resumes (verified on 2.1.337). So a model picked live and
 *   not yet answered on, one picked before the conversation's first answer,
 *   or one picked after the point a rewind goes back to (`--resume-session-at`
 *   lands before the switch) came back as the model the person left.
 *
 * So the choice is recorded here — a launch flag, or a model switched live —
 * and a relaunch naming none continues with it. A fork starts out with its
 * source's.
 *
 * Only an explicit choice is recorded, never what the CLI resolved on its
 * own: pinning today's default would hold the conversation at it past a later
 * change of the user's settings.
 *
 * Persisted, because a server restart is exactly when a relaunch happens.
 */
export interface ConversationChosenSettings {
  /** What `--model` / `set_model` were given (`haiku`, `opus[1m]`, `default`, a full id), or null for no choice. */
  model: string | null;
  effort: ClaudeEffortLevel | null;
}

/** A choice to record; a setting left out keeps what was recorded for it. */
export type ConversationSettingsChoice = { model?: string; effort?: ClaudeEffortLevel };

export interface ConversationSettingsLedger {
  /** What was chosen for the conversation — nulls for what never was. */
  get(claudeSessionId: string): ConversationChosenSettings;
  record(claudeSessionId: string, choice: ConversationSettingsChoice): void;
}

export class SqliteConversationSettingsLedger implements ConversationSettingsLedger {
  constructor(private readonly sqlite: Database) {}

  get(claudeSessionId: string): ConversationChosenSettings {
    const row = this.sqlite
      .prepare('SELECT model, effort FROM claude_conversation_settings WHERE claude_session_id = ?')
      .get(claudeSessionId) as { model: string | null; effort: string | null } | undefined;
    return {
      model: row?.model || null,
      // A level a newer build recorded and this one does not know is no flag
      // to hand the CLI — an unknown `--effort` kills it at startup.
      effort: row?.effort && isClaudeEffortLevel(row.effort) ? row.effort : null,
    };
  }

  record(claudeSessionId: string, choice: ConversationSettingsChoice): void {
    if (!choice.model && !choice.effort) return;
    this.sqlite
      .prepare(
        `INSERT INTO claude_conversation_settings (claude_session_id, model, effort, set_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(claude_session_id) DO UPDATE SET
           model = COALESCE(excluded.model, model),
           effort = COALESCE(excluded.effort, effort),
           set_at = excluded.set_at`,
      )
      .run(claudeSessionId, choice.model || null, choice.effort ?? null, Date.now());
  }
}

/** The ledger kept in memory — a manager whose choices need not outlive it (tests). */
export class MemoryConversationSettingsLedger implements ConversationSettingsLedger {
  private readonly chosen = new Map<string, ConversationChosenSettings>();
  get(claudeSessionId: string): ConversationChosenSettings {
    return { ...(this.chosen.get(claudeSessionId) ?? { model: null, effort: null }) };
  }
  record(claudeSessionId: string, choice: ConversationSettingsChoice): void {
    if (!choice.model && !choice.effort) return;
    const was = this.get(claudeSessionId);
    this.chosen.set(claudeSessionId, { model: choice.model || was.model, effort: choice.effort ?? was.effort });
  }
}
