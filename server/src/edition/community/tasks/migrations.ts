/**
 * The Community ticket store's tables, in the workspace server's own SQLite
 * database (`TaskStore` → "SQLite tables in server DB").
 *
 * The cloud edition keeps tickets in RunHQ's API and never needs these tables,
 * so they belong to the Community edition rather than to the shared schema in
 * `db/index.ts`: the composition root that builds the Community stores runs
 * {@link migrateLocalTaskStore}, and a cloud database is never touched.
 *
 * Versioning: an ordered list of named steps, each applied once and recorded in
 * `applied_inline_migrations` (the server's run-once ledger for in-code
 * migrations, see db/index.ts `migrateWorktreeRulesDefaultOff`) in the same
 * transaction as its DDL, so a step is either fully applied and recorded or not
 * at all. Steps are append-only: a shipped step is never edited, a change is a
 * new step. Names, not the shared `PRAGMA user_version` counter, so this
 * edition's schema evolves without contending with the shared one.
 *
 * Conventions: times are epoch milliseconds (INTEGER). Every row table has an
 * `seq INTEGER PRIMARY KEY` (the rowid, stable across VACUUM) beside its public
 * `id`: it orders rows written within the same millisecond in the order they
 * were written, and keys the full-text index.
 */
import type { Database } from 'better-sqlite3';
import { appliedInlineMigrations, applyInlineMigrations, type InlineMigration } from '../../../db/inlineMigrations.js';

/** Ledger key: `community-tasks/<NNNN>-<what>` (db/inlineMigrations.ts). */
export type LocalTaskStoreMigration = InlineMigration;

export const LOCAL_TASK_STORE_MIGRATIONS: readonly LocalTaskStoreMigration[] = [
  {
    key: 'community-tasks/0001-tickets-notifications-deploys-audits',
    up(sqlite) {
      sqlite.exec(`
        CREATE TABLE local_tasks (
          seq INTEGER PRIMARY KEY,
          id TEXT NOT NULL UNIQUE,
          workspace_project_id TEXT,
          workspace_channel_id TEXT,
          title TEXT NOT NULL,
          description TEXT,
          status TEXT NOT NULL DEFAULT 'pending',
          visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('public', 'private')),
          is_published INTEGER NOT NULL DEFAULT 1,
          source_type TEXT NOT NULL DEFAULT 'workspace',
          origin TEXT,
          created_by_type TEXT NOT NULL DEFAULT 'member' CHECK (created_by_type IN ('member', 'external', 'system', 'agent')),
          created_by_id TEXT,
          created_by_name TEXT,
          comments_disabled INTEGER NOT NULL DEFAULT 0,
          use_worktree INTEGER NOT NULL DEFAULT 0,
          task_type TEXT NOT NULL DEFAULT 'regular' CHECK (task_type IN ('regular', 'delayed', 'scheduled')),
          schedule TEXT,
          scheduled_at INTEGER,
          timezone TEXT,
          completed_at INTEGER,
          archived_at INTEGER,
          deleted_at INTEGER,
          rejected_at INTEGER,
          ready_for_review_at INTEGER,
          ready_for_review_branch TEXT,
          upvote_count INTEGER NOT NULL DEFAULT 0,
          moderation_status TEXT NOT NULL DEFAULT 'approved' CHECK (moderation_status IN ('pending', 'approved', 'rejected')),
          last_interactor_user_id TEXT,
          last_interactor_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX idx_local_tasks_updated ON local_tasks (updated_at);
        CREATE INDEX idx_local_tasks_project ON local_tasks (workspace_project_id, updated_at);
        CREATE INDEX idx_local_tasks_channel ON local_tasks (workspace_channel_id, updated_at);

        CREATE TABLE local_task_comments (
          seq INTEGER PRIMARY KEY,
          id TEXT NOT NULL UNIQUE,
          task_id TEXT NOT NULL,
          content TEXT NOT NULL,
          created_by_type TEXT NOT NULL DEFAULT 'member' CHECK (created_by_type IN ('member', 'external', 'system', 'agent')),
          created_by_id TEXT,
          created_by_name TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          deleted_at INTEGER
        );
        CREATE INDEX idx_local_task_comments_task ON local_task_comments (task_id, created_at);
        CREATE INDEX idx_local_task_comments_created ON local_task_comments (created_at);

        CREATE TABLE local_task_activity (
          seq INTEGER PRIMARY KEY,
          id TEXT NOT NULL UNIQUE,
          task_id TEXT NOT NULL,
          type TEXT NOT NULL,
          content TEXT,
          metadata TEXT,
          created_by_type TEXT NOT NULL DEFAULT 'member' CHECK (created_by_type IN ('member', 'external', 'system', 'agent')),
          created_by_id TEXT,
          created_by_name TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX idx_local_task_activity_task ON local_task_activity (task_id, created_at);
        CREATE INDEX idx_local_task_activity_created ON local_task_activity (created_at);
        -- A branch is recorded as pushed once per task, whoever learns of the push first.
        CREATE UNIQUE INDEX idx_local_task_activity_branch_pushed_once
          ON local_task_activity (task_id, json_extract(metadata, '$.branch'))
          WHERE type = 'branch_pushed';

        CREATE TABLE local_task_attachments (
          seq INTEGER PRIMARY KEY,
          id TEXT NOT NULL UNIQUE,
          task_id TEXT NOT NULL,
          owner_type TEXT NOT NULL CHECK (owner_type IN ('task', 'comment', 'activity')),
          owner_id TEXT NOT NULL,
          storage_provider TEXT NOT NULL CHECK (storage_provider IN ('workspace-local', 'r2', 's3')),
          storage_key TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          original_name TEXT,
          sensitive INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX idx_local_task_attachments_task ON local_task_attachments (task_id, created_at);

        CREATE TABLE local_task_votes (
          task_id TEXT NOT NULL,
          voter_id TEXT NOT NULL,
          voter_type TEXT NOT NULL CHECK (voter_type IN ('member', 'external')),
          value INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (task_id, voter_id, voter_type)
        );

        -- Similar-ticket search: one row per task (rowid = local_tasks.seq) holding the task's
        -- normalised word tokens (lexicalSearch.ts), so FTS5 matches exactly the words the
        -- ranking counts.
        CREATE VIRTUAL TABLE local_task_search USING fts5 (terms, tokenize = 'ascii');

        CREATE TABLE local_deploys (
          id TEXT PRIMARY KEY,
          workspace_project_id TEXT,
          environment_id TEXT,
          environment_name TEXT,
          branch TEXT,
          commit_sha TEXT,
          outcome TEXT NOT NULL CHECK (outcome IN ('running', 'success', 'failure', 'cancelled')),
          triggered_by_user_id TEXT,
          triggered_by_name TEXT,
          started_at INTEGER,
          finished_at INTEGER,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX idx_local_deploys_project ON local_deploys (workspace_project_id, updated_at);

        CREATE TABLE local_deploy_tickets (
          deploy_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          title TEXT,
          PRIMARY KEY (deploy_id, task_id)
        );

        CREATE TABLE local_pr_audit_records (
          workspace_project_id TEXT NOT NULL,
          pr_number INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'error', 'fixing')),
          verdict TEXT CHECK (verdict IN ('pass', 'fail')),
          issue_count INTEGER NOT NULL DEFAULT 0,
          summary TEXT,
          job_id TEXT,
          head_sha TEXT,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (workspace_project_id, pr_number)
        );

        CREATE TABLE local_notifications (
          seq INTEGER PRIMARY KEY,
          id TEXT NOT NULL UNIQUE,
          -- Dedupe key: a replayable event (a deploy re-synced, a held-back review announced
          -- twice) names itself deterministically and its second insert is a no-op.
          event_id TEXT NOT NULL UNIQUE,
          user_id TEXT NOT NULL,
          server_id TEXT NOT NULL,
          server_name TEXT NOT NULL,
          project_id TEXT NOT NULL,
          project_name TEXT NOT NULL,
          task_id TEXT,
          task_title TEXT NOT NULL,
          channel_id TEXT,
          job_id TEXT,
          event_type TEXT NOT NULL,
          read_at INTEGER,
          archived_at INTEGER,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX idx_local_notifications_inbox ON local_notifications (user_id, archived_at, created_at, seq);
      `);
    },
  },
];

/** The ledger keys of the steps already applied to this database. */
export function appliedLocalTaskStoreMigrations(sqlite: Database): string[] {
  return appliedInlineMigrations(sqlite, 'community-tasks/');
}

/**
 * Apply every step this database has not had yet, in order. Idempotent and
 * cheap once current (one ledger read per step). Returns the keys it applied.
 */
export function migrateLocalTaskStore(
  sqlite: Database,
  migrations: readonly LocalTaskStoreMigration[] = LOCAL_TASK_STORE_MIGRATIONS,
): string[] {
  return applyInlineMigrations(sqlite, migrations);
}
