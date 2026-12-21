import Database from 'better-sqlite3';
import { drizzle, BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { randomBytes } from 'crypto';
import { existsSync, mkdirSync } from 'fs';
import { dirname, join } from 'path';
import { normalizeDeploySuccessAction, slugifyFolderName } from '@runhq/server-protocol';
import * as schema from './schema.js';
import { resolvePreviewStartups } from '../services/resolvePreviewCommands.js';
import { getProjectBaseDir } from '../config/paths.js';
import { appendFinishInstructionsToDefinition } from '../workflow/migrateWorktreeInstructions.js';
import { addWidgetMessageTriggerToDefinition } from '../workflow/migrateWidgetMessageTrigger.js';
import { addChatMessageTriggerToDefinition } from '../workflow/migrateChatMessageTrigger.js';
import { addCodexResumeToDefinition } from '../workflow/migrateCodexResume.js';
import { pinClaudeSessionIdInDefinition } from '../workflow/migrateClaudeSessionId.js';
import { addClaudeStartOrResumeToDefinition } from '../workflow/migrateClaudeStartOrResume.js';
import { addCoderFinishUpToDefinition } from '../workflow/migrateCoderFinishUp.js';
import { settleStoredStripTabs } from './migrateUntouchedStripTabs.js';
import { addBrowserNoteToLaunches } from '../workflow/migrateBrowserNote.js';
import { makeLiveChatInstructionsAudienceAware } from '../workflow/migrateLiveChatInstructions.js';

/**
 * Highest one-time migration applied by `runOneTimeMigrations` — the value a
 * fully-migrated database ends at.
 *
 *   1: canonical_task_execution_states.updated_at data fix
 *   2: job rest-anchor backfill
 *   3: autonomous finish-up instructions → terminal commands
 *   4: widget-message trigger → coder graphs
 *   5: chat-message trigger + live-coder node → coder graphs
 *   6: codex session-resume kickoff → codex graphs
 *   7: pin the job's Claude Code session id into claude graphs
 *   8: create user_ui_preferences (per-user UI preference key/value store)
 *   9: claude graphs start the conversation they cannot resume (marker file → real answer)
 *  10: base coder graphs seeded before the worktree-aware finish-up get it (commit → push → ready-for-review)
 *  11: settle stored tool strips (untouched default orders dropped)
 *  12: autonomous coder graphs' say/milestone policy → `{{$job.liveChatInstructions}}` (per-ticket audience)
 *  13: create remote_browsers (members' own browsers, through the remote-browser provider), job_privacy (jobs only one member may see) and
 *      job_browser_steps (what a job did in its member's browser)
 *  14: (no-op) autonomous coder graphs got `{{$job.browserInstructions}}` — superseded by 15, which also removes it
 *  15: every stored coder launch passes the job owner's browser note (`${RUNHQ_BROWSER_NOTE:+…}`, workflow/migrateBrowserNote.ts)
 *  16: job_browser_steps also keeps 'approval' steps (an action the member's browser helper held for their OK)
 *  17: job_privacy.shared_at (a member shares their private browser job with the team, read-only)
 *  18: server_settings.isolate_jobs (the "Isolate jobs" switch) and os_accounts (one OS user
 *      per job/member, allocated by services/principals/PrincipalAccounts.ts)
 *  19: remote_browsers.revoke_pending_at (a disconnected browser whose revoke the provider has not confirmed yet: never
 *      used, retried until the provider says so)
 *  20: remote_browser_revocations (what is left of a browser retired when Isolate jobs was turned off: its device id
 *      and revoke token only, no sealed record, until the provider confirms the revoke)
 *  21: create desktop_devices (members' RunHQ desktops enrolled for RunHQ Browser jobs: their Ed25519 link keys,
 *      desktopBrowser/DesktopDeviceStore.ts)
 *  22: job_privacy.channel_id + launch_json (a private job's channel, bound before anything of it is broadcast, and
 *      what its terminals run, snapshotted at its creation: never configuration a teammate controls)
 *  23: private_job_branches (every branch a private browser job ever held or published: the merge guard, worktree
 *      creation and job assignment refuse them to anyone but its member, whatever job holds the branch now)
 *  24: browser jobs are the team's to read: job_privacy.shared_at becomes team_visible_at,
 *      set on every existing row (private ones included); only the member who started a job still acts on it
 *  25: the seeded "Suha" support agent is recorded as made from the 'support' template
 *  26: server_settings.team_browser (the team browser switch)
 *  27: server_settings.team_browser_approvals (what the team browser asks a person's OK for: everything, what
 *      matters, or nothing)
 *  28: every workspace's @everyone role gets `view_jobs` ("See everyone's jobs"): team jobs are the team's to read,
 *      and before this flag existed opening one took `view_agent`, which @everyone lacks
 *  29: the seeded "Suha" agent becomes "Support" and "claude coder" becomes "Claude Coder": agents are built in now,
 *      so the support agent has no persona of its own
 *
 * Exported so tests assert against it instead of a literal that silently rots
 * every time a migration is added (it had drifted 3 → 5 before this comment).
 * Adding a migration: append the step, bump this, set it from the LAST step.
 */
export const LATEST_USER_VERSION = 29;

export type DrizzleDb = BetterSQLite3Database<typeof schema>;

let dbInstance: DrizzleDb | null = null;
let sqliteInstance: Database.Database | null = null;

export interface DbOptions {
  path: string;
  migrate?: boolean;
}

/**
 * Initialize the database connection
 */
export function initDb(options: DbOptions): DrizzleDb {
  const { path, migrate: runMigrate = true } = options;

  // Log database path for debugging
  console.log(`[DB] ========== DATABASE INIT DEBUG ==========`);
  console.log(`[DB] Requested path: ${path}`);
  console.log(`[DB] Path type: ${path === ':memory:' ? 'IN-MEMORY (DATA WILL BE LOST!)' : 'FILE'}`);

  if (path === ':memory:') {
    console.warn('[DB] WARNING: Using in-memory database! Data will be lost on restart.');
    console.warn('[DB] This usually means DATABASE_PATH was not set or defaulted to :memory:');
  } else {
    console.log(`[DB] Using database file: ${path}`);
    // Check if file exists
    const fileExists = existsSync(path);
    console.log(`[DB] File exists: ${fileExists}`);
  }
  console.log(`[DB] ==========================================`);

  // Close existing connection if any (prevent connection leaks)
  if (sqliteInstance) {
    console.log('[DB] Closing existing database connection');
    try {
      sqliteInstance.close();
    } catch (e) {
      console.warn('[DB] Error closing existing connection:', e);
    }
    sqliteInstance = null;
    dbInstance = null;
  }

  // Create directory if needed (skip for :memory:)
  if (path !== ':memory:') {
    const dir = dirname(path);
    if (!existsSync(dir)) {
      console.log(`[DB] Creating directory: ${dir}`);
      mkdirSync(dir, { recursive: true });
    }
  }

  // Create SQLite connection
  sqliteInstance = new Database(path);
  sqliteInstance.pragma('journal_mode = WAL');

  // Create Drizzle instance
  dbInstance = drizzle(sqliteInstance, { schema });

  // Run migrations if requested
  if (runMigrate) {
    createTables(dbInstance);
  }

  return dbInstance;
}

/**
 * Get the current database instance
 */
export function getDb(): DrizzleDb {
  if (!dbInstance) {
    throw new Error('Database not initialized. Call initDb() first.');
  }
  return dbInstance;
}

/**
 * Close the database connection
 */
export function closeDb(): void {
  if (sqliteInstance) {
    sqliteInstance.close();
    sqliteInstance = null;
    dbInstance = null;
  }
}

/**
 * Rename old table/column names (box_*, workspace_*, project_*) to server_*
 * Must run BEFORE CREATE TABLE IF NOT EXISTS to avoid conflicts.
 */
function renameOldTables(sqlite: Database.Database): void {
  // Helper: drop the new-name table if it exists but is empty, so we can rename the old table
  function dropEmptyNewTable(oldName: string, newName: string): void {
    const newExists = sqlite.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).all(newName);
    if (newExists.length > 0) {
      const newCount = (sqlite.prepare(`SELECT COUNT(*) as cnt FROM "${newName}"`).get() as { cnt: number }).cnt;
      if (newCount === 0) {
        console.log(`[DB] Dropping empty ${newName} table to allow rename from ${oldName}`);
        sqlite.exec(`DROP TABLE "${newName}"`);
      }
    }
  }

  // Rename workspace_info -> server_info
  const hasOldWsInfo = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='workspace_info'").all();
  if (hasOldWsInfo.length > 0) {
    console.log('[DB] Running migration: renaming workspace_info -> server_info');
    dropEmptyNewTable('workspace_info', 'server_info');
    const biCols = sqlite.pragma('table_info(workspace_info)') as { name: string }[];
    if (biCols.some(col => col.name === 'workspace_id')) {
      sqlite.exec(`ALTER TABLE workspace_info RENAME COLUMN workspace_id TO server_id`);
    }
    sqlite.exec(`ALTER TABLE workspace_info RENAME TO server_info`);
  }

  // Rename box_info -> server_info
  const hasOldBoxInfo = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='box_info'").all();
  if (hasOldBoxInfo.length > 0) {
    console.log('[DB] Running migration: renaming box_info -> server_info');
    dropEmptyNewTable('box_info', 'server_info');
    const biCols = sqlite.pragma('table_info(box_info)') as { name: string }[];
    if (biCols.some(col => col.name === 'box_id')) {
      sqlite.exec(`ALTER TABLE box_info RENAME COLUMN box_id TO server_id`);
    } else if (biCols.some(col => col.name === 'workspace_id')) {
      sqlite.exec(`ALTER TABLE box_info RENAME COLUMN workspace_id TO server_id`);
    }
    sqlite.exec(`ALTER TABLE box_info RENAME TO server_info`);
  }

  // Rename workspace_settings -> server_settings
  const hasOldWsSettings = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='workspace_settings'").all();
  if (hasOldWsSettings.length > 0) {
    console.log('[DB] Running migration: renaming workspace_settings -> server_settings');
    dropEmptyNewTable('workspace_settings', 'server_settings');
    const wsCols = sqlite.pragma('table_info(workspace_settings)') as { name: string }[];
    if (wsCols.some(col => col.name === 'workspace_id')) {
      sqlite.exec(`ALTER TABLE workspace_settings RENAME COLUMN workspace_id TO server_id`);
    }
    sqlite.exec(`ALTER TABLE workspace_settings RENAME TO server_settings`);
    sqlite.exec(`DROP INDEX IF EXISTS idx_workspace_settings_workspace_id`);
  }

  // Rename workspace_roles -> server_roles
  const hasOldWsRoles = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='workspace_roles'").all();
  if (hasOldWsRoles.length > 0) {
    console.log('[DB] Running migration: renaming workspace_roles -> server_roles');
    dropEmptyNewTable('workspace_roles', 'server_roles');
    const wrCols = sqlite.pragma('table_info(workspace_roles)') as { name: string }[];
    if (wrCols.some(col => col.name === 'workspace_id')) {
      sqlite.exec(`ALTER TABLE workspace_roles RENAME COLUMN workspace_id TO server_id`);
    }
    sqlite.exec(`ALTER TABLE workspace_roles RENAME TO server_roles`);
    sqlite.exec(`DROP INDEX IF EXISTS idx_workspace_roles_workspace_id`);
  }

  // Rename workspace_id -> server_id columns in all remaining tables
  const tablesToRenameCol = ['server_info', 'agents', 'categories', 'agent_groups', 'chat_channels', 'user_roles'];
  for (const tableName of tablesToRenameCol) {
    const tableExists = sqlite.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='${tableName}'`).all();
    if (tableExists.length > 0) {
      const cols = sqlite.pragma(`table_info(${tableName})`) as { name: string }[];
      if (cols.some(col => col.name === 'workspace_id')) {
        console.log(`[DB] Running migration: renaming workspace_id -> server_id in ${tableName}`);
        sqlite.exec(`ALTER TABLE ${tableName} RENAME COLUMN workspace_id TO server_id`);
      }
    }
  }

  // Drop old workspace_id indexes
  sqlite.exec(`DROP INDEX IF EXISTS idx_agents_workspace_id`);
  sqlite.exec(`DROP INDEX IF EXISTS idx_agent_groups_workspace_id`);
  sqlite.exec(`DROP INDEX IF EXISTS idx_categories_workspace_id`);
  sqlite.exec(`DROP INDEX IF EXISTS idx_chat_channels_workspace_id`);
  sqlite.exec(`DROP INDEX IF EXISTS idx_workspace_roles_workspace_id`);
  sqlite.exec(`DROP INDEX IF EXISTS idx_user_roles_workspace_id`);

  // Rename project_id -> server_id
  const serverInfoTable = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='server_info'").all();
  if (serverInfoTable.length > 0) {
    const serverInfoColumns = sqlite.pragma('table_info(server_info)') as { name: string }[];
    if (serverInfoColumns.some(col => col.name === 'project_id')) {
      console.log('[DB] Running migration: renaming project_id to server_id across all tables');
      sqlite.exec(`ALTER TABLE server_info RENAME COLUMN project_id TO server_id`);
      sqlite.exec(`ALTER TABLE agents RENAME COLUMN project_id TO server_id`);
      sqlite.exec(`ALTER TABLE agent_groups RENAME COLUMN project_id TO server_id`);
      sqlite.exec(`DROP INDEX IF EXISTS idx_agents_project_id`);
      sqlite.exec(`DROP INDEX IF EXISTS idx_agent_groups_project_id`);
    }
  }

  // Rename project_settings -> server_settings
  const projectSettingsExists = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='project_settings'").all();
  const serverSettingsExists = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='server_settings'").all();
  if (projectSettingsExists.length > 0) {
    if (serverSettingsExists.length > 0) {
      sqlite.exec(`DROP TABLE IF EXISTS project_settings`);
      sqlite.exec(`DROP INDEX IF EXISTS idx_project_settings_project_id`);
    } else {
      const psColumns = sqlite.pragma('table_info(project_settings)') as { name: string }[];
      if (psColumns.some(col => col.name === 'project_id')) {
        sqlite.exec(`ALTER TABLE project_settings RENAME COLUMN project_id TO server_id`);
      }
      sqlite.exec(`ALTER TABLE project_settings RENAME TO server_settings`);
      sqlite.exec(`DROP INDEX IF EXISTS idx_project_settings_project_id`);
    }
  }
}

/**
 * Create tables using raw SQL (simple migration for now)
 */
function createTables(db: DrizzleDb): void {
  const sqlite = sqliteInstance!;

  // Run table/column rename migrations BEFORE CREATE TABLE IF NOT EXISTS
  // (otherwise CREATE TABLE creates empty tables that conflict with renames)
  renameOldTables(sqlite);

  sqlite.exec(`
    -- Server Info
    CREATE TABLE IF NOT EXISTS server_info (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      name TEXT,
      version TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    -- Unified Agents (combines old tasks, agents, workers)
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,

      -- Identity
      name TEXT NOT NULL,
      job_title TEXT,

      -- Persona/Configuration
      system_prompt TEXT,
      model TEXT,
      config TEXT,
      character TEXT CHECK (character IS NULL OR character IN ('bot', 'dog', 'fish', 'lobster', 'man', 'witch', 'woman', 'worker')),

      -- Status
      status TEXT NOT NULL CHECK (status IN ('idle', 'working', 'needs_help', 'completed', 'paused', 'error')),

      -- Work
      objective TEXT,
      result TEXT,
      error TEXT,

      -- Runtime state
      current_node TEXT,
      current_node_type TEXT,
      active_modality TEXT CHECK (active_modality IS NULL OR active_modality IN ('browser', 'terminal', 'ssh', 'files', 'chat')),

      -- Execution environment
      execution_type TEXT CHECK (execution_type IS NULL OR execution_type IN ('local', 'ssh', 'cloud')),
      capabilities TEXT,
      last_seen INTEGER,

      -- Flags
      undeletable INTEGER NOT NULL DEFAULT 0,

      -- Category (unified sidebar organization)
      category_id TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,

      -- Group (deprecated, kept for migration)
      group_id TEXT,

      -- Runtime (peonbot or openclaw)
      runtime TEXT NOT NULL DEFAULT 'peonbot' CHECK (runtime IN ('peonbot', 'openclaw')),
      openclaw_port INTEGER,
      openclaw_pid INTEGER,

      -- Timestamps
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      created_by TEXT
    );

    -- Categories (unified sidebar organization for agents + channels)
    CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      name TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    -- Agent Groups (deprecated, kept for migration)
    CREATE TABLE IF NOT EXISTS agent_groups (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      name TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    -- Conversations
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
      title TEXT,
      created_at INTEGER NOT NULL
    );

    -- Messages
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
      content TEXT NOT NULL,
      metadata TEXT,
      seq INTEGER,
      created_at INTEGER NOT NULL
    );

    -- Agent Compression State
    CREATE TABLE IF NOT EXISTS agent_compression_state (
      agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
      last_summarized_index INTEGER NOT NULL DEFAULT 0,
      last_masking_message_count INTEGER NOT NULL DEFAULT 0,
      total_compressions INTEGER NOT NULL DEFAULT 0,
      last_compression_at INTEGER,
      updated_at INTEGER NOT NULL
    );

    -- Server Settings
    CREATE TABLE IF NOT EXISTS server_settings (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL UNIQUE,
      default_system_prompt TEXT,
      enabled_tool_categories TEXT,
      browser_backend TEXT,
      browser_domain_rules TEXT,
      log_channel_id TEXT,
      default_pinned_chat INTEGER NOT NULL DEFAULT 0,
      default_task_use_worktree INTEGER NOT NULL DEFAULT 1,
      default_job_agent_id TEXT,
      audit_engine TEXT,
      audit_claude_model TEXT,
      audit_claude_thinking_effort TEXT,
      audit_codex_model TEXT,
      audit_codex_thinking_effort TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- Chat Channels (Discord-style text channels)
    CREATE TABLE IF NOT EXISTS chat_channels (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      preview_url TEXT,
      enabled_features TEXT,
      is_private INTEGER NOT NULL DEFAULT 0,
      category_id TEXT,
      type TEXT NOT NULL DEFAULT 'chat',
      project_id TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_by_name TEXT,
      created_at INTEGER NOT NULL,
      archived_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS chat_channel_messages (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL,
      user_name TEXT NOT NULL,
      content TEXT NOT NULL,
      metadata TEXT,
      created_at INTEGER NOT NULL,
      edited_at INTEGER,
      deleted INTEGER
    );

    -- Server Roles (Discord-style)
    CREATE TABLE IF NOT EXISTS server_roles (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      name TEXT NOT NULL,
      color TEXT,
      position INTEGER NOT NULL DEFAULT 0,
      permissions TEXT NOT NULL,
      is_everyone INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_roles (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      role_id TEXT NOT NULL REFERENCES server_roles(id) ON DELETE CASCADE,
      assigned_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pending_role_grants (
      server_id TEXT NOT NULL,
      email TEXT NOT NULL,
      role_id TEXT NOT NULL REFERENCES server_roles(id) ON DELETE CASCADE,
      granted_at INTEGER NOT NULL,
      PRIMARY KEY (server_id, email, role_id)
    );

    CREATE TABLE IF NOT EXISTS channel_role_overrides (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
      role_id TEXT NOT NULL REFERENCES server_roles(id) ON DELETE CASCADE,
      allow TEXT NOT NULL,
      deny TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS category_role_overrides (
      id TEXT PRIMARY KEY,
      category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
      role_id TEXT NOT NULL REFERENCES server_roles(id) ON DELETE CASCADE,
      allow TEXT NOT NULL,
      deny TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS agent_role_overrides (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
      role_id TEXT NOT NULL REFERENCES server_roles(id) ON DELETE CASCADE,
      allow TEXT NOT NULL,
      deny TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    -- Invite Links
    CREATE TABLE IF NOT EXISTS invite_links (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      code TEXT NOT NULL UNIQUE,
      created_by TEXT,
      expires_at INTEGER NOT NULL,
      max_uses INTEGER,
      uses INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );

    -- Indexes for columns that always exist
    CREATE INDEX IF NOT EXISTS idx_agents_status ON agents(status);
    CREATE INDEX IF NOT EXISTS idx_agents_group_id ON agents(group_id);
    CREATE INDEX IF NOT EXISTS idx_conversations_agent_id ON conversations(agent_id);
    CREATE INDEX IF NOT EXISTS idx_messages_conversation_id ON messages(conversation_id);
    -- Note: idx_messages_conv_seq is created in runMigrations() AFTER the
    -- seq column is added via ALTER TABLE — placing it here would fail on
    -- databases that pre-date the seq column migration.

    -- Projects (project containers, replaces categories)
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      icon TEXT,
      color TEXT,
      github_repo TEXT,
      github_branch TEXT DEFAULT 'main',
      project_path TEXT,
      preview_url TEXT,
      starting_folder TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- Agent Entities (persistent server-wide identities)
    CREATE TABLE IF NOT EXISTS agent_entities (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      character TEXT CHECK (character IS NULL OR character IN ('bot', 'dog', 'fish', 'lobster', 'man', 'witch', 'woman', 'worker')),
      system_prompt TEXT,
      model TEXT,
      enabled_tools TEXT,
      browser_backend TEXT,
      capabilities TEXT,
      memory TEXT,
      runtime TEXT NOT NULL DEFAULT 'peonbot' CHECK (runtime IN ('peonbot', 'openclaw')),
      config TEXT,
      auto_start_tasks INTEGER NOT NULL DEFAULT 1,
      execution_mode TEXT NOT NULL DEFAULT 'prompt',
      undeletable INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_by_name TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- Todos (work items in a project's todo list)
    CREATE TABLE IF NOT EXISTS todos (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      canonical_task_id TEXT,
      canonical_task_synced_at INTEGER,
      visibility TEXT NOT NULL DEFAULT 'private',
      is_published INTEGER NOT NULL DEFAULT 1, -- server todos are workspace-sourced ⇒ published by default (unlike is_archived/is_deleted which default 0)
      project_id TEXT NOT NULL,
      channel_id TEXT,
      title TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'planned', 'in_progress', 'needs_review', 'done', 'deployed', 'cancelled')),
      upvotes INTEGER NOT NULL DEFAULT 0,
      assigned_agent_id TEXT,
      job_id TEXT,
      created_by TEXT,
      created_by_name TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      completed_at INTEGER,
      is_archived INTEGER NOT NULL DEFAULT 0,
      is_deleted INTEGER NOT NULL DEFAULT 0,
      type TEXT NOT NULL DEFAULT 'regular',
      schedule TEXT,
      scheduled_at INTEGER,
      timezone TEXT
    );

    -- Applied admin SQL migrations (tracks files run from admin/migrations/)
    CREATE TABLE IF NOT EXISTS applied_migrations (
      filename TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL,
      applied_by TEXT,
      content_sha256 TEXT NOT NULL
    );

    -- Todo Upvotes (tracks who voted)
    CREATE TABLE IF NOT EXISTS todo_upvotes (
      todo_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (todo_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS canonical_task_execution_states (
      todo_id TEXT PRIMARY KEY,
      canonical_task_id TEXT NOT NULL,
      server_id TEXT NOT NULL,
      project_id TEXT NOT NULL DEFAULT '',
      channel_id TEXT,
      assigned_agent_id TEXT,
      job_id TEXT,
      git_branch TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_pinned INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- Todo Comments
    CREATE TABLE IF NOT EXISTS todo_comments (
      id TEXT PRIMARY KEY,
      todo_id TEXT NOT NULL,
      content TEXT NOT NULL,
      created_by TEXT,
      created_by_name TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS task_attachment_materializations (
      canonical_attachment_id TEXT PRIMARY KEY,
      local_filename TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'materializing',
      source_storage_key TEXT,
      mime_type TEXT,
      original_name TEXT,
      last_error TEXT,
      last_materialized_at INTEGER,
      updated_at INTEGER NOT NULL
    );

    -- Jobs (long-lived execution contexts)
    -- agent_id is nullable: QuickTask jobs carry their full agent config in
    -- the backing channel + forked workflow and do not reference a row in
    -- agent_entities.
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      agent_id TEXT,
      todo_id TEXT,
      name TEXT,
      status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'working', 'needs_help', 'running', 'queued', 'closing', 'completed', 'paused')),
      untrusted INTEGER NOT NULL DEFAULT 0,
      coder_launch_mode TEXT NOT NULL DEFAULT 'terminal' CHECK (coder_launch_mode IN ('chat', 'terminal')),
      coder_model TEXT,
      status_summary TEXT,
      objective TEXT,
      result TEXT,
      error TEXT,
      current_node TEXT,
      current_node_type TEXT,
      active_modality TEXT CHECK (active_modality IS NULL OR active_modality IN ('browser', 'terminal', 'ssh', 'files', 'chat')),
      execution_type TEXT CHECK (execution_type IS NULL OR execution_type IN ('local', 'ssh', 'cloud')),
      git_branch TEXT,
      git_worktree_path TEXT,
      preview_url TEXT,
      preview_port INTEGER,
      last_seen INTEGER,
      openclaw_port INTEGER,
      openclaw_pid INTEGER,
      next_check_at INTEGER,
      summary TEXT,
      config_snapshot TEXT,
      channel_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      closed_at INTEGER
    );

    -- Job Conversations
    CREATE TABLE IF NOT EXISTS job_conversations (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      title TEXT,
      created_at INTEGER NOT NULL
    );

    -- Job Messages
    CREATE TABLE IF NOT EXISTS job_messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
      content TEXT NOT NULL,
      metadata TEXT,
      created_at INTEGER NOT NULL
    );

    -- Job Compression State
    CREATE TABLE IF NOT EXISTS job_compression_state (
      job_id TEXT PRIMARY KEY,
      last_summarized_index INTEGER NOT NULL DEFAULT 0,
      last_masking_message_count INTEGER NOT NULL DEFAULT 0,
      total_compressions INTEGER NOT NULL DEFAULT 0
    );

    -- Server Logs
    CREATE TABLE IF NOT EXISTS server_logs (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      level TEXT NOT NULL,
      category TEXT NOT NULL,
      message TEXT NOT NULL,
      details TEXT,
      created_at INTEGER NOT NULL
    );

    -- Project Role Overrides
    CREATE TABLE IF NOT EXISTS project_role_overrides (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      role_id TEXT NOT NULL REFERENCES server_roles(id) ON DELETE CASCADE,
      allow TEXT NOT NULL,
      deny TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    -- Agent Workflows (canonical workflow definition per agent)
    CREATE TABLE IF NOT EXISTS agent_workflows (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL UNIQUE REFERENCES agent_entities(id) ON DELETE CASCADE,
      version INTEGER NOT NULL DEFAULT 1,
      definition TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- Job Workflows (per-job snapshot forked from agent_workflows)
    -- agent_id is nullable for QuickTask jobs that fork from
    -- buildDefaultWorkflow(template) without a master agent row.
    CREATE TABLE IF NOT EXISTS job_workflows (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id) ON DELETE CASCADE,
      agent_id TEXT,
      definition TEXT NOT NULL,
      forked_from_version INTEGER NOT NULL,
      forked_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- Workflow Runs (execution records)
    -- agent_id is nullable for runs whose job has no persistent agent.
    CREATE TABLE IF NOT EXISTS workflow_runs (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      agent_id TEXT,
      definition_snapshot TEXT NOT NULL,
      status TEXT NOT NULL,
      trigger_node_id TEXT NOT NULL,
      trigger_input TEXT,
      ctx TEXT NOT NULL DEFAULT '{}',
      resources TEXT NOT NULL DEFAULT '[]',
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      error TEXT
    );

    -- Workflow Run Steps (per-node execution records within a run)
    CREATE TABLE IF NOT EXISTS workflow_run_steps (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
      node_id TEXT NOT NULL,
      node_type TEXT NOT NULL,
      status TEXT NOT NULL,
      input TEXT,
      output TEXT,
      error TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      duration_ms INTEGER
    );

    -- Workflow Run Events (durable, ordered event log per run for replay/observability)
    CREATE TABLE IF NOT EXISTS workflow_run_events (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
      job_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      node_id TEXT,
      payload TEXT NOT NULL,
      occurred_at INTEGER NOT NULL,
      UNIQUE(run_id, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_wre_run        ON workflow_run_events (run_id, seq);
    CREATE INDEX IF NOT EXISTS idx_wre_channel    ON workflow_run_events (channel_id, occurred_at);
    CREATE INDEX IF NOT EXISTS idx_wre_node       ON workflow_run_events (run_id, node_id);

    -- Workflow Run Checkpoints (per-run cursor + ctx snapshot for crash recovery)
    -- Written by the engine at each node boundary (D2); swept on startup to
    -- fail-loud orphaned runs (D3). One row per run; evaporates with the run.
    CREATE TABLE IF NOT EXISTS workflow_run_checkpoints (
      run_id TEXT PRIMARY KEY REFERENCES workflow_runs(id) ON DELETE CASCADE,
      job_id TEXT NOT NULL,
      cursor_node_id TEXT NOT NULL,
      ctx_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- Agent Memory (cross-run, agent-scoped domain facts)
    CREATE TABLE IF NOT EXISTS agent_memory (
      agent_id TEXT NOT NULL,
      namespace TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      written_by_run_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (agent_id, namespace, key)
    );

    -- Operator Agents (one per channel; controls the workflow turn lifecycle for that channel)
    CREATE TABLE IF NOT EXISTS operator_agents (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL UNIQUE REFERENCES chat_channels(id) ON DELETE CASCADE,
      workflow_id TEXT NOT NULL,
      model TEXT NOT NULL,
      system_prompt TEXT,
      thinking_budget INTEGER NOT NULL DEFAULT 4096,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- Operator Turns (one row per user-initiated turn; lifecycle/phase/usage accounting)
    CREATE TABLE IF NOT EXISTS operator_turns (
      id TEXT PRIMARY KEY,
      operator_id TEXT NOT NULL REFERENCES operator_agents(id) ON DELETE CASCADE,
      channel_id TEXT NOT NULL,
      user_message_id TEXT NOT NULL,
      phase TEXT NOT NULL,
      status TEXT NOT NULL,
      plan_message_id TEXT,
      plan_id TEXT,
      active_goal_id TEXT,
      started_at INTEGER NOT NULL,
      ended_at INTEGER,
      tokens_in INTEGER,
      tokens_out INTEGER,
      thinking_tokens INTEGER,
      tool_call_count INTEGER DEFAULT 0,
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_ot_channel ON operator_turns (channel_id, started_at);

    -- Partial-unique enforces per-channel turn lock: at most one running turn per channel.
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ot_running_per_channel
      ON operator_turns (channel_id) WHERE status = 'running';

    -- Active Goals (one per channel; the current operator goal driving turn behavior)
    CREATE TABLE IF NOT EXISTS active_goals (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL UNIQUE REFERENCES chat_channels(id) ON DELETE CASCADE,
      goal TEXT NOT NULL,
      status TEXT NOT NULL,
      set_by_actor_kind TEXT NOT NULL,
      set_by_actor_id TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      last_updated_at INTEGER NOT NULL
    );

    -- Workflow Audit Log (M6 — append-only history of workflow patches)
    CREATE TABLE IF NOT EXISTS workflow_audit_log (
      id TEXT PRIMARY KEY,
      workflow_id TEXT NOT NULL,
      actor_kind TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      action TEXT NOT NULL,
      before_version INTEGER NOT NULL,
      after_version INTEGER NOT NULL,
      patch_json TEXT NOT NULL,
      inverse_patch_json TEXT NOT NULL,
      approval_id TEXT,
      occurred_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_wal_workflow ON workflow_audit_log (workflow_id, occurred_at);

    -- Operator Approvals (M6 — pending/resolved approval requests for workflow patches)
    CREATE TABLE IF NOT EXISTS operator_approvals (
      id TEXT PRIMARY KEY,
      turn_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      base_version INTEGER NOT NULL,
      patch_json TEXT NOT NULL,
      diff_summary TEXT NOT NULL,
      card_message_id TEXT NOT NULL,
      status TEXT NOT NULL,
      approved_by TEXT,
      created_at INTEGER NOT NULL,
      resolved_at INTEGER,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_oa_channel ON operator_approvals (channel_id, status);
    CREATE INDEX IF NOT EXISTS idx_oa_expires ON operator_approvals (status, expires_at);

    -- Operator User Questions (M8 — ask_user tool: blocking question cards)
    CREATE TABLE IF NOT EXISTS operator_user_questions (
      id TEXT PRIMARY KEY,
      turn_id TEXT NOT NULL REFERENCES operator_turns(id) ON DELETE CASCADE,
      channel_id TEXT NOT NULL,
      question TEXT NOT NULL,
      options_json TEXT,
      multiselect INTEGER NOT NULL DEFAULT 0,
      blocking INTEGER NOT NULL DEFAULT 1,
      card_message_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','answered','expired')),
      answer_json TEXT,
      created_at INTEGER NOT NULL,
      resolved_at INTEGER,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ouq_channel_status ON operator_user_questions (channel_id, status);
    CREATE INDEX IF NOT EXISTS idx_ouq_turn           ON operator_user_questions (turn_id);
    CREATE INDEX IF NOT EXISTS idx_ouq_expires        ON operator_user_questions (status, expires_at);

    -- Operator Plans (M8 — set_plan / update_plan_step: per-turn structured plan)
    CREATE TABLE IF NOT EXISTS operator_plans (
      id TEXT PRIMARY KEY,
      turn_id TEXT NOT NULL REFERENCES operator_turns(id) ON DELETE CASCADE,
      channel_id TEXT NOT NULL,
      goal TEXT NOT NULL,
      steps_json TEXT NOT NULL,
      message_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_op_channel ON operator_plans (channel_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_op_turn    ON operator_plans (turn_id);

    -- Operator Summaries (M8 — OperatorMemory compaction snapshots)
    CREATE TABLE IF NOT EXISTS operator_summaries (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      covers_until_seq INTEGER NOT NULL,
      summary_text TEXT NOT NULL,
      generated_at INTEGER NOT NULL,
      superseded_by TEXT,
      edited_by_user INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_os_channel        ON operator_summaries (channel_id, generated_at);
    CREATE INDEX IF NOT EXISTS idx_os_channel_active ON operator_summaries (channel_id, superseded_by);

    -- Per-user, per-project navbar tab layout ({ openTabs, activeTab } JSON).
    -- One row per (server, project, user); upserted on the unique key.
    CREATE TABLE IF NOT EXISTS project_tab_layouts (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      layout TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(server_id, project_id, user_id)
    );


    -- "Notify me when the preview slot is free" watches. One row per user:
    -- the contended resource is the workspace-wide worktree-preview capacity
    -- (PREVIEW_CONCURRENCY_CAP), not any one project, so a user has at most
    -- one pending watch. project_id/job_id are the context the watch was
    -- created from — they ride onto the notification as its deep-link target.
    -- Persisted (not in-memory) so a server restart — which tears every
    -- preview down and thereby frees the slot — still delivers the promise:
    -- pending watches fire on boot.
    -- The chat dock's per-user conversation (its default view).
    CREATE TABLE IF NOT EXISTS assistant_messages (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      metadata TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_assistant_messages_user
      ON assistant_messages(server_id, user_id, created_at);

    -- A chat turn's trace: every stream-json event an engine emitted while
    -- it worked (thinking, tool calls, results, text), one row per event,
    -- keyed by the turn and the order the service assigned. The reply message
    -- names its turn (metadata.assistant.turnId), so the room can load the
    -- trace behind any agent reply; the companion row in assistant_turns
    -- names the turn's channel and agent ONCE, and rows are pruned by age on
    -- boot (TurnTraceStore).
    CREATE TABLE IF NOT EXISTS assistant_turns (
      turn_id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_assistant_turns_channel
      ON assistant_turns(channel_id);
    CREATE TABLE IF NOT EXISTS assistant_turn_events (
      turn_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (turn_id, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_assistant_turn_events_channel
      ON assistant_turn_events(channel_id);

    -- What an agent chat is WAITING FOR: its triggers (an event — a job
    -- finishing, a task reaching a status, a PR merging, a deploy landing)
    -- and its schedules (an instant, or a cron inside an optional window).
    -- Either way a fire runs one UNATTENDED TURN in the owning chat, with
    -- the instruction column as what the agent is told. Schedules are
    -- mirrored to the cloud (workflow_cron_schedules) because this machine
    -- suspends when idle and only the BE can wake it in time; triggers are
    -- matched here, off the server's own event bus.
    CREATE TABLE IF NOT EXISTS chat_automations (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      channel_id TEXT NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      instruction TEXT NOT NULL,
      created_by TEXT,
      created_by_name TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      event TEXT,
      scope TEXT,
      match_rules TEXT,
      once INTEGER NOT NULL DEFAULT 1,
      cron TEXT,
      timezone TEXT,
      run_at INTEGER,
      starts_at INTEGER,
      ends_at INTEGER,
      last_fired_at INTEGER,
      fire_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_chat_automations_channel
      ON chat_automations(channel_id);
    -- The watcher's read on every bus event: the armed triggers of this
    -- server, by event.
    CREATE INDEX IF NOT EXISTS idx_chat_automations_event
      ON chat_automations(server_id, kind, enabled, event);

    -- The in-process scheduler's rows (edition/community/scheduler/LocalScheduler):
    -- every schedule an owner (agent workflow, job workflow, chat, project
    -- deploy) synced, with the instant it is next due. The same semantics as
    -- the cloud's workflow_cron_schedules, held here because there is no cloud.
    --   one_shot = 1: schedule/timezone/window are NULL; next_fire_at IS the
    --                 instant, and the claim that fires it disables the row.
    --   next_fire_at advances in the SAME statement that claims a fire, so a
    --   restart between claim and dispatch loses that fire, never repeats it.
    CREATE TABLE IF NOT EXISTS local_cron_schedules (
      id TEXT PRIMARY KEY,
      owner_kind TEXT NOT NULL CHECK (owner_kind IN ('agent', 'job', 'chat', 'project')),
      owner_id TEXT NOT NULL,
      trigger_node_id TEXT NOT NULL,
      workflow_version INTEGER NOT NULL,
      schedule TEXT,
      timezone TEXT,
      starts_at INTEGER,
      ends_at INTEGER,
      one_shot INTEGER NOT NULL DEFAULT 0,
      next_fire_at INTEGER NOT NULL,
      last_fired_at INTEGER,
      last_outcome TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      CHECK (one_shot = 1 OR schedule IS NOT NULL),
      UNIQUE (owner_kind, owner_id, trigger_node_id)
    );
    -- The scheduler's one read: what is due next among the armed rows.
    CREATE INDEX IF NOT EXISTS idx_local_cron_schedules_due
      ON local_cron_schedules(next_fire_at) WHERE enabled = 1;

    CREATE TABLE IF NOT EXISTS preview_slot_watches (
      user_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      job_id TEXT,
      user_name TEXT,
      created_at INTEGER NOT NULL
    );
  `);

  /**
   * Idempotent column adds for databases that predate a column.
   *
   * There is deliberately NO try/catch around these. The only condition the old
   * catch claimed to handle — "the table may not exist yet on a fresh db" — is
   * already handled precisely, and without suppressing anything, by the
   * emptiness check below: `PRAGMA table_info` on a missing table RETURNS AN
   * EMPTY ARRAY, it does not throw. So a catch could only ever swallow a
   * genuine ALTER failure (disk full, I/O error, a locked database, a
   * conflicting hand-added column).
   *
   * Swallowing that is worse than crashing. Each ALTER is its own committed
   * statement, so a failure part-way through leaves the schema HALF-migrated
   * while the drizzle schema keeps selecting every column: the server boots
   * "fine" and then throws `no such column` at some arbitrary later moment,
   * from a stack that says nothing about migrations. Failing the boot names the
   * real problem at the real time.
   */
  const addMissingColumns = (table: string, columns: Array<{ name: string; ddl: string }>): void => {
    const cols = sqlite.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    // Empty = the table does not exist; the CREATE TABLE above owns its columns.
    if (cols.length === 0) return;
    for (const col of columns) {
      if (!cols.some((c) => c.name === col.name)) {
        sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${col.ddl}`);
      }
    }
  };

  // Existing jobs must retain their historical PTY launch behavior; the DEFAULT
  // is deliberately terminal so adding the column cannot opt any row in.
  addMissingColumns('jobs', [
    { name: 'coder_launch_mode', ddl: "coder_launch_mode TEXT NOT NULL DEFAULT 'terminal' CHECK (coder_launch_mode IN ('chat', 'terminal'))" },
    // Null on every existing job: no model chosen, the coder's default.
    { name: 'coder_model', ddl: 'coder_model TEXT' },
  ]);

  // Which agent an agent chat runs on; null (every existing room) is "no
  // choice" — the server's default agent — so adding the column pins nothing.
  addMissingColumns('chat_channels', [
    { name: 'assistant_agent_id', ddl: 'assistant_agent_id TEXT' },
    // The engine's resumable conversation for the room (a claude session id
    // or codex thread id), set by the engine on its first turn there; null
    // (every existing room) means the next turn starts one.
    { name: 'assistant_session_id', ddl: 'assistant_session_id TEXT' },
  ]);

  // Migrations for existing databases (must run before server_id indexes)
  runMigrations(sqlite);

  // Create indexes that depend on server_id column AFTER migrations
  // (migrations may rename project_id -> server_id)
  // Note: agents table indexes are only created if agents table still exists
  // (removeAgentsShadowTable migration may have dropped it)
  const agentsStillExists = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agents'").all().length > 0;
  if (agentsStillExists) {
    sqlite.exec(`
      CREATE INDEX IF NOT EXISTS idx_agents_server_id ON agents(server_id);
      CREATE INDEX IF NOT EXISTS idx_agents_runtime ON agents(runtime);
      CREATE INDEX IF NOT EXISTS idx_agents_category_id ON agents(category_id);
    `);
  }
  sqlite.exec(`
    CREATE INDEX IF NOT EXISTS idx_agent_groups_server_id ON agent_groups(server_id);
    CREATE INDEX IF NOT EXISTS idx_categories_server_id ON categories(server_id);
    CREATE INDEX IF NOT EXISTS idx_server_settings_server_id ON server_settings(server_id);
    CREATE INDEX IF NOT EXISTS idx_chat_channels_server_id ON chat_channels(server_id);
    CREATE INDEX IF NOT EXISTS idx_chat_channels_category_id ON chat_channels(category_id);
    CREATE INDEX IF NOT EXISTS idx_chat_channel_messages_channel_id ON chat_channel_messages(channel_id);
    CREATE INDEX IF NOT EXISTS idx_chat_channel_messages_created_at ON chat_channel_messages(created_at);
    CREATE INDEX IF NOT EXISTS idx_server_roles_server_id ON server_roles(server_id);
    CREATE INDEX IF NOT EXISTS idx_user_roles_server_id ON user_roles(server_id);
    CREATE INDEX IF NOT EXISTS idx_user_roles_user_id ON user_roles(user_id);
    CREATE INDEX IF NOT EXISTS idx_user_roles_role_id ON user_roles(role_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_user_roles_unique ON user_roles(server_id, user_id, role_id);
    CREATE INDEX IF NOT EXISTS idx_pending_role_grants_role_id ON pending_role_grants(role_id);
    CREATE INDEX IF NOT EXISTS idx_channel_overrides_channel_id ON channel_role_overrides(channel_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_channel_overrides_unique ON channel_role_overrides(channel_id, role_id);
    CREATE INDEX IF NOT EXISTS idx_category_overrides_category_id ON category_role_overrides(category_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_category_overrides_unique ON category_role_overrides(category_id, role_id);
    CREATE INDEX IF NOT EXISTS idx_agent_overrides_agent_id ON agent_role_overrides(agent_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_overrides_unique ON agent_role_overrides(agent_id, role_id);
    CREATE INDEX IF NOT EXISTS idx_invite_links_server_id ON invite_links(server_id);
    CREATE INDEX IF NOT EXISTS idx_invite_links_code ON invite_links(code);

    -- Redesign indexes
    CREATE INDEX IF NOT EXISTS idx_projects_server_id ON projects(server_id);
    CREATE INDEX IF NOT EXISTS idx_agent_entities_server_id ON agent_entities(server_id);
    CREATE INDEX IF NOT EXISTS idx_todos_server_id ON todos(server_id);
    CREATE INDEX IF NOT EXISTS idx_todos_project_id ON todos(project_id);
    CREATE INDEX IF NOT EXISTS idx_todos_status ON todos(status);
    CREATE INDEX IF NOT EXISTS idx_todo_upvotes_todo_id ON todo_upvotes(todo_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_canonical_task_execution_states_canonical_task_id ON canonical_task_execution_states(canonical_task_id);
    CREATE INDEX IF NOT EXISTS idx_canonical_task_execution_states_server_id ON canonical_task_execution_states(server_id);
    CREATE INDEX IF NOT EXISTS idx_canonical_task_execution_states_channel_id ON canonical_task_execution_states(channel_id);
    CREATE INDEX IF NOT EXISTS idx_todo_comments_todo_id ON todo_comments(todo_id);
    CREATE INDEX IF NOT EXISTS idx_task_attachment_materializations_status ON task_attachment_materializations(status);
    CREATE INDEX IF NOT EXISTS idx_jobs_server_id ON jobs(server_id);
    CREATE INDEX IF NOT EXISTS idx_jobs_project_id ON jobs(project_id);
    CREATE INDEX IF NOT EXISTS idx_jobs_agent_id ON jobs(agent_id);
    CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
    -- The privacy checks look a job up by its channel on every permission check and WebSocket send, and by its
    -- branch per pull request listed (JobService.jobIdOfChannel / jobIdsOnGitBranch): a table scan each froze the
    -- server for up to a second at a time.
    CREATE INDEX IF NOT EXISTS idx_jobs_channel_id ON jobs(channel_id);
    CREATE INDEX IF NOT EXISTS idx_jobs_git_branch ON jobs(git_branch);
    CREATE INDEX IF NOT EXISTS idx_job_conversations_job_id ON job_conversations(job_id);
    CREATE INDEX IF NOT EXISTS idx_job_messages_conversation_id ON job_messages(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_project_overrides_project_id ON project_role_overrides(project_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_project_overrides_unique ON project_role_overrides(project_id, role_id);

    -- Typed channels indexes
    CREATE INDEX IF NOT EXISTS idx_chat_channels_project_id ON chat_channels(project_id);
    CREATE INDEX IF NOT EXISTS idx_chat_channels_type ON chat_channels(type);
    CREATE INDEX IF NOT EXISTS idx_todos_channel_id ON todos(channel_id);

    -- Workflow indexes
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_agent_started ON workflow_runs (agent_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_job_started ON workflow_runs (job_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_workflow_runs_active ON workflow_runs (status) WHERE status IN ('queued', 'running');
    CREATE INDEX IF NOT EXISTS idx_workflow_run_steps_run_started ON workflow_run_steps (run_id, started_at);

    -- /tests harness durable run history
    CREATE TABLE IF NOT EXISTS harness_runs (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      case_id TEXT NOT NULL,
      verdict TEXT NOT NULL,
      reasoning TEXT NOT NULL DEFAULT '',
      structural_ok INTEGER NOT NULL DEFAULT 0,
      expected_node_types TEXT NOT NULL DEFAULT '[]',
      actual_node_types TEXT NOT NULL DEFAULT '[]',
      questions_asked TEXT NOT NULL DEFAULT '[]',
      credentials_filled INTEGER NOT NULL DEFAULT 0,
      job_id TEXT NOT NULL DEFAULT '',
      channel_id TEXT NOT NULL DEFAULT '',
      final_graph TEXT,
      transcript TEXT,
      started_at INTEGER NOT NULL,
      finished_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_harness_runs_case ON harness_runs (case_id, finished_at DESC);
  `);

  // Run redesign data migration (categories→tanks, agent channels→agent entities)
  migrateToRedesign(sqlite);

  // Run typed channels data migration (create todo/browser channels for existing tanks)
  migrateToTypedChannels(sqlite);

  // One-time migration: revoke dangerous agent permissions from @everyone roles
  migrateRevokeAgentPermissions(sqlite);

  // Fix active_modality CHECK constraint to include 'chat' (was missing, causing DB errors)
  migrateActiveModalityChatConstraint(sqlite);

  // Rewrite legacy 'manual' trigger -> 'job-started' (the manual kind was removed from the protocol)
  migrateLegacyManualTrigger(sqlite);

  // Repoint projects whose startingFolder is the shared base dir (or NULL) to
  // their own per-project folder, so terminal tabs run from the project tree.
  migrateProjectStartingFolder(sqlite);

  // Rewrite deploy env `autoUpdateStatus: boolean` -> `onDeploySuccess` action.
  migrateDeployEnvOnDeploySuccess(sqlite);

  // Give tasks back the job a session close took from them.
  migrateRelinkClosedTaskJobs(sqlite);

  // Add preview_token_expiry column to server_settings
  const settingsColsForPreview = sqlite.pragma('table_info(server_settings)') as { name: string }[];
  if (settingsColsForPreview.length > 0 && !settingsColsForPreview.some(col => col.name === 'preview_token_expiry')) {
    console.log('[DB] Running migration: adding preview_token_expiry column to server_settings');
    sqlite.exec('ALTER TABLE server_settings ADD COLUMN preview_token_expiry INTEGER');
  }

  // Add preview_token_expiry column to chat_channels (per-channel preview token expiry)
  const channelCols = sqlite.pragma('table_info(chat_channels)') as { name: string }[];
  if (channelCols.length > 0 && !channelCols.some(col => col.name === 'preview_token_expiry')) {
    console.log('[DB] Running migration: adding preview_token_expiry column to chat_channels');
    sqlite.exec('ALTER TABLE chat_channels ADD COLUMN preview_token_expiry INTEGER');
  }

  // Add archived_at column to chat_channels (soft-delete for orphan standalone
  // chat channels). Idempotent — only adds it on older DBs that lack it.
  const channelColsForArchive = sqlite.pragma('table_info(chat_channels)') as { name: string }[];
  if (channelColsForArchive.length > 0 && !channelColsForArchive.some(col => col.name === 'archived_at')) {
    console.log('[DB] Running migration: adding archived_at column to chat_channels');
    sqlite.exec('ALTER TABLE chat_channels ADD COLUMN archived_at INTEGER');
  }

  // One-time data migration: archive orphan standalone chat channels (type='chat'
  // with no backing job). Runs after migrateToTypedChannels so channel types are
  // resolved, and after the archived_at column exists (added just above).
  migrateArchiveOrphanChatChannels(sqlite);

  // Add deployed_at column to canonical_task_execution_states (anchors the
  // auto-close-deployed-jobs timer). Idempotent — only added on older DBs.
  const execStateCols = sqlite.pragma('table_info(canonical_task_execution_states)') as { name: string }[];
  if (execStateCols.length > 0 && !execStateCols.some(col => col.name === 'deployed_at')) {
    console.log('[DB] Running migration: adding deployed_at column to canonical_task_execution_states');
    sqlite.exec('ALTER TABLE canonical_task_execution_states ADD COLUMN deployed_at INTEGER');
  }

  // CPU admission queue — owner-configurable CPU threshold that holds new job
  // starts in a FIFO queue. Idempotent; only added on older DBs.
  const ssColsForCpuQueue = sqlite.pragma('table_info(server_settings)') as { name: string }[];
  if (ssColsForCpuQueue.length > 0 && !ssColsForCpuQueue.some(col => col.name === 'cpu_queue_enabled')) {
    console.log('[DB] Running migration: adding cpu_queue_enabled column to server_settings');
    sqlite.exec('ALTER TABLE server_settings ADD COLUMN cpu_queue_enabled INTEGER NOT NULL DEFAULT 0');
  }
  if (ssColsForCpuQueue.length > 0 && !ssColsForCpuQueue.some(col => col.name === 'cpu_queue_threshold')) {
    console.log('[DB] Running migration: adding cpu_queue_threshold column to server_settings');
    sqlite.exec('ALTER TABLE server_settings ADD COLUMN cpu_queue_threshold INTEGER NOT NULL DEFAULT 70');
  }
  // Memory admission queue — owner-configurable memory threshold that holds new
  // job starts in a FIFO queue. Idempotent; only added on older DBs.
  if (ssColsForCpuQueue.length > 0 && !ssColsForCpuQueue.some(col => col.name === 'memory_queue_enabled')) {
    console.log('[DB] Running migration: adding memory_queue_enabled column to server_settings');
    sqlite.exec('ALTER TABLE server_settings ADD COLUMN memory_queue_enabled INTEGER NOT NULL DEFAULT 0');
  }
  if (ssColsForCpuQueue.length > 0 && !ssColsForCpuQueue.some(col => col.name === 'memory_queue_threshold')) {
    console.log('[DB] Running migration: adding memory_queue_threshold column to server_settings');
    sqlite.exec('ALTER TABLE server_settings ADD COLUMN memory_queue_threshold INTEGER NOT NULL DEFAULT 80');
  }
  // PR audit engine override — owner-settable choice of which engine finds a PR's
  // issues ('claude' | 'codex' | 'api'); null inherits the RUNHQ_AUDIT_ENGINE
  // default. Nullable, no default — absence means "inherit". Idempotent.
  if (ssColsForCpuQueue.length > 0 && !ssColsForCpuQueue.some(col => col.name === 'audit_engine')) {
    console.log('[DB] Running migration: adding audit_engine column to server_settings');
    sqlite.exec('ALTER TABLE server_settings ADD COLUMN audit_engine TEXT');
  }
  if (ssColsForCpuQueue.length > 0 && !ssColsForCpuQueue.some(col => col.name === 'audit_claude_model')) {
    console.log('[DB] Running migration: adding audit_claude_model column to server_settings');
    sqlite.exec('ALTER TABLE server_settings ADD COLUMN audit_claude_model TEXT');
  }
  if (ssColsForCpuQueue.length > 0 && !ssColsForCpuQueue.some(col => col.name === 'audit_claude_thinking_effort')) {
    console.log('[DB] Running migration: adding audit_claude_thinking_effort column to server_settings');
    sqlite.exec('ALTER TABLE server_settings ADD COLUMN audit_claude_thinking_effort TEXT');
  }
  if (ssColsForCpuQueue.length > 0 && !ssColsForCpuQueue.some(col => col.name === 'audit_codex_model')) {
    console.log('[DB] Running migration: adding audit_codex_model column to server_settings');
    sqlite.exec('ALTER TABLE server_settings ADD COLUMN audit_codex_model TEXT');
  }
  if (ssColsForCpuQueue.length > 0 && !ssColsForCpuQueue.some(col => col.name === 'audit_codex_thinking_effort')) {
    console.log('[DB] Running migration: adding audit_codex_thinking_effort column to server_settings');
    sqlite.exec('ALTER TABLE server_settings ADD COLUMN audit_codex_thinking_effort TEXT');
  }
  // Claude account pool auto-switch — on by default, at 99% of any plan limit.
  if (ssColsForCpuQueue.length > 0 && !ssColsForCpuQueue.some(col => col.name === 'claude_auto_switch')) {
    console.log('[DB] Running migration: adding claude_auto_switch column to server_settings');
    sqlite.exec('ALTER TABLE server_settings ADD COLUMN claude_auto_switch INTEGER NOT NULL DEFAULT 1');
  }
  if (ssColsForCpuQueue.length > 0 && !ssColsForCpuQueue.some(col => col.name === 'claude_auto_switch_threshold')) {
    console.log('[DB] Running migration: adding claude_auto_switch_threshold column to server_settings');
    sqlite.exec('ALTER TABLE server_settings ADD COLUMN claude_auto_switch_threshold INTEGER NOT NULL DEFAULT 99');
  }
  // queued_at anchors how long a job has waited in the admission queue.
  const jobColsForQueuedAt = sqlite.pragma('table_info(jobs)') as { name: string }[];
  if (jobColsForQueuedAt.length > 0 && !jobColsForQueuedAt.some(col => col.name === 'queued_at')) {
    console.log('[DB] Running migration: adding queued_at column to jobs');
    sqlite.exec('ALTER TABLE jobs ADD COLUMN queued_at INTEGER');
  }
  // queued_start carries the durable start descriptor for a job the admission
  // queue is holding, so a server restart can rebuild the start instead of
  // stranding the job (see JobAdmissionController.recoverQueuedJobs).
  if (jobColsForQueuedAt.length > 0 && !jobColsForQueuedAt.some(col => col.name === 'queued_start')) {
    console.log('[DB] Running migration: adding queued_start column to jobs');
    sqlite.exec('ALTER TABLE jobs ADD COLUMN queued_start TEXT');
  }
  // untrusted marks jobs driven by an untrusted (not member-written)
  // ticket, derived from isUntrustedTodoSource(todo.sourceType) at creation time.
  const jobColsForUntrusted = sqlite.pragma('table_info(jobs)') as { name: string }[];
  if (jobColsForUntrusted.length > 0 && !jobColsForUntrusted.some((c) => c.name === 'untrusted')) {
    console.log('[DB] Running migration: adding untrusted column to jobs');
    sqlite.exec('ALTER TABLE jobs ADD COLUMN untrusted INTEGER NOT NULL DEFAULT 0');
  }
  // A short-lived revision of this branch created preview_slot_watches with a
  // NOT NULL token column; the schema has since dropped it, and inserts that
  // omit it would fail on any database created by that revision. The rows are
  // just pending watches, so dropping the column in place is safe.
  const watchCols = sqlite.pragma('table_info(preview_slot_watches)') as { name: string }[];
  if (watchCols.some((c) => c.name === 'token')) {
    console.log('[DB] Running migration: dropping token column from preview_slot_watches');
    sqlite.exec('ALTER TABLE preview_slot_watches DROP COLUMN token');
  }
  // user_name lets the occupant see WHO is waiting, not just how many.
  if (watchCols.length > 0 && !watchCols.some((c) => c.name === 'user_name')) {
    console.log('[DB] Running migration: adding user_name column to preview_slot_watches');
    sqlite.exec('ALTER TABLE preview_slot_watches ADD COLUMN user_name TEXT');
  }
}

/**
 * Run migrations for existing databases
 */
function runMigrations(sqlite: Database.Database): void {
  // Note: table/column renames (box_*/workspace_*/project_* -> server_*) are handled
  // by renameOldTables() which runs BEFORE CREATE TABLE IF NOT EXISTS in createTables()

  // Legacy agents table migrations (skip if already dropped by removeAgentsShadowTable)
  const hasAgentsTable = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agents'").all().length > 0;
  if (hasAgentsTable) {
    // Check if character column exists
    const columns = sqlite.pragma('table_info(agents)') as { name: string }[];
    const hasCharacter = columns.some(col => col.name === 'character');

    if (!hasCharacter) {
      console.log('[DB] Running migration: adding character column to agents table');
      sqlite.exec(`ALTER TABLE agents ADD COLUMN character TEXT CHECK (character IS NULL OR character IN ('bot', 'dog', 'fish', 'lobster', 'man', 'witch', 'woman', 'worker'))`);
    } else {
      // Fix outdated CHECK constraint that only allowed 'worker' and 'man'
      const createSql = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='agents'").get() as { sql: string } | undefined;
      if (createSql?.sql && createSql.sql.includes("IN ('worker', 'man')") && !createSql.sql.includes("'bot'")) {
        console.log('[DB] Running migration: updating character CHECK constraint to include all character types');
        sqlite.exec('PRAGMA foreign_keys=OFF');
        sqlite.exec('BEGIN TRANSACTION');
        sqlite.exec('ALTER TABLE agents RENAME TO agents_old');
        const newCreateSql = createSql.sql.replace(
          "character IS NULL OR character IN ('worker', 'man')",
          "character IS NULL OR character IN ('bot', 'dog', 'fish', 'lobster', 'man', 'witch', 'woman', 'worker')"
        );
        sqlite.exec(newCreateSql);
        sqlite.exec('INSERT INTO agents SELECT * FROM agents_old');
        sqlite.exec('DROP TABLE agents_old');
        sqlite.exec('COMMIT');
        sqlite.exec('PRAGMA foreign_keys=ON');
        console.log('[DB] Character CHECK constraint updated successfully');
      }
    }
  }

  // Check if server_settings table exists (for existing databases)
  // Note: project_settings/workspace_settings already renamed to server_settings above
  const wsTable = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='server_settings'").all();
  const psTable = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='project_settings'").all();
  if (wsTable.length === 0 && psTable.length === 0) {
    console.log('[DB] Running migration: creating server_settings table');
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS server_settings (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL UNIQUE,
        default_system_prompt TEXT,
        enabled_tool_categories TEXT,
        browser_backend TEXT,
        browser_domain_rules TEXT,
        log_channel_id TEXT,
        default_pinned_chat INTEGER NOT NULL DEFAULT 0,
        default_task_use_worktree INTEGER NOT NULL DEFAULT 1,
        default_job_agent_id TEXT,
        audit_engine TEXT,
        audit_claude_model TEXT,
        audit_claude_thinking_effort TEXT,
        audit_codex_model TEXT,
        audit_codex_thinking_effort TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_server_settings_server_id ON server_settings(server_id);
    `);
  }

  // Check if browser_backend column exists in settings table
  // Handle both old (project_settings) and new (server_settings) table names
  const settingsTableName = psTable.length > 0 ? 'project_settings' : 'server_settings';
  const settingsColumns = sqlite.pragma(`table_info(${settingsTableName})`) as { name: string }[];
  const hasBrowserBackend = settingsColumns.some(col => col.name === 'browser_backend');

  if (!hasBrowserBackend && settingsColumns.length > 0) {
    console.log(`[DB] Running migration: adding browser_backend column to ${settingsTableName} table`);
    sqlite.exec(`ALTER TABLE ${settingsTableName} ADD COLUMN browser_backend TEXT`);
  }

  // Check if monitoring columns exist in agents table
  const agentColumns = sqlite.pragma('table_info(agents)') as { name: string }[];
  const hasMonitoringIntervalMs = agentColumns.some(col => col.name === 'monitoring_interval_ms');

  if (!hasMonitoringIntervalMs) {
    console.log('[DB] Running migration: adding monitoring columns to agents table');
    sqlite.exec(`ALTER TABLE agents ADD COLUMN monitoring_interval_ms INTEGER`);
    sqlite.exec(`ALTER TABLE agents ADD COLUMN monitoring_target TEXT CHECK (monitoring_target IS NULL OR monitoring_target IN ('browser', 'terminal', 'auto'))`);
    sqlite.exec(`ALTER TABLE agents ADD COLUMN next_check_at INTEGER`);
  }

  // Check if browser_domain_rules column exists in settings table
  const settingsColumnsUpdated = sqlite.pragma(`table_info(${settingsTableName})`) as { name: string }[];
  const hasBrowserDomainRules = settingsColumnsUpdated.some(col => col.name === 'browser_domain_rules');

  if (!hasBrowserDomainRules && settingsColumnsUpdated.length > 0) {
    console.log(`[DB] Running migration: adding browser_domain_rules column to ${settingsTableName} table`);
    sqlite.exec(`ALTER TABLE ${settingsTableName} ADD COLUMN browser_domain_rules TEXT`);
  }

  // Check if log_channel_id column exists in settings table
  const settingsColumnsForLog = sqlite.pragma(`table_info(${settingsTableName})`) as { name: string }[];
  const hasLogChannelId = settingsColumnsForLog.some(col => col.name === 'log_channel_id');
  if (!hasLogChannelId && settingsColumnsForLog.length > 0) {
    console.log(`[DB] Running migration: adding log_channel_id column to ${settingsTableName} table`);
    sqlite.exec(`ALTER TABLE ${settingsTableName} ADD COLUMN log_channel_id TEXT`);
  }

  // Add default_pinned_chat column to settings table — server-wide agent default
  // (replaces the per-agent agent_entities.pinned_chat field).
  const settingsColumnsForDefaultPinnedChat = sqlite.pragma(`table_info(${settingsTableName})`) as { name: string }[];
  const hasDefaultPinnedChat = settingsColumnsForDefaultPinnedChat.some(col => col.name === 'default_pinned_chat');
  if (!hasDefaultPinnedChat && settingsColumnsForDefaultPinnedChat.length > 0) {
    console.log(`[DB] Running migration: adding default_pinned_chat column to ${settingsTableName} table`);
    sqlite.prepare(`ALTER TABLE ${settingsTableName} ADD COLUMN default_pinned_chat INTEGER NOT NULL DEFAULT 0`).run();

    // One-time backfill: if any pre-existing agent had pinned_chat=1, seed the
    // server-level default to 1 so we preserve user intent across the migration.
    // Defensive: only run if the legacy column actually exists.
    const agentEntitiesCols = sqlite.pragma('table_info(agent_entities)') as { name: string }[];
    if (agentEntitiesCols.some(col => col.name === 'pinned_chat')) {
      const anyPinned = sqlite
        .prepare('SELECT 1 AS found FROM agent_entities WHERE pinned_chat = 1 LIMIT 1')
        .get() as { found: number } | undefined;
      if (anyPinned) {
        console.log(`[DB] Backfill: seeding ${settingsTableName}.default_pinned_chat = 1 from legacy agent_entities.pinned_chat`);
        sqlite.prepare(`UPDATE ${settingsTableName} SET default_pinned_chat = 1`).run();
      }
    }
  }

  // Add default_task_use_worktree column to settings table — server-wide default
  // for the "Run on an isolated branch" checkbox on new tasks. Defaults to 1 so
  // existing servers keep the behaviour they had before the setting existed.
  const settingsColumnsForDefaultTaskWorktree = sqlite.pragma(`table_info(${settingsTableName})`) as { name: string }[];
  if (settingsColumnsForDefaultTaskWorktree.length > 0
    && !settingsColumnsForDefaultTaskWorktree.some(col => col.name === 'default_task_use_worktree')) {
    console.log(`[DB] Running migration: adding default_task_use_worktree column to ${settingsTableName} table`);
    sqlite.prepare(`ALTER TABLE ${settingsTableName} ADD COLUMN default_task_use_worktree INTEGER NOT NULL DEFAULT 1`).run();
  }

  // Add default_job_agent_id column to settings table — the agent every job
  // runs on. NULL (every existing server) keeps the per-job agent picker.
  const settingsColumnsForDefaultJobAgent = sqlite.pragma(`table_info(${settingsTableName})`) as { name: string }[];
  if (settingsColumnsForDefaultJobAgent.length > 0
    && !settingsColumnsForDefaultJobAgent.some(col => col.name === 'default_job_agent_id')) {
    console.log(`[DB] Running migration: adding default_job_agent_id column to ${settingsTableName} table`);
    sqlite.prepare(`ALTER TABLE ${settingsTableName} ADD COLUMN default_job_agent_id TEXT`).run();
  }

  // Check if runtime column exists in agents table (OpenClaw integration)
  const agentColumnsForRuntime = sqlite.pragma('table_info(agents)') as { name: string }[];
  const hasRuntime = agentColumnsForRuntime.some(col => col.name === 'runtime');

  if (!hasRuntime) {
    console.log('[DB] Running migration: adding runtime columns to agents table for OpenClaw integration');
    sqlite.exec(`ALTER TABLE agents ADD COLUMN runtime TEXT NOT NULL DEFAULT 'peonbot' CHECK (runtime IN ('peonbot', 'openclaw'))`);
    sqlite.exec(`ALTER TABLE agents ADD COLUMN openclaw_port INTEGER`);
    sqlite.exec(`ALTER TABLE agents ADD COLUMN openclaw_pid INTEGER`);
  }

  // Check if chat_channels table exists
  const chatChannelsTable = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='chat_channels'").all();
  if (chatChannelsTable.length === 0) {
    console.log('[DB] Running migration: creating chat_channels and chat_channel_messages tables');
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS chat_channels (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        created_by TEXT,
        created_by_name TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chat_channel_messages (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL,
        user_name TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chat_channels_server_id ON chat_channels(server_id);
      CREATE INDEX IF NOT EXISTS idx_chat_channel_messages_channel_id ON chat_channel_messages(channel_id);
      CREATE INDEX IF NOT EXISTS idx_chat_channel_messages_created_at ON chat_channel_messages(created_at);
    `);
  }

  // Check if server_roles table exists
  const rolesTable = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='server_roles'").all();
  if (rolesTable.length === 0) {
    console.log('[DB] Running migration: creating roles and permissions tables');
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS server_roles (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        name TEXT NOT NULL,
        color TEXT,
        position INTEGER NOT NULL DEFAULT 0,
        permissions TEXT NOT NULL,
        is_everyone INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS user_roles (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role_id TEXT NOT NULL REFERENCES server_roles(id) ON DELETE CASCADE,
        assigned_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS channel_role_overrides (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
        role_id TEXT NOT NULL REFERENCES server_roles(id) ON DELETE CASCADE,
        allow TEXT NOT NULL,
        deny TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_server_roles_server_id ON server_roles(server_id);
      CREATE INDEX IF NOT EXISTS idx_user_roles_server_id ON user_roles(server_id);
      CREATE INDEX IF NOT EXISTS idx_user_roles_user_id ON user_roles(user_id);
      CREATE INDEX IF NOT EXISTS idx_user_roles_role_id ON user_roles(role_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_user_roles_unique ON user_roles(server_id, user_id, role_id);
      CREATE INDEX IF NOT EXISTS idx_channel_overrides_channel_id ON channel_role_overrides(channel_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_channel_overrides_unique ON channel_role_overrides(channel_id, role_id);
    `);
  }

  // Add is_private column to chat_channels if missing
  const chatChannelCols = sqlite.pragma('table_info(chat_channels)') as { name: string }[];
  if (chatChannelCols.some(col => col.name === 'id') && !chatChannelCols.some(col => col.name === 'is_private')) {
    console.log('[DB] Running migration: adding is_private to chat_channels');
    sqlite.exec('ALTER TABLE chat_channels ADD COLUMN is_private INTEGER NOT NULL DEFAULT 0');
  }

  // Migration: Add category_id and sort_order to agents if missing
  const agentColsForCategory = sqlite.pragma('table_info(agents)') as { name: string }[];
  if (!agentColsForCategory.some(col => col.name === 'category_id')) {
    console.log('[DB] Running migration: adding category_id and sort_order columns to agents');
    sqlite.exec('ALTER TABLE agents ADD COLUMN category_id TEXT');
    sqlite.exec('ALTER TABLE agents ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0');
  }

  // Migration: Add category_id and sort_order to chat_channels if missing
  const chatChannelColsForCategory = sqlite.pragma('table_info(chat_channels)') as { name: string }[];
  if (!chatChannelColsForCategory.some(col => col.name === 'category_id')) {
    console.log('[DB] Running migration: adding category_id and sort_order columns to chat_channels');
    sqlite.exec('ALTER TABLE chat_channels ADD COLUMN category_id TEXT');
    sqlite.exec('ALTER TABLE chat_channels ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0');
  }

  // Migration: Add sort_order column to jobs if missing
  const jobColsForSort = sqlite.pragma('table_info(jobs)') as { name: string }[];
  if (jobColsForSort.length > 0 && !jobColsForSort.some(col => col.name === 'sort_order')) {
    console.log('[DB] Running migration: adding sort_order column to jobs');
    sqlite.exec('ALTER TABLE jobs ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0');
  }

  // Migration: Add archived_at column to jobs (auto-archive feature)
  const jobColsForArchived = sqlite.pragma('table_info(jobs)') as { name: string }[];
  if (jobColsForArchived.length > 0 && !jobColsForArchived.some(col => col.name === 'archived_at')) {
    console.log('[DB] Running migration: adding archived_at column to jobs');
    sqlite.exec('ALTER TABLE jobs ADD COLUMN archived_at INTEGER');
  }

  // Migration: Add archive_reason column to jobs. Records WHY a job was
  // archived (JSON `JobArchiveReason`); rows archived before this column
  // existed keep a null reason and read as "archived before RunHQ recorded why".
  const jobColsForArchiveReason = sqlite.pragma('table_info(jobs)') as { name: string }[];
  if (jobColsForArchiveReason.length > 0 && !jobColsForArchiveReason.some(col => col.name === 'archive_reason')) {
    console.log('[DB] Running migration: adding archive_reason column to jobs');
    sqlite.exec('ALTER TABLE jobs ADD COLUMN archive_reason TEXT');
  }

  // Migration: Add unarchived_at column to jobs. Records when a job last came
  // back from the archive, so an automatic sweep cannot re-apply a verdict the
  // user (or the task going back to work) has already overruled. Nullable;
  // existing rows stay null ("never un-archived").
  const jobColsForUnarchived = sqlite.pragma('table_info(jobs)') as { name: string }[];
  if (jobColsForUnarchived.length > 0 && !jobColsForUnarchived.some(col => col.name === 'unarchived_at')) {
    console.log('[DB] Running migration: adding unarchived_at column to jobs');
    sqlite.exec('ALTER TABLE jobs ADD COLUMN unarchived_at INTEGER');
  }

  // Migration: Add kept_at column to jobs. Set when a person un-archives a job,
  // which exempts it from automatic archives until a person archives it again.
  // Nullable; existing rows stay null (no keep).
  const jobColsForKept = sqlite.pragma('table_info(jobs)') as { name: string }[];
  if (jobColsForKept.length > 0 && !jobColsForKept.some(col => col.name === 'kept_at')) {
    console.log('[DB] Running migration: adding kept_at column to jobs');
    sqlite.exec('ALTER TABLE jobs ADD COLUMN kept_at INTEGER');
  }

  // Migration: Add ended_at column to jobs. Set when a person ends the job's
  // session, so no automatic follow-up reopens it. Nullable; existing rows stay
  // null — a job ended before this existed reads as merely completed.
  const jobColsForEnded = sqlite.pragma('table_info(jobs)') as { name: string }[];
  if (jobColsForEnded.length > 0 && !jobColsForEnded.some(col => col.name === 'ended_at')) {
    console.log('[DB] Running migration: adding ended_at column to jobs');
    sqlite.exec('ALTER TABLE jobs ADD COLUMN ended_at INTEGER');
  }

  // Migration: Add ready_head_sha column to jobs — the commit the coder last
  // declared ready (see schema). Nullable; existing rows stay null (no
  // declaration recorded, so auto-merge reads their status as before).
  const jobColsForReadyHead = sqlite.pragma('table_info(jobs)') as { name: string }[];
  if (jobColsForReadyHead.length > 0 && !jobColsForReadyHead.some(col => col.name === 'ready_head_sha')) {
    console.log('[DB] Running migration: adding ready_head_sha column to jobs');
    sqlite.exec('ALTER TABLE jobs ADD COLUMN ready_head_sha TEXT');
  }

  // Migration: Add pinned_at column to jobs. A pinned job is exempt from every
  // automatic removal (deployed-jobs reaper, post-deploy fully-merged close).
  // Nullable; existing rows stay null (unpinned).
  const jobColsForPinned = sqlite.pragma('table_info(jobs)') as { name: string }[];
  if (jobColsForPinned.length > 0 && !jobColsForPinned.some(col => col.name === 'pinned_at')) {
    console.log('[DB] Running migration: adding pinned_at column to jobs');
    sqlite.exec('ALTER TABLE jobs ADD COLUMN pinned_at INTEGER');
  }

  // Migration: Add reopened_from column to jobs. Holds the JSON
  // `ShippedReopenMarker` written when a resumed round knocks its ticket out of
  // a shipping status, so the status can be put back if the round evaporates
  // (see services/resumedRoundTicketSync.ts). Nullable; existing rows stay null
  // ("no reopen outstanding"), which is what every job holds almost all of the
  // time anyway.
  const jobColsForReopenedFrom = sqlite.pragma('table_info(jobs)') as { name: string }[];
  if (jobColsForReopenedFrom.length > 0 && !jobColsForReopenedFrom.some(col => col.name === 'reopened_from')) {
    console.log('[DB] Running migration: adding reopened_from column to jobs');
    sqlite.exec('ALTER TABLE jobs ADD COLUMN reopened_from TEXT');
  }

  // Migration: Add owner_user_id column to jobs (group-jobs-by-owner). Nullable;
  // existing rows stay null and group under "System". Rename-aware: earlier builds
  // briefly named this column `created_by_user_id` then `assigned_by_user_id`, so
  // carry whichever exists forward instead of dropping its data.
  const jobColsForOwner = sqlite.pragma('table_info(jobs)') as { name: string }[];
  if (jobColsForOwner.length > 0 && !jobColsForOwner.some(col => col.name === 'owner_user_id')) {
    const legacyOwnerCol = ['assigned_by_user_id', 'created_by_user_id']
      .find(name => jobColsForOwner.some(col => col.name === name));
    if (legacyOwnerCol) {
      console.log(`[DB] Running migration: renaming jobs.${legacyOwnerCol} -> owner_user_id`);
      sqlite.exec(`ALTER TABLE jobs RENAME COLUMN ${legacyOwnerCol} TO owner_user_id`);
    } else {
      console.log('[DB] Running migration: adding owner_user_id column to jobs');
      sqlite.exec('ALTER TABLE jobs ADD COLUMN owner_user_id TEXT');
    }
  }

  // Migration: Add started_by_user_id column to jobs — who triggered the job,
  // shown in the job header. Unlike owner_user_id it never changes after
  // creation. Not backfilled from owner_user_id: an owner may have been
  // reassigned since, so it is not evidence of who started the job; existing
  // rows stay null ("unknown") rather than name the wrong person.
  const jobColsForStartedBy = sqlite.pragma('table_info(jobs)') as { name: string }[];
  if (jobColsForStartedBy.length > 0 && !jobColsForStartedBy.some(col => col.name === 'started_by_user_id')) {
    console.log('[DB] Running migration: adding started_by_user_id column to jobs');
    sqlite.exec('ALTER TABLE jobs ADD COLUMN started_by_user_id TEXT');
  }

  // Migration: Add started_by_widget_user_{id,name} columns to jobs — the
  // widget user (not a member) who started the job, whom the Jobs list groups
  // it under and the job header names. Existing rows stay null: who filed a
  // ticket is not necessarily who started its job, so nothing is backfilled.
  const jobColsForWidgetStarter = sqlite.pragma('table_info(jobs)') as { name: string }[];
  for (const col of ['started_by_widget_user_id', 'started_by_widget_user_name']) {
    if (jobColsForWidgetStarter.length > 0 && !jobColsForWidgetStarter.some(c => c.name === col)) {
      console.log(`[DB] Running migration: adding ${col} column to jobs`);
      sqlite.exec(`ALTER TABLE jobs ADD COLUMN ${col} TEXT`);
    }
  }

  // Migration: Add origin column to jobs — the tool that started the job
  // (Evolve, Analytics, Settings › SDK…), which the Jobs list marks with that
  // tool's icon. Existing rows stay null: nothing recorded which of them a
  // tool started, and guessing from names would mark a person's job wrongly.
  const jobColsForOrigin = sqlite.pragma('table_info(jobs)') as { name: string }[];
  if (jobColsForOrigin.length > 0 && !jobColsForOrigin.some(col => col.name === 'origin')) {
    console.log('[DB] Running migration: adding origin column to jobs');
    sqlite.exec('ALTER TABLE jobs ADD COLUMN origin TEXT');
  }

  // Migration: Add sort_order column to projects if missing
  const projectColsForSort = sqlite.pragma('table_info(projects)') as { name: string }[];
  if (projectColsForSort.length > 0 && !projectColsForSort.some(col => col.name === 'sort_order')) {
    console.log('[DB] Running migration: adding sort_order column to projects');
    sqlite.exec('ALTER TABLE projects ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0');
  }

  // Migration: Add auto_archive_jobs column to projects (jobs auto-archive
  // policy moved from per-channel todo_config to project level), then backfill
  // each project's policy from its todo channels' existing configs.
  const projectColsForAutoArchive = sqlite.pragma('table_info(projects)') as { name: string }[];
  if (projectColsForAutoArchive.length > 0 && !projectColsForAutoArchive.some(col => col.name === 'auto_archive_jobs')) {
    console.log('[DB] Running migration: adding auto_archive_jobs column to projects');
    sqlite.exec('ALTER TABLE projects ADD COLUMN auto_archive_jobs TEXT');
    try {
      // Backfill: carry each project's per-channel auto-archive config up to the
      // project. Prefer an enabled config; on ties, the most-recently-updated
      // channel wins. Channels reference their project via project_id (legacy
      // rows used category_id). On a fresh DB chat_channels has no todo_config
      // column yet (a later migration in this run adds it) — and therefore no
      // per-channel config to carry over.
      const chatColsForArchive = sqlite.pragma('table_info(chat_channels)') as { name: string }[];
      const archiveRows = !chatColsForArchive.some(col => col.name === 'todo_config') ? [] : sqlite.prepare(
        `SELECT COALESCE(project_id, category_id) AS project_id, todo_config, updated_at
           FROM chat_channels
          WHERE type = 'todo'
            AND COALESCE(project_id, category_id) IS NOT NULL
            AND todo_config IS NOT NULL`,
      ).all() as { project_id: string; todo_config: string; updated_at: number | null }[];

      const best = new Map<string, { cfg: unknown; enabled: boolean; updatedAt: number }>();
      for (const r of archiveRows) {
        let cfg: { enabled?: boolean } | undefined;
        try { cfg = JSON.parse(r.todo_config)?.autoArchiveJobs; } catch { continue; }
        if (!cfg) continue;
        const enabled = !!cfg.enabled;
        const updatedAt = r.updated_at ?? 0;
        const cur = best.get(r.project_id);
        const better =
          !cur ||
          (enabled && !cur.enabled) ||
          (enabled === cur.enabled && updatedAt > cur.updatedAt);
        if (better) best.set(r.project_id, { cfg, enabled, updatedAt });
      }

      const upd = sqlite.prepare('UPDATE projects SET auto_archive_jobs = ? WHERE id = ? AND auto_archive_jobs IS NULL');
      let backfilled = 0;
      for (const [projectId, { cfg }] of best) {
        const res = upd.run(JSON.stringify(cfg), projectId);
        backfilled += res.changes;
      }
      if (backfilled > 0) console.log(`[DB] Backfilled auto_archive_jobs for ${backfilled} project(s)`);
    } catch (err) {
      console.warn('[DB] auto_archive_jobs backfill skipped:', err instanceof Error ? err.message : String(err));
    }
  }

  // Migration: Add preview_url to chat_channels if missing
  const chatColsPreview = sqlite.pragma('table_info(chat_channels)') as { name: string }[];
  if (!chatColsPreview.some(col => col.name === 'preview_url')) {
    console.log('[DB] Running migration: adding preview_url to chat_channels');
    sqlite.exec('ALTER TABLE chat_channels ADD COLUMN preview_url TEXT');
  }

  // Migration: Add enabled_features to chat_channels if missing
  const chatColsFeatures = sqlite.pragma('table_info(chat_channels)') as { name: string }[];
  if (!chatColsFeatures.some(col => col.name === 'enabled_features')) {
    console.log('[DB] Running migration: adding enabled_features to chat_channels');
    sqlite.exec('ALTER TABLE chat_channels ADD COLUMN enabled_features TEXT');
  }

  // Migration: Copy agent_groups to categories table if categories is empty
  const categoriesTable = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='categories'").all();
  if (categoriesTable.length > 0) {
    const categoryCount = sqlite.prepare('SELECT COUNT(*) as cnt FROM categories').get() as { cnt: number };
    const groupCount = sqlite.prepare('SELECT COUNT(*) as cnt FROM agent_groups').get() as { cnt: number };
    if (categoryCount.cnt === 0 && groupCount.cnt > 0) {
      console.log('[DB] Running migration: copying agent_groups to categories');
      sqlite.exec('INSERT INTO categories (id, server_id, name, sort_order, created_at) SELECT id, server_id, name, sort_order, created_at FROM agent_groups');
      // Copy group_id to category_id for agents that had groups
      sqlite.exec('UPDATE agents SET category_id = group_id WHERE group_id IS NOT NULL AND category_id IS NULL');
    }

    // Auto-migrate: For each server with agents/channels but no categories, create a "General" category
    const serversWithItems = sqlite.prepare(`
      SELECT DISTINCT server_id FROM (
        SELECT server_id FROM agents WHERE category_id IS NULL
        UNION
        SELECT server_id FROM chat_channels WHERE category_id IS NULL AND NOT (is_private = 1 AND enabled_features LIKE '%agent%')
      )
    `).all() as { server_id: string }[];

    for (const { server_id } of serversWithItems) {
      // Check if this server already has categories
      const existingCats = sqlite.prepare('SELECT id FROM categories WHERE server_id = ?').all(server_id) as { id: string }[];
      let defaultCategoryId: string;
      if (existingCats.length === 0) {
        // Create a "General" category
        defaultCategoryId = 'cat_' + randomBytes(12).toString('base64url');
        const now = Date.now();
        sqlite.prepare('INSERT INTO categories (id, server_id, name, sort_order, created_at) VALUES (?, ?, ?, ?, ?)').run(
          defaultCategoryId, server_id, 'General', 0, Math.floor(now / 1000)
        );
        console.log(`[DB] Created "General" category for server ${server_id}`);
      } else {
        defaultCategoryId = existingCats[0].id;
      }
      // Assign uncategorized agents and channels to this category
      // Exclude session/job-backing channels — they should remain uncategorized
      sqlite.prepare('UPDATE agents SET category_id = ? WHERE server_id = ? AND category_id IS NULL').run(defaultCategoryId, server_id);
      // Check which table exists for the exclusion subquery
      const jobTableForExclude = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='jobs'").all().length > 0 ? 'jobs' : 'sessions';
      sqlite.prepare(`
        UPDATE chat_channels
        SET category_id = ?
        WHERE server_id = ?
          AND category_id IS NULL
          AND NOT (is_private = 1 AND enabled_features LIKE '%agent%')
          AND id NOT IN (SELECT channel_id FROM ${jobTableForExclude} WHERE channel_id IS NOT NULL)
      `).run(defaultCategoryId, server_id);
    }
  }

  // Check if agent_compression_state table exists
  const compressionStateTable = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agent_compression_state'").all();
  if (compressionStateTable.length === 0) {
    console.log('[DB] Running migration: creating agent_compression_state table');
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS agent_compression_state (
        agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
        last_summarized_index INTEGER NOT NULL DEFAULT 0,
        last_masking_message_count INTEGER NOT NULL DEFAULT 0,
        total_compressions INTEGER NOT NULL DEFAULT 0,
        last_compression_at INTEGER,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  // =========================================================================
  // Channel Unification Migration: merge agents into chat_channels
  // =========================================================================

  // Add agent_config and updated_at columns to chat_channels if missing
  const chatChannelColsUnify = sqlite.pragma('table_info(chat_channels)') as { name: string }[];
  if (!chatChannelColsUnify.some(col => col.name === 'agent_config')) {
    console.log('[DB] Running migration: adding agent_config column to chat_channels');
    sqlite.exec('ALTER TABLE chat_channels ADD COLUMN agent_config TEXT');
  }
  if (!chatChannelColsUnify.some(col => col.name === 'updated_at')) {
    console.log('[DB] Running migration: adding updated_at column to chat_channels');
    sqlite.exec('ALTER TABLE chat_channels ADD COLUMN updated_at INTEGER');
  }
  if (!chatChannelColsUnify.some(col => col.name === 'todo_config')) {
    console.log('[DB] Running migration: adding todo_config column to chat_channels');
    sqlite.prepare('ALTER TABLE chat_channels ADD COLUMN todo_config TEXT').run();
  }

  // Create agent_runtime table
  const agentRuntimeTable = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agent_runtime'").all();
  if (agentRuntimeTable.length === 0) {
    console.log('[DB] Running migration: creating agent_runtime table');
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS agent_runtime (
        channel_id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'idle',
        objective TEXT,
        result TEXT,
        error TEXT,
        current_node TEXT,
        current_node_type TEXT,
        active_modality TEXT,
        execution_type TEXT,
        capabilities TEXT,
        last_seen INTEGER,
        openclaw_port INTEGER,
        openclaw_pid INTEGER,
        next_check_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_runtime_status ON agent_runtime(status);
    `);
  }

  // Migrate agent rows into chat_channels (if agents table exists and has rows not yet migrated)
  const agentsTableExists = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agents'").all();
  if (agentsTableExists.length > 0) {
    const unmigratedAgents = sqlite.prepare(`
      SELECT id FROM agents WHERE id NOT IN (SELECT id FROM chat_channels)
    `).all() as { id: string }[];

    if (unmigratedAgents.length > 0) {
      console.log(`[DB] Running migration: copying ${unmigratedAgents.length} agent(s) into chat_channels`);

      // Disable FK checks during migration
      sqlite.exec('PRAGMA foreign_keys=OFF');

      sqlite.exec(`
        INSERT INTO chat_channels (id, server_id, name, description, enabled_features, is_private, category_id, sort_order, created_by, created_at, updated_at, agent_config)
        SELECT id, server_id, name, NULL, '["agent"]', 0, category_id, sort_order, created_by, created_at, updated_at,
          json_object(
            'systemPrompt', system_prompt,
            'model', model,
            'character', character,
            'runtime', COALESCE(runtime, 'peonbot'),
            'config', config,
            'undeletable', CASE WHEN undeletable = 1 THEN json('true') ELSE json('false') END,
            'monitoringIntervalMs', monitoring_interval_ms,
            'monitoringTarget', monitoring_target
          )
        FROM agents WHERE id NOT IN (SELECT id FROM chat_channels)
      `);

      // Migrate agent runtime state
      sqlite.exec(`
        INSERT OR IGNORE INTO agent_runtime (channel_id, status, objective, result, error,
          current_node, current_node_type, active_modality, execution_type,
          capabilities, last_seen, openclaw_port, openclaw_pid, next_check_at, updated_at)
        SELECT id, status, objective, result, error,
          current_node, current_node_type, active_modality, execution_type,
          capabilities, last_seen, openclaw_port, openclaw_pid, next_check_at, updated_at
        FROM agents WHERE id NOT IN (SELECT channel_id FROM agent_runtime)
      `);

      // Migrate agent_role_overrides into channel_role_overrides
      sqlite.exec(`
        INSERT OR IGNORE INTO channel_role_overrides (id, channel_id, role_id, allow, deny, created_at)
        SELECT id, agent_id, role_id, allow, deny, created_at
        FROM agent_role_overrides
        WHERE agent_id NOT IN (
          SELECT channel_id FROM channel_role_overrides WHERE role_id = agent_role_overrides.role_id
        )
      `);

      sqlite.exec('PRAGMA foreign_keys=ON');
      console.log(`[DB] Migration complete: ${unmigratedAgents.length} agent(s) migrated to channels`);
    }
  }

  // Set updated_at for existing chat_channels that had NULL
  sqlite.exec('UPDATE chat_channels SET updated_at = created_at WHERE updated_at IS NULL');

  // Check if invite_links table exists
  const inviteLinksTable = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='invite_links'").all();
  if (inviteLinksTable.length === 0) {
    console.log('[DB] Running migration: creating invite_links table');
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS invite_links (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        code TEXT NOT NULL UNIQUE,
        created_by TEXT,
        expires_at INTEGER NOT NULL,
        max_uses INTEGER,
        uses INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_invite_links_server_id ON invite_links(server_id);
      CREATE INDEX IF NOT EXISTS idx_invite_links_code ON invite_links(code);
    `);
  }

  // (workspace/project -> server rename migrations moved to top of runMigrations)

  // =========================================================================
  // Control-Room M3 — messages.seq column + index
  // =========================================================================
  // Add seq column to messages — used to give every conversation message a
  // monotonic per-conversation order independent of the createdAt clock.
  // Idempotent: skips if the column already exists. Index supports
  // `ORDER BY seq` lookups cheaply.
  const messagesCols = sqlite.pragma('table_info(messages)') as { name: string }[];
  const hasSeq = messagesCols.some(c => c.name === 'seq');
  if (!hasSeq) {
    console.log('[DB] Running migration: adding seq column to messages');
    sqlite.exec('ALTER TABLE messages ADD COLUMN seq INTEGER');
  }
  sqlite.exec('CREATE INDEX IF NOT EXISTS idx_messages_conv_seq ON messages (conversation_id, seq)');

  // =========================================================================
  // M8 Cooperation: add pending_tool_use_id to operator_turns.
  // Set when phase = 'awaiting_user' (e.g. blocking ask_user) so the resume
  // path knows which tool_use_id to satisfy with a tool_result. Cleared on
  // resume. Idempotent: skips if the column already exists.
  // =========================================================================
  const opTurnsCols = sqlite.pragma('table_info(operator_turns)') as { name: string }[];
  if (opTurnsCols.length > 0 && !opTurnsCols.some(c => c.name === 'pending_tool_use_id')) {
    console.log('[DB] Running migration: adding pending_tool_use_id column to operator_turns');
    sqlite.exec('ALTER TABLE operator_turns ADD COLUMN pending_tool_use_id TEXT');
  }

  // =========================================================================
  // M8 Cooperation: add plan_id to operator_turns.
  // Set by `set_plan` to the id of the operator_plans row pinned for the turn
  // (one plan per turn). `update_plan_step` reads it as a turn-scope guard so
  // the model can't mutate a plan from a different turn. Idempotent.
  // =========================================================================
  if (opTurnsCols.length > 0 && !opTurnsCols.some(c => c.name === 'plan_id')) {
    console.log('[DB] Running migration: adding plan_id column to operator_turns');
    sqlite.exec('ALTER TABLE operator_turns ADD COLUMN plan_id TEXT');
  }

  // =========================================================================
  // Group Chat Agents Migration
  // =========================================================================

  // Add status_summary and summary columns to agent_runtime
  const agentRuntimeCols = sqlite.pragma('table_info(agent_runtime)') as { name: string }[];
  if (agentRuntimeCols.length > 0 && !agentRuntimeCols.some(col => col.name === 'summary')) {
    console.log('[DB] Running migration: adding summary column to agent_runtime');
    sqlite.exec('ALTER TABLE agent_runtime ADD COLUMN summary TEXT');
  }
  if (agentRuntimeCols.length > 0 && !agentRuntimeCols.some(col => col.name === 'status_summary')) {
    console.log('[DB] Running migration: adding status_summary column to agent_runtime');
    sqlite.exec('ALTER TABLE agent_runtime ADD COLUMN status_summary TEXT');
  }

  // Add agent_channel_id and attachments columns to chat_channel_messages
  const chatMsgCols = sqlite.pragma('table_info(chat_channel_messages)') as { name: string }[];
  if (chatMsgCols.length > 0 && !chatMsgCols.some(col => col.name === 'agent_channel_id')) {
    console.log('[DB] Running migration: adding agent_channel_id to chat_channel_messages');
    sqlite.exec('ALTER TABLE chat_channel_messages ADD COLUMN agent_channel_id TEXT');
  }
  if (chatMsgCols.length > 0 && !chatMsgCols.some(col => col.name === 'attachments')) {
    console.log('[DB] Running migration: adding attachments to chat_channel_messages');
    sqlite.exec('ALTER TABLE chat_channel_messages ADD COLUMN attachments TEXT');
  }
  if (chatMsgCols.length > 0 && !chatMsgCols.some(col => col.name === 'metadata')) {
    console.log('[DB] Running migration: adding metadata to chat_channel_messages');
    sqlite.exec('ALTER TABLE chat_channel_messages ADD COLUMN metadata TEXT');
  }
  if (chatMsgCols.length > 0 && !chatMsgCols.some(col => col.name === 'edited_at')) {
    console.log('[DB] Running migration: adding edited_at to chat_channel_messages');
    sqlite.exec('ALTER TABLE chat_channel_messages ADD COLUMN edited_at INTEGER');
  }
  if (chatMsgCols.length > 0 && !chatMsgCols.some(col => col.name === 'deleted')) {
    console.log('[DB] Running migration: adding deleted to chat_channel_messages');
    sqlite.exec('ALTER TABLE chat_channel_messages ADD COLUMN deleted INTEGER');
  }

  // Create channel_agents junction table
  const channelAgentsTable = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='channel_agents'").all();
  if (channelAgentsTable.length === 0) {
    console.log('[DB] Running migration: creating channel_agents junction table');
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS channel_agents (
        channel_id TEXT NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
        agent_channel_id TEXT NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
        joined_at INTEGER NOT NULL,
        PRIMARY KEY (channel_id, agent_channel_id)
      );
      CREATE INDEX IF NOT EXISTS idx_channel_agents_channel ON channel_agents(channel_id);
      CREATE INDEX IF NOT EXISTS idx_channel_agents_agent ON channel_agents(agent_channel_id);
    `);
  }

  // Add channel_id to sessions/jobs (backing channel for modality/chat)
  // Check both old (sessions) and new (jobs) table names for pre-Phase-2 DBs
  const sessionsTableName = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").all().length > 0 ? 'sessions' : 'jobs';
  const sessionJobCols = sqlite.pragma(`table_info(${sessionsTableName})`) as { name: string }[];
  if (sessionJobCols.length > 0 && !sessionJobCols.some(col => col.name === 'channel_id')) {
    console.log(`[DB] Running migration: adding channel_id to ${sessionsTableName}`);
    sqlite.exec(`ALTER TABLE ${sessionsTableName} ADD COLUMN channel_id TEXT`);
  }

  // Add preview_url to tanks/projects if missing
  const tanksTableName = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='tanks'").all().length > 0 ? 'tanks' : 'projects';
  const tanksProjCols = sqlite.pragma(`table_info(${tanksTableName})`) as { name: string }[];
  if (tanksProjCols.length > 0 && !tanksProjCols.some(col => col.name === 'preview_url')) {
    console.log(`[DB] Running migration: adding preview_url to ${tanksTableName}`);
    sqlite.exec(`ALTER TABLE ${tanksTableName} ADD COLUMN preview_url TEXT`);
  }

  // Add starting_folder to tanks/projects if missing
  const tanksProjColsV2 = sqlite.pragma(`table_info(${tanksTableName})`) as { name: string }[];
  if (tanksProjColsV2.length > 0 && !tanksProjColsV2.some(col => col.name === 'starting_folder')) {
    console.log(`[DB] Running migration: adding starting_folder to ${tanksTableName}`);
    sqlite.exec(`ALTER TABLE ${tanksTableName} ADD COLUMN starting_folder TEXT`);
  }

  // Add tabs to tanks/projects if missing
  const tanksProjColsV3 = sqlite.pragma(`table_info(${tanksTableName})`) as { name: string }[];
  if (tanksProjColsV3.length > 0 && !tanksProjColsV3.some(col => col.name === 'tabs')) {
    console.log(`[DB] Running migration: adding tabs column to ${tanksTableName}`);
    sqlite.exec(`ALTER TABLE ${tanksTableName} ADD COLUMN tabs TEXT`);
  }

  // Create tank_role_overrides/project_role_overrides if missing
  const tankOverridesExists = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='tank_role_overrides'").all().length > 0;
  const projOverridesExists = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='project_role_overrides'").all().length > 0;
  if (!tankOverridesExists && !projOverridesExists) {
    console.log('[DB] Running migration: creating project_role_overrides table');
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS project_role_overrides (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        role_id TEXT NOT NULL REFERENCES server_roles(id) ON DELETE CASCADE,
        allow TEXT NOT NULL,
        deny TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_project_overrides_project_id ON project_role_overrides(project_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_project_overrides_unique ON project_role_overrides(project_id, role_id);
    `);
  }

  // Add type and project_id/tank_id columns to chat_channels if missing (typed channels migration)
  const chatColsForType = sqlite.pragma('table_info(chat_channels)') as { name: string }[];
  if (!chatColsForType.some(col => col.name === 'type')) {
    console.log('[DB] Running migration: adding type column to chat_channels');
    sqlite.exec("ALTER TABLE chat_channels ADD COLUMN type TEXT NOT NULL DEFAULT 'chat'");
  }
  if (!chatColsForType.some(col => col.name === 'tank_id') && !chatColsForType.some(col => col.name === 'project_id')) {
    console.log('[DB] Running migration: adding project_id column to chat_channels');
    sqlite.exec('ALTER TABLE chat_channels ADD COLUMN project_id TEXT');
  } else if (!chatColsForType.some(col => col.name === 'project_id') && chatColsForType.some(col => col.name === 'tank_id')) {
    // tank_id exists but project_id doesn't — Phase 2 migration will handle the rename
  }

  // Migration: Add agent_entity_id column to chat_channels for template-editor chat channels.
  // Each agent template has exactly one editor chat channel; FK CASCADE wipes channel + messages
  // when the template is deleted. Partial unique index enforces "one per template".
  const chatColsForAgentEditor = sqlite.pragma('table_info(chat_channels)') as { name: string }[];
  if (!chatColsForAgentEditor.some(col => col.name === 'agent_entity_id')) {
    console.log('[DB] Running migration: adding agent_entity_id to chat_channels');
    sqlite.prepare('ALTER TABLE chat_channels ADD COLUMN agent_entity_id TEXT REFERENCES agent_entities(id) ON DELETE CASCADE').run();
  }
  // Always ensure the partial unique index exists (cheap, idempotent).
  sqlite.prepare('CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_channels_agent_entity_id ON chat_channels(agent_entity_id) WHERE agent_entity_id IS NOT NULL').run();

  // Add channel_id column to todos if missing (link todos to todo-type channels)
  const todoColsForChannel = sqlite.pragma('table_info(todos)') as { name: string }[];
  if (todoColsForChannel.length > 0 && !todoColsForChannel.some(col => col.name === 'channel_id')) {
    console.log('[DB] Running migration: adding channel_id column to todos');
    sqlite.exec('ALTER TABLE todos ADD COLUMN channel_id TEXT');
  }

  // Add auto_start_tasks column to agent_entities if missing
  const agentEntityCols = sqlite.pragma('table_info(agent_entities)') as { name: string }[];
  if (agentEntityCols.length > 0 && !agentEntityCols.some(col => col.name === 'auto_start_tasks')) {
    console.log('[DB] Running migration: adding auto_start_tasks column to agent_entities');
    sqlite.exec('ALTER TABLE agent_entities ADD COLUMN auto_start_tasks INTEGER NOT NULL DEFAULT 1');
  }

  // Add execution_mode column to agent_entities if missing.
  // Controls whether task assignment fires the agent's stored prompt
  // ('prompt') or the agent's saved graph ('graph') via the
  // job-started trigger. Default 'prompt' preserves pre-graph behavior.
  if (agentEntityCols.length > 0 && !agentEntityCols.some(col => col.name === 'execution_mode')) {
    console.log('[DB] Running migration: adding execution_mode column to agent_entities');
    const stmt = "ALTER TABLE agent_entities ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'prompt'";
    sqlite.exec(stmt);
  }

  // Rename pre-rename values ('chat' → 'prompt', 'workflow' → 'graph').
  // Idempotent: no-ops once the values match the new vocabulary.
  if (agentEntityCols.some(col => col.name === 'execution_mode')) {
    const renameChat = "UPDATE agent_entities SET execution_mode = 'prompt' WHERE execution_mode = 'chat'";
    const renameWorkflow = "UPDATE agent_entities SET execution_mode = 'graph' WHERE execution_mode = 'workflow'";
    sqlite.exec(renameChat);
    sqlite.exec(renameWorkflow);
  }

  // Add starting_folder and starting_command columns to agent_entities if missing
  const agentEntityColsForTerminal = sqlite.pragma('table_info(agent_entities)') as { name: string }[];
  if (agentEntityColsForTerminal.length > 0 && !agentEntityColsForTerminal.some(col => col.name === 'starting_folder')) {
    console.log('[DB] Running migration: adding starting_folder and starting_command columns to agent_entities');
    sqlite.exec('ALTER TABLE agent_entities ADD COLUMN starting_folder TEXT');
    sqlite.exec('ALTER TABLE agent_entities ADD COLUMN starting_command TEXT');
  }

  // NOTE: legacy `pinned_chat` column on agent_entities is no longer added on
  // fresh DBs and is no longer read or written by application code. The
  // server-wide replacement lives at server_settings.default_pinned_chat. Pre-
  // existing DBs retain the vestigial column (the value was migrated forward
  // during the server_settings.default_pinned_chat ADD COLUMN backfill above).

  // Add job_start_command column to agent_entities if missing
  const agentEntityColsForJobCmd = sqlite.pragma('table_info(agent_entities)') as { name: string }[];
  if (agentEntityColsForJobCmd.length > 0 && !agentEntityColsForJobCmd.some(col => col.name === 'job_start_command')) {
    console.log('[DB] Running migration: adding job_start_command column to agent_entities');
    sqlite.exec('ALTER TABLE agent_entities ADD COLUMN job_start_command TEXT');
  }

  // The per-agent widget_exposed switch ("Moderators hand tickets to") is gone
  // (2026-10-28): a widget moderator now hands a ticket to the server's job
  // agent (server_settings.default_job_agent_id). Nothing reads the column.
  const agentEntityColsForWidget = sqlite.pragma('table_info(agent_entities)') as { name: string }[];
  if (agentEntityColsForWidget.some(col => col.name === 'widget_exposed')) {
    console.log('[DB] Running migration: dropping widget_exposed from agent_entities');
    sqlite.prepare('ALTER TABLE agent_entities DROP COLUMN widget_exposed').run();
  }

  // Add starter_template column to agent_entities if missing.
  // Records which starter-graph template the agent was created from; drives
  // template-gated behavior at job start (e.g. 'claude-code-widget' → isolated
  // worktree + branch + autonomous PR flow). Nullable — pre-existing agents
  // have no recorded template and are treated as non-strict.
  const agentEntityColsForStarter = sqlite.pragma('table_info(agent_entities)') as { name: string }[];
  if (agentEntityColsForStarter.length > 0 && !agentEntityColsForStarter.some(col => col.name === 'starter_template')) {
    console.log('[DB] Running migration: adding starter_template column to agent_entities');
    sqlite.exec('ALTER TABLE agent_entities ADD COLUMN starter_template TEXT');
  }

  // Add sort_order column to todos if missing
  const todoColsForSort = sqlite.pragma('table_info(todos)') as { name: string }[];
  if (todoColsForSort.length > 0 && !todoColsForSort.some(col => col.name === 'sort_order')) {
    console.log('[DB] Running migration: adding sort_order column to todos');
    sqlite.exec('ALTER TABLE todos ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0');
  }

  // Add attachments column to todos if missing
  // (was dropped by migrateTodoStatuses which recreated the table without it)
  const todoColsForAttachments = sqlite.pragma('table_info(todos)') as { name: string }[];
  if (todoColsForAttachments.length > 0 && !todoColsForAttachments.some(col => col.name === 'attachments')) {
    console.log('[DB] Running migration: adding attachments column to todos');
    sqlite.exec('ALTER TABLE todos ADD COLUMN attachments TEXT');
  }

  // Add is_pinned column to todos if missing
  const todoColsForPinned = sqlite.pragma('table_info(todos)') as { name: string }[];
  if (todoColsForPinned.length > 0 && !todoColsForPinned.some(col => col.name === 'is_pinned')) {
    console.log('[DB] Running migration: adding is_pinned column to todos');
    sqlite.exec('ALTER TABLE todos ADD COLUMN is_pinned INTEGER NOT NULL DEFAULT 0');
  }

  // Add schedule columns to todos table
  const todoColsForSchedule = sqlite.pragma('table_info(todos)') as { name: string }[];
  if (todoColsForSchedule.length > 0 && !todoColsForSchedule.some(col => col.name === 'type')) {
    console.log('[DB] Running migration: adding schedule columns to todos');
    sqlite.exec(`ALTER TABLE todos ADD COLUMN type TEXT NOT NULL DEFAULT 'regular'`);
    sqlite.exec(`ALTER TABLE todos ADD COLUMN schedule TEXT`);
    sqlite.exec(`ALTER TABLE todos ADD COLUMN scheduled_at INTEGER`);
    sqlite.exec(`ALTER TABLE todos ADD COLUMN timezone TEXT`);
  }

  // Canonical task execution state table + backfill from existing canonical-linked todo rows
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS canonical_task_execution_states (
      todo_id TEXT PRIMARY KEY,
      canonical_task_id TEXT NOT NULL,
      server_id TEXT NOT NULL,
      project_id TEXT NOT NULL DEFAULT '',
      channel_id TEXT,
      assigned_agent_id TEXT,
      job_id TEXT,
      git_branch TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_pinned INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
  sqlite.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_canonical_task_execution_states_canonical_task_id ON canonical_task_execution_states(canonical_task_id)`);
  sqlite.exec(`CREATE INDEX IF NOT EXISTS idx_canonical_task_execution_states_server_id ON canonical_task_execution_states(server_id)`);
  sqlite.exec(`CREATE INDEX IF NOT EXISTS idx_canonical_task_execution_states_channel_id ON canonical_task_execution_states(channel_id)`);
  // Additive: git_branch records the task's isolated worktree branch (set at
  // provision time). It outlives the job — which is hard-deleted on unassign —
  // so a PR can be resolved back to its task by branch ("Fix issues" cold-start).
  {
    const cols = sqlite.pragma('table_info(canonical_task_execution_states)') as { name: string }[];
    if (!cols.some((col) => col.name === 'git_branch')) {
      console.log('[DB] Running migration: adding git_branch column to canonical_task_execution_states');
      sqlite.exec('ALTER TABLE canonical_task_execution_states ADD COLUMN git_branch TEXT');
    }
  }
  sqlite.exec(`CREATE INDEX IF NOT EXISTS idx_canonical_task_execution_states_git_branch ON canonical_task_execution_states(server_id, git_branch)`);
  try {
    sqlite.exec(`
      INSERT OR IGNORE INTO canonical_task_execution_states (
        todo_id,
        canonical_task_id,
        server_id,
        project_id,
        channel_id,
        assigned_agent_id,
        job_id,
        sort_order,
        is_pinned,
        created_at,
        updated_at
      )
      SELECT
        id,
        canonical_task_id,
        server_id,
        COALESCE(project_id, ''),
        channel_id,
        assigned_agent_id,
        job_id,
        COALESCE(sort_order, 0),
        COALESCE(is_pinned, 0),
        created_at,
        updated_at
      FROM todos
      WHERE canonical_task_id IS NOT NULL
    `);
  } catch (err) {
    console.warn('[DB] Failed to backfill canonical_task_execution_states:', err);
  }

  // Migrate todos table CHECK constraint from old statuses to new statuses
  migrateTodoStatuses(sqlite);

  // Fix IDs with double underscores caused by base64url encoding producing '_' as first char
  // of the random part (e.g. ch__xxx → ch_Xxxx). This is a one-time idempotent migration.
  fixDoubleUnderscoreIds(sqlite);

  // Remove agents shadow table — conversations, agent_compression_state, and
  // agent_role_overrides now FK to chat_channels(id) instead of agents(id).
  removeAgentsShadowTable(sqlite);

  // Add needs_review to todos CHECK constraint if not already present
  migrateAddNeedsReviewStatus(sqlite);

  // Add deployed to todos CHECK constraint if not already present
  migrateAddDeployedStatus(sqlite);

  // Bring statuses to the PR-lifecycle vocabulary: drop needs_review (→ done),
  // add reviewed/merged, allow env-qualified deployed:<envId>.
  migrateAddReviewedMergedStatuses(sqlite);

  // Phase 2: Rename tanks→projects, sessions→jobs, and all related tables/columns/IDs
  migrateRenameTablesPhase2(sqlite);

  // Ensure jobs.status CHECK constraint allows "running" (used by JobActivityMonitor).
  migrateJobsStatusConstraint(sqlite);
  migrateJobsAddClosingStatus(sqlite);
  migrateJobsAddQueuedStatus(sqlite);

  // Drop NOT NULL from agent_id on jobs / job_workflows / workflow_runs so
  // QuickTask jobs can omit a persistent agent_entities row entirely.
  migrateAgentIdNullable(sqlite);

  // Repair FK references corrupted by the pre-legacy_alter_table version of
  // the above migration. No-op on healthy databases.
  migrateRepairOldAgentIdFkRefs(sqlite);

  // Repair job_workflows (and any other) FK references corrupted by the
  // pre-legacy_alter_table version of the jobs.status CHECK migrations, which
  // left `job_workflows.job_id` pointing at the dropped `jobs_old` table.
  // No-op on healthy databases.
  migrateRepairOldJobsFkRefs(sqlite);

  // Per-project filesystem sandbox (2026-05-03)
  {
    const cols = sqlite.prepare(`PRAGMA table_info(projects)`).all() as Array<{ name: string }>;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has('sandbox_enabled')) {
      sqlite.prepare(`ALTER TABLE projects ADD COLUMN sandbox_enabled INTEGER NOT NULL DEFAULT 0`).run();
      console.log('[DB] Added projects.sandbox_enabled');
    }
    if (!colNames.has('sandbox_trusted')) {
      sqlite.prepare(`ALTER TABLE projects ADD COLUMN sandbox_trusted INTEGER NOT NULL DEFAULT 0`).run();
      console.log('[DB] Added projects.sandbox_trusted');
    }
    if (!colNames.has('worktree_rules_enabled')) {
      sqlite.prepare(`ALTER TABLE projects ADD COLUMN worktree_rules_enabled INTEGER NOT NULL DEFAULT 0`).run();
      console.log('[DB] Added projects.worktree_rules_enabled');
    }
    if (!colNames.has('worktree_rules_denied_globs')) {
      sqlite.prepare(`ALTER TABLE projects ADD COLUMN worktree_rules_denied_globs TEXT NOT NULL DEFAULT '[".env",".env.*","**/.env","**/.env.*"]'`).run();
      console.log('[DB] Added projects.worktree_rules_denied_globs');
    }

    migrateWorktreeRulesDefaultOff(sqlite);

    sqlite.prepare(`
      CREATE TABLE IF NOT EXISTS project_sandbox_allowlist (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        host_path TEXT NOT NULL,
        sandbox_path TEXT NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('ro','rw')),
        tier INTEGER NOT NULL CHECK (tier IN (2,3)),
        added_by TEXT NOT NULL,
        added_at INTEGER NOT NULL,
        UNIQUE (project_id, host_path)
      )
    `).run();

    sqlite.prepare(`
      CREATE INDEX IF NOT EXISTS project_sandbox_allowlist_project_idx
      ON project_sandbox_allowlist(project_id)
    `).run();
  }

  // Per-worktree derived metrics (2026-09-10) behind /repo/worktrees, persisted
  // so a server restart doesn't throw them away — re-walking every checkout
  // after each boot is what made the Git tab's worktree list take a minute to
  // appear. A deleted worktree's rows are removed with it.
  //  - worktree_metrics: the disk-walk size, one row per worktree path.
  //  - worktree_divergence: ahead/merged against a base branch — keyed by
  //    (path, base branch) because projects sharing a checkout may not share a
  //    base, and each is a different answer.
  sqlite.prepare(`
    CREATE TABLE IF NOT EXISTS worktree_metrics (
      worktree_path TEXT PRIMARY KEY,
      size_bytes INTEGER,
      size_measured_at INTEGER NOT NULL
    )
  `).run();
  sqlite.prepare(`
    CREATE TABLE IF NOT EXISTS worktree_divergence (
      worktree_path TEXT NOT NULL,
      base_branch TEXT NOT NULL,
      head_sha TEXT NOT NULL,
      base_sha TEXT NOT NULL,
      ahead_of_base INTEGER,
      merged_into_base INTEGER,
      PRIMARY KEY (worktree_path, base_branch)
    )
  `).run();

  // The permission mode each Claude Code conversation last ran in under a
  // RunHQ chat process (2026-09-23). `--resume` never restores it and a mode
  // changed live leaves no trace in the transcript until the next prompt, so
  // a relaunch after a restart needs it from here — see conversationModes.ts.
  sqlite.prepare(`
    CREATE TABLE IF NOT EXISTS claude_conversation_modes (
      claude_session_id TEXT PRIMARY KEY,
      permission_mode TEXT NOT NULL,
      set_at INTEGER NOT NULL
    )
  `).run();

  // The model and `--effort` the person chose for each Claude Code
  // conversation under a RunHQ chat process (2026-12-07), so a relaunch that
  // names neither continues with them — see conversationSettings.ts. It
  // replaces claude_conversation_efforts (2026-10-26, effort alone): every
  // level recorded there moves over, and that table goes.
  sqlite.prepare(`
    CREATE TABLE IF NOT EXISTS claude_conversation_settings (
      claude_session_id TEXT PRIMARY KEY,
      model TEXT,
      effort TEXT,
      set_at INTEGER NOT NULL
    )
  `).run();
  if (sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='claude_conversation_efforts'").get()) {
    sqlite.transaction(() => {
      // `WHERE true`: an upsert's SELECT needs a WHERE clause for SQLite to parse its ON CONFLICT.
      sqlite.exec(`
        INSERT INTO claude_conversation_settings (claude_session_id, model, effort, set_at)
          SELECT claude_session_id, NULL, effort, set_at FROM claude_conversation_efforts WHERE true
          ON CONFLICT(claude_session_id) DO UPDATE SET effort = COALESCE(claude_conversation_settings.effort, excluded.effort)
      `);
      sqlite.exec('DROP TABLE claude_conversation_efforts');
    })();
  }

  // Claude Code conversations to continue from somewhere other than where
  // their transcript ends — a rewind or a fork the chat started — until the
  // CLI files the next message there (2026-12-07). The CLI writes nothing for
  // `--resume-session-at` / `--fork-session` until then, so a relaunch in
  // between needs it from here — see conversationBranches.ts.
  sqlite.prepare(`
    CREATE TABLE IF NOT EXISTS claude_conversation_branches (
      claude_session_id TEXT PRIMARY KEY,
      source_session_id TEXT NOT NULL,
      resume_at TEXT,
      name TEXT,
      set_at INTEGER NOT NULL
    )
  `).run();

  // Unsent New Job / New Task forms, one per (server, user, kind) (2026-10-06).
  // `draft` NULL is a tombstone: the form was sent or discarded, and that
  // clear must outrank an older draft another browser pushes later — see
  // FormDraftService.
  sqlite.prepare(`
    CREATE TABLE IF NOT EXISTS user_form_drafts (
      server_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      draft TEXT,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (server_id, user_id, kind)
    )
  `).run();

  // Where each person goes in the Files tool, with a visit count, so its path
  // bar suggests the locations they use most on any device (2026-11-03). See
  // FileLocationVisitsService.
  sqlite.prepare(`
    CREATE TABLE IF NOT EXISTS user_file_location_visits (
      server_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      path TEXT NOT NULL,
      is_directory INTEGER NOT NULL,
      visits INTEGER NOT NULL,
      last_visited_at INTEGER NOT NULL,
      PRIMARY KEY (server_id, user_id, path)
    )
  `).run();

  // Model providers the owner configured — their own Anthropic key, an
  // OpenAI-compatible endpoint (OpenAI, Ollama, LM Studio, vLLM…), Gemini —
  // and which of their models answers each role of the server's own model
  // calls (2026-12-16). No key is stored
  // here: keys live in the secrets store (modelProvider/byo/AiKeyVault.ts).
  // See modelProvider/byo/ModelProviderConfigStore.ts.
  sqlite.prepare(`
    CREATE TABLE IF NOT EXISTS model_providers (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      base_url TEXT,
      models_json TEXT NOT NULL,
      last_test_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `).run();
  sqlite.prepare(`
    CREATE TABLE IF NOT EXISTS model_role_routes (
      server_id TEXT NOT NULL,
      role TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      model TEXT NOT NULL,
      PRIMARY KEY (server_id, role)
    )
  `).run();
  // Where each project's coder CLIs send their model calls, when not to the
  // CLI's own sign-in: a Claude Code gateway (ANTHROPIC_BASE_URL — LiteLLM,
  // Bedrock, Vertex) and a Codex model provider (Ollama included). Tokens
  // live in the secrets store. See coderGateway/CoderGatewayStore.ts.
  sqlite.prepare(`
    CREATE TABLE IF NOT EXISTS project_coder_gateways (
      project_id TEXT PRIMARY KEY,
      claude_base_url TEXT,
      claude_model TEXT,
      codex_base_url TEXT,
      codex_model TEXT,
      updated_at INTEGER NOT NULL
    )
  `).run();

  // Every change to a project's deploy environments — who made it (a person in
  // Settings › Deploy, the assistant, or a job's coder for its starter) and each
  // field before and after — so an environment has an audit trail (2026-11-03).
  // See DeployEnvironmentChangeLog.
  sqlite.prepare(`
    CREATE TABLE IF NOT EXISTS deploy_environment_changes (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      environment_name TEXT NOT NULL,
      kind TEXT NOT NULL,
      changes TEXT NOT NULL,
      source TEXT NOT NULL,
      user_id TEXT,
      job_id TEXT,
      created_at INTEGER NOT NULL
    )
  `).run();
  sqlite.prepare(`
    CREATE INDEX IF NOT EXISTS idx_deploy_environment_changes_env
      ON deploy_environment_changes (project_id, environment_id, created_at DESC)
  `).run();

  // Per-project GitHub repo link (2026-06-03)
  {
    const cols = new Set((sqlite.pragma('table_info(projects)') as { name: string }[]).map((c) => c.name));
    const add = (name: string, ddl: string) => {
      if (!cols.has(name)) {
        console.log(`[DB] Running migration: adding ${name} to projects`);
        sqlite.prepare(`ALTER TABLE projects ADD COLUMN ${ddl}`).run();
      }
    };
    add('github_installation_id', 'github_installation_id INTEGER');
    add('github_repo_owner', 'github_repo_owner TEXT');
    add('github_repo_name', 'github_repo_name TEXT');
    add('github_default_branch', 'github_default_branch TEXT');
    add('github_linked_at', 'github_linked_at INTEGER');
    add('github_linked_by_user_id', 'github_linked_by_user_id TEXT');
    // PR auto-audit config + results (2026-06-10)
    add('github_auto_audit_enabled', 'github_auto_audit_enabled INTEGER NOT NULL DEFAULT 0');
    // Auto-start fix after a failing audit + auto-resolve merge conflicts (2026-07-06)
    add('github_auto_fix_enabled', 'github_auto_fix_enabled INTEGER NOT NULL DEFAULT 0');
    add('github_auto_resolve_conflicts_enabled', 'github_auto_resolve_conflicts_enabled INTEGER NOT NULL DEFAULT 0');
    // Auto-merge finished jobs + auto-sync the local base after a merge (2026-10-23)
    add('github_auto_merge_enabled', 'github_auto_merge_enabled INTEGER NOT NULL DEFAULT 0');
    add('github_auto_sync_base_enabled', 'github_auto_sync_base_enabled INTEGER NOT NULL DEFAULT 0');
    // Whose work auto-merge may merge (2026-10-23). A project that turned
    // auto-merge on before this list existed merged everyone's work; arriving
    // here with an empty list would silently stop it. Seed it, once — only on
    // the run that creates the column — with the person who linked the repo:
    // the one member known to hold authority over it. They can widen it from
    // Settings › Jobs. Projects without a recorded linker are left empty (and
    // the settings page shows nobody checked) rather than guessing.
    if (!cols.has('github_auto_merge_user_ids')) {
      add('github_auto_merge_user_ids', 'github_auto_merge_user_ids TEXT');
      const seeded = sqlite.prepare(`
        UPDATE projects SET github_auto_merge_user_ids = json_array(github_linked_by_user_id)
        WHERE github_auto_merge_enabled = 1 AND github_linked_by_user_id IS NOT NULL
      `).run();
      if (seeded.changes > 0) console.log(`[DB] Seeded the auto-merge list for ${seeded.changes} project(s) with their repo linker`);
    }
    // App users (widget user ids) whose widget tickets auto-merge may merge (2026-10-30).
    // Empty until an admin adds someone: nobody's widget work merges by default.
    add('github_auto_merge_app_user_ids', 'github_auto_merge_app_user_ids TEXT');
    // Dedicated PR-preview dev-server command (2026-06-15)
    add('pr_preview_start_command', 'pr_preview_start_command TEXT');
    // One-time PR-preview setup/install command (2026-06-18)
    add('pr_preview_setup_command', 'pr_preview_setup_command TEXT');
    // Multiple PR-preview start commands (2026-06-22) — JSON PrPreviewStartCommand[]
    add('pr_preview_start_commands', 'pr_preview_start_commands TEXT');
    // Deploy tab (2026-06-25) — per-environment config + run history (both JSON)
    add('deploy_config', 'deploy_config TEXT');
    add('deploy_history', 'deploy_history TEXT');
    // User-editable base-branch override (2026-07-27)
    add('base_branch_override', 'base_branch_override TEXT');
    // Single preview slot (2026-08-04)
    add('preview_mode', 'preview_mode TEXT');
    add('preview_base_port', 'preview_base_port INTEGER');
    add('preview_services', 'preview_services TEXT');
    add('preview_copy_paths', 'preview_copy_paths TEXT');
    add('preview_main_disabled', 'preview_main_disabled INTEGER NOT NULL DEFAULT 0');
    // Deploy after merging (2026-10-30) — the setting, and the deploy it scheduled (both JSON)
    add('auto_deploy', 'auto_deploy TEXT');
    add('scheduled_deploy', 'scheduled_deploy TEXT');
    // Fix failed tests (2026-10-30) — the setting, and where its loop stands (both JSON)
    add('auto_fix_tests', 'auto_fix_tests TEXT');
    add('auto_fix_tests_state', 'auto_fix_tests_state TEXT');
    // Deploy until it works (2026-11-04) — the running fix loops (JSON)
    add('deploy_fix_loops', 'deploy_fix_loops TEXT');
    // Queued deploys (2026-12-02) — deploys queued behind a running one, one per environment (JSON)
    add('queued_deploys', 'queued_deploys TEXT');
  }

  // The retired Evolve loop's project columns — its vanity domain (2026-07-24)
  // and production serving (2026-07-29) — and the domain's unique index
  // (removed 2026-10-14). Nothing reads them; the index goes first, since
  // SQLite will not drop an indexed column.
  {
    sqlite.exec('DROP INDEX IF EXISTS projects_evolve_custom_domain_idx');
    const cols = new Set((sqlite.pragma('table_info(projects)') as { name: string }[]).map((c) => c.name));
    for (const name of ['evolve_custom_domain', 'evolve_custom_domain_status', 'evolve_build_command', 'evolve_serve_commands']) {
      if (!cols.has(name)) continue;
      console.log(`[DB] Running migration: dropping ${name} from projects`);
      sqlite.prepare(`ALTER TABLE projects DROP COLUMN ${name}`).run();
    }
  }

  // AI audits of pull requests (2026-06-10)
  {
    sqlite.prepare(`
      CREATE TABLE IF NOT EXISTS pr_audits (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'error', 'fixing')),
        verdict TEXT CHECK (verdict IN ('pass', 'fail')),
        summary TEXT,
        issues TEXT,
        error TEXT,
        triggered_by TEXT NOT NULL CHECK (triggered_by IN ('auto', 'manual')),
        job_id TEXT,
        head_ref TEXT,
        model TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `).run();
    sqlite.prepare(`
      CREATE UNIQUE INDEX IF NOT EXISTS pr_audits_project_pr_idx
      ON pr_audits(project_id, pr_number)
    `).run();
    // Widen the status CHECK to allow 'fixing' (the "Fix issues" in-progress
    // state). No-op once the constraint already lists it.
    migratePrAuditsAddFixingStatus(sqlite);

    // The commit each audit reviewed (2026-07-14). Added AFTER the table rebuild
    // above, which copies an explicit column list and would otherwise drop it.
    const auditCols = new Set((sqlite.pragma('table_info(pr_audits)') as { name: string }[]).map((c) => c.name));
    if (!auditCols.has('head_sha')) {
      console.log('[DB] Running migration: adding head_sha to pr_audits');
      sqlite.prepare('ALTER TABLE pr_audits ADD COLUMN head_sha TEXT').run();
    }
    // Auto-fix giving up on a verdict (2026-11-03) — durable, so the header can
    // say so after a restart. Nullable; existing rows read as not stopped.
    if (!auditCols.has('auto_fix_stopped')) {
      console.log('[DB] Running migration: adding auto_fix_stopped to pr_audits');
      sqlite.prepare('ALTER TABLE pr_audits ADD COLUMN auto_fix_stopped TEXT').run();
    }
  }

  // One-time data fix for the sync() bug that rewrote
  // canonical_task_execution_states.updated_at on every read (causing the
  // "Last updated" sort to collapse to "everything updated just now").
  // Tracked via PRAGMA user_version so it runs exactly once per database.
  const userVersion = sqlite.pragma('user_version', { simple: true }) as number;
  if (userVersion < 1) {
    const hasExecStates = sqlite.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='canonical_task_execution_states'",
    ).get();
    if (hasExecStates) {
      const count = (sqlite.prepare(
        'SELECT COUNT(*) AS n FROM canonical_task_execution_states',
      ).get() as { n: number }).n;
      if (count > 0) {
        console.log(`[DB] Running migration: reset canonical_task_execution_states.updated_at -> created_at on ${count} row(s) corrupted by the sync() bug`);
        sqlite.prepare(
          'UPDATE canonical_task_execution_states SET updated_at = created_at',
        ).run();
      }
    }
    sqlite.pragma('user_version = 1');
  }

  // One-time backfill of the rest-anchor (closed_at) for jobs that came to rest
  // as `idle` BEFORE the lifecycle started stamping closed_at on the
  // active→idle transition. Without an anchor these jobs can never satisfy the
  // auto-archive candidate query (which requires closed_at <= threshold) and so
  // pollute the sidebar indefinitely — exactly the "idle for a month and still
  // there" bug. We anchor on the job's last real activity (`last_seen`),
  // falling back to updated_at/created_at, so the configured idle threshold is
  // measured from when the job actually went quiet. Tracked via user_version so
  // it runs exactly once and never re-stamps jobs created later.
  const restAnchorVersion = sqlite.pragma('user_version', { simple: true }) as number;
  if (restAnchorVersion < 2) {
    const hasJobs = sqlite.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='jobs'",
    ).get();
    if (hasJobs) {
      const res = sqlite.prepare(
        `UPDATE jobs
            SET closed_at = COALESCE(last_seen, updated_at, created_at)
          WHERE status = 'idle' AND closed_at IS NULL`,
      ).run();
      if (res.changes > 0) {
        console.log(`[DB] Backfilled rest-anchor (closed_at) for ${res.changes} idle job(s) that had no anchor`);
      }
    }
    sqlite.pragma('user_version = 2');
  }

  // One-time rewrite: the Worktree node executor used to invisibly append the
  // autonomous "commit → push → runhq ready-for-review" instructions to
  // {{$job.allTaskDetails}} at run time. That injection moved into the
  // templates' Terminal command as visible text. Agent graphs are snapshotted
  // at creation, so stored graphs that relied on the injection must be
  // rewritten the same way or their agents would finish a task and never push
  // or signal ready. The transformation itself (and its idempotence) lives in
  // workflow/migrateWorktreeInstructions.ts; user_version makes the sweep
  // exactly-once so a user who deliberately deletes the instructions from a
  // command later never has them re-appended.
  const worktreeInstrVersion = sqlite.pragma('user_version', { simple: true }) as number;
  if (worktreeInstrVersion < 3) {
    for (const table of ['agent_workflows', 'job_workflows'] as const) {
      const hasTable = sqlite.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
      ).get(table);
      if (!hasTable) continue;
      const rows = sqlite.prepare(`SELECT id, definition FROM ${table}`).all() as { id: string; definition: string }[];
      const update = sqlite.prepare(`UPDATE ${table} SET definition = ? WHERE id = ?`);
      let rewritten = 0;
      for (const row of rows) {
        const next = appendFinishInstructionsToDefinition(row.definition);
        if (next !== null) {
          update.run(next, row.id);
          rewritten++;
        }
      }
      if (rewritten > 0) {
        console.log(`[DB] Running migration: appended autonomous finish-up instructions to ${rewritten} ${table} definition(s)`);
      }
    }
    sqlite.pragma('user_version = 3');
  }

  // One-time rewrite: add a `widget-message` trigger node wired to the terminal
  // for existing coder graphs (worktree + terminal) that pre-date the
  // live-coder feature. Without this trigger the runtime cannot route an
  // incoming widget message to the running claude session. The transformation
  // (and its idempotence) lives in workflow/migrateWidgetMessageTrigger.ts;
  // user_version makes the sweep exactly-once so the trigger is never
  // double-added if the migration runs again on an already-migrated DB.
  const widgetTriggerVersion = sqlite.pragma('user_version', { simple: true }) as number;
  if (widgetTriggerVersion < 4) {
    for (const table of ['agent_workflows', 'job_workflows'] as const) {
      const hasTable = sqlite.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
      ).get(table);
      if (!hasTable) continue;
      const rows = sqlite.prepare(`SELECT id, definition FROM ${table}`).all() as { id: string; definition: string }[];
      const update = sqlite.prepare(`UPDATE ${table} SET definition = ? WHERE id = ?`);
      let rewritten = 0;
      for (const row of rows) {
        const next = addWidgetMessageTriggerToDefinition(row.definition);
        if (next !== null) {
          update.run(next, row.id);
          rewritten++;
        }
      }
      if (rewritten > 0) {
        console.log(`[DB] Running migration: added widget-message trigger to ${rewritten} ${table} definition(s)`);
      }
    }
    sqlite.pragma('user_version = 4');
  }

  // One-time rewrite: add a `chat-message` trigger + `live-coder` node to coder
  // graphs (claude/codex terminal) that lack it. The base `claude-code` /
  // `codex` templates pre-dated the live-coder feature, so agents created from
  // them cannot be driven by live chat (or the audit "Fix issues" action) until
  // this path is added. Idempotent; lives in workflow/migrateChatMessageTrigger.ts.
  const chatTriggerVersion = sqlite.pragma('user_version', { simple: true }) as number;
  if (chatTriggerVersion < 5) {
    for (const table of ['agent_workflows', 'job_workflows'] as const) {
      const hasTable = sqlite.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
      ).get(table);
      if (!hasTable) continue;
      const rows = sqlite.prepare(`SELECT id, definition FROM ${table}`).all() as { id: string; definition: string }[];
      const update = sqlite.prepare(`UPDATE ${table} SET definition = ? WHERE id = ?`);
      let rewritten = 0;
      for (const row of rows) {
        const next = addChatMessageTriggerToDefinition(row.definition);
        if (next !== null) {
          update.run(next, row.id);
          rewritten++;
        }
      }
      if (rewritten > 0) {
        console.log(`[DB] Running migration: added chat-message trigger to ${rewritten} ${table} definition(s)`);
      }
    }
    sqlite.pragma('user_version = 5');
  }

  // One-time rewrite: give existing codex graphs the start-or-resume kickoff.
  // Agent graphs are snapshotted at creation, so codex agents created before this
  // still relaunch `codex {{$job.allTaskDetails}}` flat on every job restart —
  // handing codex the ticket again and making it redo work it had already done.
  // (claude-code never had this problem: it resumes by named session.) The
  // transformation, and its idempotence, live in workflow/migrateCodexResume.ts.
  const codexResumeVersion = sqlite.pragma('user_version', { simple: true }) as number;
  if (codexResumeVersion < 6) {
    for (const table of ['agent_workflows', 'job_workflows'] as const) {
      const hasTable = sqlite.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
      ).get(table);
      if (!hasTable) continue;
      const rows = sqlite.prepare(`SELECT id, definition FROM ${table}`).all() as { id: string; definition: string }[];
      const update = sqlite.prepare(`UPDATE ${table} SET definition = ? WHERE id = ?`);
      let rewritten = 0;
      for (const row of rows) {
        const next = addCodexResumeToDefinition(row.definition);
        if (next !== null) {
          update.run(next, row.id);
          rewritten++;
        }
      }
      if (rewritten > 0) {
        console.log(`[DB] Running migration: added codex session resume to ${rewritten} ${table} definition(s)`);
      }
    }
    sqlite.pragma('user_version = 6');
  }

  // One-time rewrite: pin the job's Claude Code session id into existing claude graphs. Their
  // stored relaunch, `claude --resume task:<id>`, is a picker search that exits
  // 1 silently for a `task:` name (claude 2.1.265/266) — so every relaunch of
  // such a job produced no coder. Surgical: only the two constructs are
  // rewritten, wherever a user's edited command still has them; everything
  // else in the definition stays as stored. Transformation + idempotence live
  // in workflow/migrateClaudeSessionId.ts.
  const claudeSessionVersion = sqlite.pragma('user_version', { simple: true }) as number;
  if (claudeSessionVersion < 7) {
    for (const table of ['agent_workflows', 'job_workflows'] as const) {
      const hasTable = sqlite.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
      ).get(table);
      if (!hasTable) continue;
      const rows = sqlite.prepare(`SELECT id, definition FROM ${table}`).all() as { id: string; definition: string }[];
      const update = sqlite.prepare(`UPDATE ${table} SET definition = ? WHERE id = ?`);
      let rewritten = 0;
      for (const row of rows) {
        const next = pinClaudeSessionIdInDefinition(row.definition);
        if (next !== null) {
          update.run(next, row.id);
          rewritten++;
        }
      }
      if (rewritten > 0) {
        console.log(`[DB] Running migration: pinned the Claude Code session id in ${rewritten} ${table} definition(s)`);
      }
    }
    sqlite.pragma('user_version = 7');
  }

  // One-time schema step. Creates the per-user UI-preference store that backs preferences
  // which must follow a person across browsers and devices, starting with the
  // coder pane's Chat/Terminal view. There was no per-user store before this:
  // `server_settings` is per-SERVER, and `project_tab_layouts` is per-user but
  // bound to one project's navbar, so a preference like this one had nowhere
  // to live and stayed in one browser's localStorage.
  const userUiPrefsVersion = sqlite.pragma('user_version', { simple: true }) as number;
  if (userUiPrefsVersion < 8) {
    console.log('[DB] Running migration: creating user_ui_preferences');
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS user_ui_preferences (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(server_id, user_id, key)
      );
      CREATE INDEX IF NOT EXISTS idx_user_ui_prefs_user
        ON user_ui_preferences (server_id, user_id);
    `);
    sqlite.pragma('user_version = 8');
  }

  // One-time rewrite: let existing claude graphs START the conversation they cannot resume.
  //
  // Their stored commands branch on a marker file (`~/.claude-sessions/<taskId>`)
  // that the kickoff `touch`ed BEFORE launching claude — an intent to start a
  // conversation, not proof of one. When claude exited before its first model turn,
  // when the CLI pruned the transcript, or when the job's conversation predates the
  // pinned-id scheme, the marker still sent every later run down `claude --resume`,
  // which exits 1 with "No conversation found with session ID: <id>". The Run button
  // printed that error and started nothing, for good — nothing clears the marker.
  // The rewrite swaps the condition for the engine's real answer and keeps both
  // branches verbatim; it lives in workflow/migrateClaudeStartOrResume.ts.
  const claudeStartOrResumeVersion = sqlite.pragma('user_version', { simple: true }) as number;
  if (claudeStartOrResumeVersion < 9) {
    for (const table of ['agent_workflows', 'job_workflows'] as const) {
      const hasTable = sqlite.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
      ).get(table);
      if (!hasTable) continue;
      const rows = sqlite.prepare(`SELECT id, definition FROM ${table}`).all() as { id: string; definition: string }[];
      const update = sqlite.prepare(`UPDATE ${table} SET definition = ? WHERE id = ?`);
      let rewritten = 0;
      for (const row of rows) {
        const next = addClaudeStartOrResumeToDefinition(row.definition);
        if (next !== null) {
          update.run(next, row.id);
          rewritten++;
        }
      }
      if (rewritten > 0) {
        console.log(`[DB] Running migration: claude start-or-resume in ${rewritten} ${table} definition(s)`);
      }
    }
    sqlite.pragma('user_version = 9');
  }

  // One-time rewrite: give base coder graphs seeded before the worktree-aware finish-up (2026-06-24)
  // their "commit → push → runhq ready-for-review" text. Migration 3 only reached
  // graphs with a Worktree node; the base claude-code/codex graphs have none, so
  // their coders were put on a ticket branch, did the work, and stopped short of
  // committing — the job never reached merge-ready. Transformation + scope live
  // in workflow/migrateCoderFinishUp.ts; user_version keeps it exactly-once so a
  // user who later deletes the text never has it re-appended.
  const coderFinishUpVersion = sqlite.pragma('user_version', { simple: true }) as number;
  if (coderFinishUpVersion < 10) {
    for (const table of ['agent_workflows', 'job_workflows'] as const) {
      const hasTable = sqlite.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
      ).get(table);
      if (!hasTable) continue;
      const rows = sqlite.prepare(`SELECT id, definition FROM ${table}`).all() as { id: string; definition: string }[];
      const update = sqlite.prepare(`UPDATE ${table} SET definition = ? WHERE id = ?`);
      let rewritten = 0;
      for (const row of rows) {
        const next = addCoderFinishUpToDefinition(row.definition);
        if (next !== null) {
          update.run(next, row.id);
          rewritten++;
        }
      }
      if (rewritten > 0) {
        console.log(`[DB] Running migration: added the coder finish-up to ${rewritten} ${table} definition(s)`);
      }
    }
    sqlite.pragma('user_version = 10');
  }

  // One-time rewrite: settle the tool strips every client used to store on every save. A strip
  // still in catalog order is a snapshot of that day's defaults and is dropped,
  // so the project follows today's slimmer ones; one the user dragged into an
  // order of its own is marked `stripArranged` and kept. Decision + rationale in
  // db/migrateUntouchedStripTabs.ts; user_version keeps it exactly-once, since
  // after it only marked strips are ever written by a current client.
  const stripTabsVersion = sqlite.pragma('user_version', { simple: true }) as number;
  if (stripTabsVersion < 11) {
    const hasTable = sqlite.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='project_tab_layouts'",
    ).get();
    if (hasTable) {
      const rows = sqlite.prepare('SELECT id, layout FROM project_tab_layouts').all() as { id: string; layout: string }[];
      const update = sqlite.prepare('UPDATE project_tab_layouts SET layout = ? WHERE id = ?');
      let settled = 0;
      for (const row of rows) {
        const next = settleStoredStripTabs(row.layout);
        if (next !== null) {
          update.run(next, row.id);
          settled++;
        }
      }
      if (settled > 0) {
        console.log(`[DB] Running migration: settled the tool strip in ${settled} project_tab_layouts row(s)`);
      }
    }
    sqlite.pragma('user_version = 11');
  }

  // One-time rewrite (the LATEST one — keep LATEST_USER_VERSION in step with it):
  // autonomous coder graphs told every job its say/milestone were shown to a
  // customer and screened — false on a member's own ticket, where the coder then
  // fought the screen. The policy is now `{{$job.liveChatInstructions}}`, chosen
  // per job from its ticket. Exact-text scope + rationale in
  // workflow/migrateLiveChatInstructions.ts; user_version keeps it exactly-once.
  const liveChatInstrVersion = sqlite.pragma('user_version', { simple: true }) as number;
  if (liveChatInstrVersion < 12) {
    for (const table of ['agent_workflows', 'job_workflows'] as const) {
      const hasTable = sqlite.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
      ).get(table);
      if (!hasTable) continue;
      const rows = sqlite.prepare(`SELECT id, definition FROM ${table}`).all() as { id: string; definition: string }[];
      const update = sqlite.prepare(`UPDATE ${table} SET definition = ? WHERE id = ?`);
      let rewritten = 0;
      for (const row of rows) {
        const next = makeLiveChatInstructionsAudienceAware(row.definition);
        if (next !== null) {
          update.run(next, row.id);
          rewritten++;
        }
      }
      if (rewritten > 0) {
        console.log(`[DB] Running migration: made the live-chat policy per-ticket in ${rewritten} ${table} definition(s)`);
      }
    }
    sqlite.pragma('user_version = 12');
  }

  // Members' own browsers (ee/remoteBrowser/RemoteBrowserStore.ts: a pairing with the browser's helper, its secrets
  // sealed with the workspace's remote-browser.key), the jobs only one member may see (services/privacy/JobPrivacy.ts: a job
  // that used that member's browser; insert-only: nothing makes a job public again) and what such a job did in the
  // browser (remoteBrowser/JobBrowserSteps.ts).
  if ((sqlite.pragma('user_version', { simple: true }) as number) < 13) {
    console.log('[DB] Running migration: creating remote_browsers and job_privacy');
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS remote_browsers (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        record TEXT NOT NULL,
        computer TEXT,
        public_ip TEXT,
        preferred INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_remote_browsers_owner ON remote_browsers (server_id, owner_user_id);
      CREATE TABLE IF NOT EXISTS job_privacy (
        job_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS job_browser_steps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('call', 'ask', 'note')),
        tool TEXT,
        summary TEXT NOT NULL,
        url TEXT,
        error TEXT,
        status TEXT NOT NULL CHECK (status IN ('running', 'done', 'error')),
        image TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_job_browser_steps_job ON job_browser_steps (job_id, id);
    `);
    sqlite.pragma('user_version = 13');
  }

  // 14 appended `{{$job.browserInstructions}}` to the autonomous coder graphs. A placeholder only the autonomous
  // templates carried told too few coders; 15 replaces it (and removes it where 14 ran), so 14 does nothing now.
  if ((sqlite.pragma('user_version', { simple: true }) as number) < 14) sqlite.pragma('user_version = 14');

  // One-time rewrite: every stored claude / codex launch passes the job owner's browser note, so every kind of coder hears of the browser (workflow/migrateBrowserNote.ts).
  if ((sqlite.pragma('user_version', { simple: true }) as number) < 15) {
    for (const table of ['agent_workflows', 'job_workflows'] as const) {
      const hasTable = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table);
      if (!hasTable) continue;
      const rows = sqlite.prepare(`SELECT id, definition FROM ${table}`).all() as { id: string; definition: string }[];
      const update = sqlite.prepare(`UPDATE ${table} SET definition = ? WHERE id = ?`);
      let rewritten = 0;
      for (const row of rows) {
        const next = addBrowserNoteToLaunches(row.definition);
        if (next !== null) {
          update.run(next, row.id);
          rewritten++;
        }
      }
      if (rewritten > 0) console.log(`[DB] Running migration: gave ${rewritten} ${table} definition(s) the browser note`);
    }
    sqlite.pragma('user_version = 15');
  }

  // A job's browser steps also keep 'approval' (an action the member's browser helper held for their OK). SQLite cannot change a CHECK in place, so the table is made again with its rows.
  if ((sqlite.pragma('user_version', { simple: true }) as number) < 16) {
    const hasSteps = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='job_browser_steps'").get();
    if (hasSteps) {
      sqlite.transaction(() => {
        sqlite.exec(`
          CREATE TABLE job_browser_steps_next (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            job_id TEXT NOT NULL,
            at INTEGER NOT NULL,
            kind TEXT NOT NULL CHECK (kind IN ('call', 'ask', 'approval', 'note')),
            tool TEXT,
            summary TEXT NOT NULL,
            url TEXT,
            error TEXT,
            status TEXT NOT NULL CHECK (status IN ('running', 'done', 'error')),
            image TEXT
          );
          INSERT INTO job_browser_steps_next (id, job_id, at, kind, tool, summary, url, error, status, image)
            SELECT id, job_id, at, kind, tool, summary, url, error, status, image FROM job_browser_steps;
          DROP TABLE job_browser_steps;
          ALTER TABLE job_browser_steps_next RENAME TO job_browser_steps;
          CREATE INDEX IF NOT EXISTS idx_job_browser_steps_job ON job_browser_steps (job_id, id);
        `);
      })();
    }
    sqlite.pragma('user_version = 16');
  }

  // A member may share their private browser job with the team, read-only (services/privacy/JobPrivacy.ts setShared).
  // Null: private to them alone.
  if ((sqlite.pragma('user_version', { simple: true }) as number) < 17) {
    const columns = sqlite.prepare('PRAGMA table_info(job_privacy)').all() as { name: string }[];
    if (columns.length > 0 && !columns.some((c) => c.name === 'shared_at')) sqlite.exec('ALTER TABLE job_privacy ADD COLUMN shared_at INTEGER');
    sqlite.pragma('user_version = 17');
  }

  // The "Isolate jobs" switch, off by default, and the table of OS accounts principals run as
  // (services/principals/PrincipalAccounts.ts).
  if ((sqlite.pragma('user_version', { simple: true }) as number) < 18) {
    const columns = sqlite.prepare('PRAGMA table_info(server_settings)').all() as { name: string }[];
    if (columns.length > 0 && !columns.some((c) => c.name === 'isolate_jobs')) {
      console.log('[DB] Running migration: adding isolate_jobs column to server_settings');
      sqlite.exec('ALTER TABLE server_settings ADD COLUMN isolate_jobs INTEGER NOT NULL DEFAULT 0');
    }
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS os_accounts (
        principal TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        uid INTEGER NOT NULL UNIQUE,
        gid INTEGER NOT NULL,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
    sqlite.pragma('user_version = 18');
  }

  // A disconnected browser whose revoke on the provider's side was not confirmed is kept, never used, and revoked again
  // until the provider confirms (remoteBrowser/RemoteBrowserStore.ts).
  if ((sqlite.pragma('user_version', { simple: true }) as number) < 19) {
    const columns = sqlite.prepare('PRAGMA table_info(remote_browsers)').all() as { name: string }[];
    if (columns.length > 0 && !columns.some((c) => c.name === 'revoke_pending_at')) {
      console.log('[DB] Running migration: adding revoke_pending_at column to remote_browsers');
      sqlite.exec('ALTER TABLE remote_browsers ADD COLUMN revoke_pending_at INTEGER');
    }
    sqlite.pragma('user_version = 19');
  }

  // Browsers retired when Isolate jobs is turned off keep only what revokes them at the provider (device id, revoke token),
  // never a sealed record.
  if ((sqlite.pragma('user_version', { simple: true }) as number) < 20) {
    console.log('[DB] Running migration: creating remote_browser_revocations');
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS remote_browser_revocations (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        api_base TEXT NOT NULL,
        device_id TEXT NOT NULL,
        token TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);
    sqlite.pragma(`user_version = 20`);
  }

  // Members' RunHQ desktops enrolled for RunHQ Browser jobs
  // (desktopBrowser/DesktopDeviceStore.ts). Only a public key is kept: nothing here can
  // drive a browser. A revoked row stays (revoked_at), so its key can never be enrolled again.
  if ((sqlite.pragma('user_version', { simple: true }) as number) < 21) {
    console.log('[DB] Running migration: creating desktop_devices');
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS desktop_devices (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        public_key TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_desktop_devices_member ON desktop_devices (server_id, member_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_desktop_devices_key ON desktop_devices (server_id, public_key);
    `);
    sqlite.pragma('user_version = 21');
  }

  // A private browser job's channel, bound in the same
  // step that makes it private, and the launch it was created with (services/privacy/JobPrivacy.ts bindChannel): its
  // terminals run that, never a channel or project setting a teammate can edit afterwards.
  if ((sqlite.pragma('user_version', { simple: true }) as number) < 22) {
    const columns = sqlite.prepare('PRAGMA table_info(job_privacy)').all() as { name: string }[];
    if (columns.length > 0) {
      console.log('[DB] Running migration: adding channel_id and launch_json to job_privacy');
      if (!columns.some((c) => c.name === 'channel_id')) sqlite.exec('ALTER TABLE job_privacy ADD COLUMN channel_id TEXT');
      if (!columns.some((c) => c.name === 'launch_json')) sqlite.exec('ALTER TABLE job_privacy ADD COLUMN launch_json TEXT');
    }
    sqlite.pragma('user_version = 22');
  }

  // Every branch a private browser job ever held or
  // published, kept for good (services/privacy/JobPrivacy.ts recordBranch). `jobs.git_branch` names only a job's current
  // branch, and a branch name only the newest job on it: the merge guard asked that and missed every older holder.
  if ((sqlite.pragma('user_version', { simple: true }) as number) < 23) {
    console.log('[DB] Running migration: creating private_job_branches');
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS private_job_branches (
        branch TEXT NOT NULL,
        job_id TEXT NOT NULL,
        recorded_at INTEGER NOT NULL,
        PRIMARY KEY (branch, job_id)
      );
      CREATE INDEX IF NOT EXISTS idx_private_job_branches_job ON private_job_branches (job_id);
    `);
    const hasPrivacy = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'job_privacy'").get();
    const hasJobs = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'jobs'").get();
    if (hasPrivacy && hasJobs) {
      sqlite.exec(`
        INSERT OR IGNORE INTO private_job_branches (branch, job_id, recorded_at)
        SELECT j.git_branch, p.job_id, p.created_at FROM job_privacy p JOIN jobs j ON j.id = p.job_id
        WHERE j.git_branch IS NOT NULL AND j.git_branch != ''
      `);
    }
    sqlite.pragma('user_version = 23');
  }

  // Browser jobs are the team's to read (services/privacy/JobPrivacy.ts): a job a member started with their browser was
  // private to them until now (shared_at null) or shared read-only. Every one becomes visible to the team: the column
  // says since when (a shared job: since it was shared; any other: since this migration). Who may act on a job does not
  // change: its member alone.
  if ((sqlite.pragma('user_version', { simple: true }) as number) < 24) {
    const columns = (sqlite.prepare('PRAGMA table_info(job_privacy)').all() as { name: string }[]).map((c) => c.name);
    if (columns.length > 0) {
      console.log('[DB] Running migration: browser jobs become visible to the team (job_privacy.team_visible_at)');
      sqlite.transaction(() => {
        if (columns.includes('shared_at') && !columns.includes('team_visible_at')) sqlite.exec('ALTER TABLE job_privacy RENAME COLUMN shared_at TO team_visible_at');
        else if (!columns.includes('team_visible_at')) sqlite.exec('ALTER TABLE job_privacy ADD COLUMN team_visible_at INTEGER');
        sqlite.prepare('UPDATE job_privacy SET team_visible_at = ? WHERE team_visible_at IS NULL').run(Date.now());
      })();
    }
    sqlite.pragma('user_version = 24');
  }

  // The first-boot seed made its support agent, Suha, from the 'general' template, before 'support' existed. Record it
  // as the support agent it is, so the app treats it as one (the widget's chat picker lists it first; its editor
  // opens on its prompt). The seed is the only writer of a system-created agent named Suha; its prompt is left as the
  // owner may have edited it. Idempotent: it only moves rows still on 'general'.
  if ((sqlite.pragma('user_version', { simple: true }) as number) < 25) {
    const hasAgents = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agent_entities'").get();
    if (hasAgents) {
      const { changes } = sqlite.prepare(
        "UPDATE agent_entities SET starter_template = 'support' WHERE created_by = 'system' AND name = 'Suha' AND starter_template = 'general'",
      ).run();
      if (changes > 0) console.log(`[DB] Running migration: recorded ${changes} seeded Suha agent(s) as support agents`);
    }
    sqlite.pragma('user_version = 25');
  }

  // The team browser, one real Chrome per workspace, signed in to the team's accounts. Off
  // until the workspace turns it on.
  if ((sqlite.pragma('user_version', { simple: true }) as number) < 26) {
    const columns = (sqlite.prepare('PRAGMA table_info(server_settings)').all() as { name: string }[]).map((c) => c.name);
    if (columns.length > 0 && !columns.includes('team_browser')) {
      console.log('[DB] Running migration: adding team_browser column to server_settings');
      sqlite.exec('ALTER TABLE server_settings ADD COLUMN team_browser INTEGER NOT NULL DEFAULT 0');
    }
    sqlite.pragma('user_version = 26');
  }

  // What the team browser asks a person's OK for. Every existing workspace keeps what it had: the OK for what matters.
  if ((sqlite.pragma('user_version', { simple: true }) as number) < 27) {
    const columns = (sqlite.prepare('PRAGMA table_info(server_settings)').all() as { name: string }[]).map((c) => c.name);
    if (columns.length > 0 && !columns.includes('team_browser_approvals')) {
      console.log('[DB] Running migration: adding team_browser_approvals column to server_settings');
      sqlite.exec("ALTER TABLE server_settings ADD COLUMN team_browser_approvals TEXT NOT NULL DEFAULT 'what-matters'");
    }
    sqlite.pragma('user_version = 27');
  }

  // "See everyone's jobs" on for @everyone. Opening a
  // teammate's job used to take `view_agent`, which @everyone lacks, so a member saw every job's row and none of
  // its content. A role that already says something about `view_jobs` keeps it.
  if ((sqlite.pragma('user_version', { simple: true }) as number) < 28) {
    const table = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='server_roles'").get();
    if (table) {
      const roles = sqlite.prepare('SELECT id, permissions FROM server_roles WHERE is_everyone = 1').all() as { id: string; permissions: string }[];
      const update = sqlite.prepare('UPDATE server_roles SET permissions = ? WHERE id = ?');
      for (const role of roles) {
        const permissions = JSON.parse(role.permissions) as Record<string, unknown>;
        if ('view_jobs' in permissions) continue;
        update.run(JSON.stringify({ ...permissions, view_jobs: true }), role.id);
      }
      if (roles.length > 0) console.log(`[DB] Running migration: @everyone may see everyone's jobs (${roles.length} role(s))`);
    }
    sqlite.pragma('user_version = 28');
  }

  // The LATEST one (keep LATEST_USER_VERSION in step with it): the agents the first-boot seed made lose their persona
  // names. Only the seed's own rows, under the names it gave them: one an owner renamed or made stays theirs. The
  // support prompt's opening is reworded only where it still says what the seed wrote, so edited prompts are kept.
  if ((sqlite.pragma('user_version', { simple: true }) as number) < LATEST_USER_VERSION) {
    const table = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agent_entities'").get();
    if (table) {
      const support = sqlite.prepare(
        `UPDATE agent_entities SET name = 'Support',
           system_prompt = REPLACE(system_prompt, 'You are Suha, the friendly support agent', 'You are the friendly support agent')
         WHERE created_by = 'system' AND name = 'Suha'`,
      ).run().changes;
      const coder = sqlite.prepare(
        "UPDATE agent_entities SET name = 'Claude Coder' WHERE created_by = 'system' AND name = 'claude coder'",
      ).run().changes;
      if (support + coder > 0) console.log(`[DB] Running migration: renamed ${support + coder} seeded agent(s)`);
    }
    sqlite.pragma(`user_version = ${LATEST_USER_VERSION}`);
  }
}

/**
 * Migrate todos table CHECK constraint from old statuses (open, in_progress, review, done, rejected)
 * to new statuses (pending, planned, in_progress, done, cancelled, archived).
 * Recreates the table with the new constraint if needed.
 */
function migrateTodoStatuses(sqlite: Database.Database): void {
  const todosTable = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='todos'").all();
  if (todosTable.length === 0) return;

  // Check if the table still has the old CHECK constraint
  const createSql = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='todos'").get() as { sql: string } | undefined;
  if (!createSql?.sql || !createSql.sql.includes("'open'")) return; // Already migrated

  console.log('[DB] Running migration: updating todos CHECK constraint for new statuses');

  // Determine column names (pre-Phase-2: tank_id/session_id, post-Phase-2: project_id/job_id)
  const todoColumns = (sqlite.pragma('table_info(todos)') as { name: string }[]).map(c => c.name);
  const projCol = todoColumns.includes('project_id') ? 'project_id' : 'tank_id';
  const jobCol = todoColumns.includes('job_id') ? 'job_id' : 'session_id';

  sqlite.pragma('foreign_keys = OFF');
  try {
    sqlite.exec('BEGIN TRANSACTION');

    // Recreate table with new constraint, mapping old statuses during INSERT
    sqlite.exec(`
      CREATE TABLE todos_new (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        visibility TEXT NOT NULL DEFAULT 'private',
        ${projCol} TEXT NOT NULL,
        channel_id TEXT,
        title TEXT NOT NULL,
        description TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'planned', 'in_progress', 'needs_review', 'done', 'deployed', 'cancelled')),
        upvotes INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        assigned_agent_id TEXT,
        ${jobCol} TEXT,
        created_by TEXT,
        created_by_name TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        is_archived INTEGER NOT NULL DEFAULT 0,
        is_deleted INTEGER NOT NULL DEFAULT 0,
        attachments TEXT
      );
      INSERT INTO todos_new (id, server_id, visibility, ${projCol}, channel_id, title, description, status, upvotes, sort_order, assigned_agent_id, ${jobCol}, created_by, created_by_name, created_at, updated_at, completed_at, is_archived, is_deleted, attachments)
        SELECT id, server_id, 'private', ${projCol}, channel_id, title, description,
          CASE status
            WHEN 'open' THEN 'pending'
            WHEN 'rejected' THEN 'cancelled'
            WHEN 'review' THEN 'planned'
            WHEN 'archived' THEN 'done'
            ELSE status
          END,
          upvotes, COALESCE(sort_order, 0), assigned_agent_id, ${jobCol}, created_by, created_by_name, created_at, updated_at, completed_at,
          CASE WHEN status = 'archived' THEN 1 ELSE COALESCE(is_archived, 0) END,
          COALESCE(is_deleted, 0),
          attachments
        FROM todos;
      DROP TABLE todos;
      ALTER TABLE todos_new RENAME TO todos;
    `);

    // Recreate indexes
    const projIdxCol = projCol === 'project_id' ? 'project_id' : 'tank_id';
    const projIdxName = projCol === 'project_id' ? 'idx_todos_project_id' : 'idx_todos_tank_id';
    sqlite.exec(`
      CREATE INDEX IF NOT EXISTS idx_todos_server_id ON todos(server_id);
      CREATE INDEX IF NOT EXISTS ${projIdxName} ON todos(${projIdxCol});
      CREATE INDEX IF NOT EXISTS idx_todos_status ON todos(status);
    `);

    sqlite.exec('COMMIT');
    console.log('[DB] Todo status CHECK constraint updated successfully');
  } catch (err) {
    sqlite.exec('ROLLBACK');
    console.error('[DB] Failed to migrate todo statuses:', err);
  } finally {
    sqlite.pragma('foreign_keys = ON');
  }
}

/**
 * Fix entity IDs that contain base64url characters (_ or -) in their random part.
 *
 * Root cause: generateId() used base64url encoding which includes '_' and '-'.
 * These characters in the random portion of IDs cause problems:
 *   - '_' right after prefix creates ch__xxx which gets mangled in transport → 404s
 *   - '_' or '-' anywhere creates ambiguous IDs that can break URL parsing
 *
 * Fix: replace all '_' with 'X' and '-' with 'Y' in the random part of each ID.
 * This is safe because the new generateId uses alphanumeric-only characters.
 * The migration is idempotent — already-clean IDs are skipped.
 */
function fixDoubleUnderscoreIds(sqlite: Database.Database): void {
  // All known prefixes and the tables/columns that store or reference them
  const idMappings: Array<{
    prefix: string;
    primaryTable: string;
    primaryColumn: string;
    references: Array<{ table: string; column: string }>;
  }> = [
    {
      prefix: 'ch_',
      primaryTable: 'chat_channels',
      primaryColumn: 'id',
      references: [
        { table: 'agent_runtime', column: 'channel_id' },
        { table: 'chat_channel_messages', column: 'channel_id' },
        { table: 'chat_channel_messages', column: 'agent_channel_id' },
        { table: 'channel_agents', column: 'channel_id' },
        { table: 'channel_agents', column: 'agent_channel_id' },
        { table: 'channel_role_overrides', column: 'channel_id' },
      ],
    },
    {
      prefix: 'agent_',
      primaryTable: 'agents',
      primaryColumn: 'id',
      references: [
        { table: 'conversations', column: 'agent_id' },
        { table: 'agent_compression_state', column: 'agent_id' },
        { table: 'agent_role_overrides', column: 'agent_id' },
      ],
    },
    {
      prefix: 'cat_',
      primaryTable: 'categories',
      primaryColumn: 'id',
      references: [
        { table: 'agents', column: 'category_id' },
        { table: 'chat_channels', column: 'category_id' },
        { table: 'category_role_overrides', column: 'category_id' },
      ],
    },
    {
      prefix: 'conv_',
      primaryTable: 'conversations',
      primaryColumn: 'id',
      references: [
        { table: 'messages', column: 'conversation_id' },
      ],
    },
    {
      prefix: 'role_',
      primaryTable: 'server_roles',
      primaryColumn: 'id',
      references: [
        { table: 'user_roles', column: 'role_id' },
        { table: 'channel_role_overrides', column: 'role_id' },
        { table: 'category_role_overrides', column: 'role_id' },
        { table: 'agent_role_overrides', column: 'role_id' },
      ],
    },
    {
      prefix: 'cmsg_',
      primaryTable: 'chat_channel_messages',
      primaryColumn: 'id',
      references: [],
    },
    {
      prefix: 'msg_',
      primaryTable: 'messages',
      primaryColumn: 'id',
      references: [],
    },
    {
      prefix: 'inv_',
      primaryTable: 'invite_links',
      primaryColumn: 'id',
      references: [],
    },
    {
      prefix: 'pset_',
      primaryTable: 'server_settings',
      primaryColumn: 'id',
      references: [],
    },
    {
      prefix: 'ur_',
      primaryTable: 'user_roles',
      primaryColumn: 'id',
      references: [],
    },
    {
      prefix: 'cro_',
      primaryTable: 'channel_role_overrides',
      primaryColumn: 'id',
      references: [],
    },
    {
      prefix: 'cato_',
      primaryTable: 'category_role_overrides',
      primaryColumn: 'id',
      references: [],
    },
    {
      prefix: 'ago_',
      primaryTable: 'agent_role_overrides',
      primaryColumn: 'id',
      references: [],
    },
  ];

  let totalFixed = 0;

  // Disable FK constraints once for the entire migration
  sqlite.pragma('foreign_keys = OFF');
  try {
    for (const mapping of idMappings) {
      // Check if primary table exists
      const tableExists = sqlite.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name=?"
      ).get(mapping.primaryTable);
      if (!tableExists) continue;

      // Get all rows with this prefix
      const allRows = sqlite.prepare(
        `SELECT ${mapping.primaryColumn} FROM ${mapping.primaryTable} WHERE ${mapping.primaryColumn} LIKE ?`
      ).all(`${mapping.prefix}%`) as Array<Record<string, string>>;

      for (const row of allRows) {
        const oldId = row[mapping.primaryColumn];
        const randomPart = oldId.slice(mapping.prefix.length);

        // Check if the random part contains _ or - (base64url artifacts)
        if (!randomPart.includes('_') && !randomPart.includes('-')) continue;

        // Replace all _ with X and - with Y in the random part
        const newRandom = randomPart.replace(/_/g, 'X').replace(/-/g, 'Y');
        const newId = mapping.prefix + newRandom;

        // Skip if no change (shouldn't happen given the check above, but be safe)
        if (newId === oldId) continue;

        // Check that newId doesn't already exist
        const conflict = sqlite.prepare(
          `SELECT ${mapping.primaryColumn} FROM ${mapping.primaryTable} WHERE ${mapping.primaryColumn} = ?`
        ).get(newId);
        if (conflict) {
          console.warn(`[DB] ID fix: skipping ${oldId} → ${newId} (conflict exists)`);
          continue;
        }

        console.log(`[DB] Running migration: fixing base64url ID ${oldId} → ${newId}`);

        sqlite.transaction(() => {
          // Update all foreign key references first
          for (const ref of mapping.references) {
            const refTableExists = sqlite.prepare(
              "SELECT name FROM sqlite_master WHERE type='table' AND name=?"
            ).get(ref.table);
            if (!refTableExists) continue;

            sqlite.prepare(
              `UPDATE ${ref.table} SET ${ref.column} = ? WHERE ${ref.column} = ?`
            ).run(newId, oldId);
          }

          // Update primary key
          sqlite.prepare(
            `UPDATE ${mapping.primaryTable} SET ${mapping.primaryColumn} = ? WHERE ${mapping.primaryColumn} = ?`
          ).run(newId, oldId);
        })();

        totalFixed++;
      }
    }
  } finally {
    sqlite.pragma('foreign_keys = ON');
  }

  if (totalFixed > 0) {
    console.log(`[DB] Fixed ${totalFixed} ID(s) with base64url characters`);
  }
}

/**
 * Remove the legacy agents shadow table.
 * Recreates conversations, agent_compression_state, and agent_role_overrides
 * with FK pointing to chat_channels(id) instead of agents(id).
 */
function removeAgentsShadowTable(sqlite: Database.Database): void {
  const agentsTable = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agents'").all();
  if (agentsTable.length === 0) return; // Already migrated

  console.log('[DB] Running migration: removing agents shadow table (FK → chat_channels)');

  sqlite.pragma('foreign_keys = OFF');
  try {
    sqlite.exec('BEGIN TRANSACTION');

    // Recreate conversations with FK to chat_channels
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS conversations_new (
        id TEXT PRIMARY KEY,
        agent_id TEXT REFERENCES chat_channels(id) ON DELETE CASCADE,
        title TEXT,
        created_at INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO conversations_new SELECT id, agent_id, title, created_at FROM conversations;
      DROP TABLE IF EXISTS conversations;
      ALTER TABLE conversations_new RENAME TO conversations;
      CREATE INDEX IF NOT EXISTS idx_conversations_agent_id ON conversations(agent_id);
    `);

    // Recreate agent_compression_state with FK to chat_channels
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS agent_compression_state_new (
        agent_id TEXT PRIMARY KEY REFERENCES chat_channels(id) ON DELETE CASCADE,
        last_summarized_index INTEGER NOT NULL DEFAULT 0,
        last_masking_message_count INTEGER NOT NULL DEFAULT 0,
        total_compressions INTEGER NOT NULL DEFAULT 0,
        last_compression_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO agent_compression_state_new SELECT * FROM agent_compression_state;
      DROP TABLE IF EXISTS agent_compression_state;
      ALTER TABLE agent_compression_state_new RENAME TO agent_compression_state;
    `);

    // Recreate agent_role_overrides with FK to chat_channels
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS agent_role_overrides_new (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
        role_id TEXT NOT NULL REFERENCES server_roles(id) ON DELETE CASCADE,
        allow TEXT NOT NULL,
        deny TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO agent_role_overrides_new SELECT * FROM agent_role_overrides;
      DROP TABLE IF EXISTS agent_role_overrides;
      ALTER TABLE agent_role_overrides_new RENAME TO agent_role_overrides;
      CREATE INDEX IF NOT EXISTS idx_agent_overrides_agent_id ON agent_role_overrides(agent_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_overrides_unique ON agent_role_overrides(agent_id, role_id);
    `);

    // Drop the agents table and its indexes
    sqlite.exec(`
      DROP INDEX IF EXISTS idx_agents_status;
      DROP INDEX IF EXISTS idx_agents_group_id;
      DROP INDEX IF EXISTS idx_agents_server_id;
      DROP INDEX IF EXISTS idx_agents_runtime;
      DROP INDEX IF EXISTS idx_agents_category_id;
      DROP TABLE IF EXISTS agents;
    `);

    sqlite.exec('COMMIT');
    console.log('[DB] agents shadow table removed successfully');
  } catch (err) {
    sqlite.exec('ROLLBACK');
    console.error('[DB] Failed to remove agents shadow table:', err);
    // Non-fatal — shadow table can remain until next attempt
  } finally {
    sqlite.pragma('foreign_keys = ON');
  }
}

/**
 * Migrate categories → tanks and agent channels → agent entities.
 * Runs once; checks if tanks table is empty before migrating.
 */
function migrateToRedesign(sqlite: Database.Database): void {
  // Only migrate if projects table is empty and categories have data
  // Check both old (tanks) and new (projects) table names
  const projTableName = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='projects'").all().length > 0 ? 'projects' : 'tanks';
  const projCount = (sqlite.prepare(`SELECT COUNT(*) as cnt FROM ${projTableName}`).get() as { cnt: number }).cnt;
  if (projCount > 0) return; // Already migrated

  const catCount = (sqlite.prepare('SELECT COUNT(*) as cnt FROM categories').get() as { cnt: number }).cnt;
  if (catCount === 0) return; // Nothing to migrate

  console.log('[DB] Running redesign migration: categories → projects, agent channels → agent entities');
  const now = Date.now();

  // Use the correct ID prefix based on which table exists
  const useNewNames = projTableName === 'projects';
  const projPrefix = useNewNames ? 'proj_' : 'tank_';

  try {
    sqlite.exec('BEGIN');

    // Migrate categories → projects/tanks
    const categories = sqlite.prepare('SELECT * FROM categories').all() as Array<{
      id: string; server_id: string; name: string; sort_order: number; created_at: number;
    }>;
    const insertProj = sqlite.prepare(
      `INSERT OR IGNORE INTO ${projTableName} (id, server_id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`
    );
    for (const cat of categories) {
      const projId = cat.id.replace(/^cat_/, projPrefix);
      insertProj.run(projId, cat.server_id, cat.name, cat.sort_order, cat.created_at || now, now);
    }

    // Build category→project ID mapping
    const catToProj = new Map<string, string>();
    for (const cat of categories) {
      catToProj.set(cat.id, cat.id.replace(/^cat_/, projPrefix));
    }

    // Migrate agent channels → agent entities
    const agentChannels = sqlite.prepare(
      "SELECT * FROM chat_channels WHERE enabled_features LIKE '%agent%'"
    ).all() as Array<{
      id: string; server_id: string; name: string; description: string | null;
      agent_config: string | null; category_id: string | null; sort_order: number;
      created_by: string | null; created_by_name: string | null;
      created_at: number; updated_at: number | null;
    }>;

    const insertEntity = sqlite.prepare(
      `INSERT OR IGNORE INTO agent_entities
        (id, server_id, name, description, character, system_prompt, model, enabled_tools,
         browser_backend, runtime, config, undeletable, sort_order, created_by, created_by_name,
         created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );

    for (const ch of agentChannels) {
      const entityId = ch.id.replace(/^(ch_|agent_)/, 'ae_');
      let cfg: any = {};
      if (ch.agent_config) {
        try { cfg = JSON.parse(ch.agent_config); } catch {}
      }
      insertEntity.run(
        entityId,
        ch.server_id,
        ch.name,
        ch.description || null,
        cfg.character || null,
        cfg.systemPrompt || null,
        cfg.model || null,
        cfg.enabledToolCategories ? JSON.stringify(cfg.enabledToolCategories) : '[]',
        cfg.browserBackend || null,
        cfg.runtime || 'peonbot',
        cfg.config ? JSON.stringify(cfg.config) : null,
        cfg.undeletable ? 1 : 0,
        ch.sort_order || 0,
        ch.created_by || null,
        ch.created_by_name || null,
        ch.created_at || now,
        ch.updated_at || now,
      );

      // If agent had a category, link to project
      const projId = ch.category_id ? catToProj.get(ch.category_id) : null;
      if (projId) {
        // Update chat_channels to reference the project instead of category
        // (channels now belong to projects via categoryId→projId mapping)
      }
    }

    sqlite.exec('COMMIT');
    console.log(`[DB] Redesign migration complete: ${categories.length} categories → projects, ${agentChannels.length} agent channels → agent entities`);
  } catch (err) {
    sqlite.exec('ROLLBACK');
    console.error('[DB] Redesign migration failed:', err);
  }
}

/**
 * Migrate existing data to typed channels model.
 * For each tank that has todos but no corresponding todo-type channel:
 *   - Creates a todo-type channel under that tank
 *   - Updates all todos for that tank to set channel_id to the new channel
 * For each tank that had a preview_url:
 *   - Creates a browser-type channel under that tank
 * For existing channels with category_id but no tank_id:
 *   - Sets tank_id from category_id (maps categories to tanks via the cat_ → tank_ prefix convention)
 * For channels with no tank association:
 *   - Creates or assigns to a default tank
 *
 * This migration is idempotent — safe to run multiple times.
 */
export function migrateToTypedChannels(sqlite: Database.Database): void {
  // Check if chat_channels has the type column (migration dependency)
  const chatCols = sqlite.pragma('table_info(chat_channels)') as { name: string }[];
  if (!chatCols.some(col => col.name === 'type')) {
    return; // Column migrations haven't run yet
  }
  // Determine project_id column name (tank_id pre-Phase-2, project_id post-Phase-2)
  const projColName = chatCols.some(col => col.name === 'project_id') ? 'project_id' : 'tank_id';
  if (!chatCols.some(col => col.name === projColName)) {
    return; // Column not yet added
  }

  // Check if todos has channel_id column
  const todoCols = sqlite.pragma('table_info(todos)') as { name: string }[];
  const todosHaveChannelId = todoCols.some(col => col.name === 'channel_id');

  const now = Date.now();
  let migrated = false;

  try {
    sqlite.exec('BEGIN');

    // Determine which table name to use for jobs/sessions
    const jobsTableName = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='jobs'").all().length > 0 ? 'jobs' : 'sessions';
    // Determine which table name to use for projects/tanks
    const projsTableName = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='projects'").all().length > 0 ? 'projects' : 'tanks';
    // Determine project_id column in todos
    const todoColsCheck = sqlite.pragma('table_info(todos)') as { name: string }[];
    const todoProjCol = todoColsCheck.some(col => col.name === 'project_id') ? 'project_id' : 'tank_id';
    const todoJobCol = todoColsCheck.some(col => col.name === 'job_id') ? 'job_id' : 'session_id';
    // ID prefix for projects
    const projIdPrefix = projsTableName === 'projects' ? 'proj_' : 'tank_';

    // Snapshot the channels that were PROJECT-LESS at migration entry (project
    // FK NULL or ''). Taken right after BEGIN, before ANY step that mutates a
    // channel's project FK (Step 0/1 category→project mapping, Step 4
    // default-project adoption). Step 7 (projectTabs fold) folds project-owned
    // preview channels EXCEPT those in this set, so a channel that was
    // project-less on entry and only got a project via the legacy rescue logic
    // is treated as standalone and preserved — per design spec §"Migration": "a
    // no-projectId browser channel is preserved (not deleted, not lost)".
    //
    // Inverting the gate (project-less-at-entry instead of had-a-project-at-
    // entry) is required for correctness: Step 3 synthesizes a brand-new
    // browser channel from projects.preview_url *within this transaction* —
    // that channel did not exist when this snapshot was taken, so it is NOT in
    // this project-less set and therefore IS folded, instead of being silently
    // dropped (which permanently lost the legacy preview URL).
    const projectlessChannelIdsAtEntry = new Set(
      (sqlite.prepare(
        `SELECT id FROM chat_channels WHERE ${projColName} IS NULL OR ${projColName} = ''`
      ).all() as Array<{ id: string }>).map(r => r.id)
    );

    // Step 0: Fix session/job-backing channels that were incorrectly assigned a category/project
    // by the uncategorized-channel migration. These should have NULL category_id and project_id.
    const badSessionChannels = sqlite.prepare(
      `SELECT COUNT(*) as cnt FROM chat_channels WHERE (category_id IS NOT NULL OR ${projColName} IS NOT NULL) AND id IN (SELECT channel_id FROM ${jobsTableName} WHERE channel_id IS NOT NULL)`
    ).get() as { cnt: number };
    if (badSessionChannels.cnt > 0) {
      console.log(`[DB] Fixing ${badSessionChannels.cnt} job-backing channel(s) incorrectly assigned to projects/categories`);
      sqlite.prepare(
        `UPDATE chat_channels SET category_id = NULL, ${projColName} = NULL WHERE id IN (SELECT channel_id FROM ${jobsTableName} WHERE channel_id IS NOT NULL)`
      ).run();
      migrated = true;
    }

    // Step 1: For existing channels with category_id but no project_id, map to project_id
    const orphanedChannels = sqlite.prepare(
      `SELECT id, category_id FROM chat_channels WHERE category_id IS NOT NULL AND (${projColName} IS NULL OR ${projColName} = '') AND enabled_features NOT LIKE '%agent%' AND type NOT IN ('agent-edit', 'workflow') AND id NOT IN (SELECT channel_id FROM ${jobsTableName} WHERE channel_id IS NOT NULL)`
    ).all() as Array<{ id: string; category_id: string }>;

    if (orphanedChannels.length > 0) {
      console.log(`[DB] Typed channels migration: mapping ${orphanedChannels.length} channel(s) from category_id to ${projColName}`);
      for (const ch of orphanedChannels) {
        const mappedProjId = ch.category_id.replace(/^cat_/, projIdPrefix);
        const projExists = sqlite.prepare(`SELECT id FROM ${projsTableName} WHERE id = ?`).get(mappedProjId) as { id: string } | undefined;
        if (projExists) {
          sqlite.prepare(`UPDATE chat_channels SET ${projColName} = ? WHERE id = ?`).run(mappedProjId, ch.id);
        } else {
          const directProj = sqlite.prepare(`SELECT id FROM ${projsTableName} WHERE id = ?`).get(ch.category_id) as { id: string } | undefined;
          if (directProj) {
            sqlite.prepare(`UPDATE chat_channels SET ${projColName} = ? WHERE id = ?`).run(ch.category_id, ch.id);
          }
        }
      }
      migrated = true;
    }

    // Step 2: For each project with todos but no todo-type channel, create one and link todos
    if (todosHaveChannelId) {
      const projsWithUnlinkedTodos = sqlite.prepare(`
        SELECT DISTINCT t.id as proj_id, t.server_id
        FROM ${projsTableName} t
        INNER JOIN todos td ON td.${todoProjCol} = t.id AND (td.channel_id IS NULL OR td.channel_id = '')
        WHERE NOT EXISTS (
          SELECT 1 FROM chat_channels ch WHERE ch.${projColName} = t.id AND ch.type = 'todo'
        )
      `).all() as Array<{ proj_id: string; server_id: string }>;

      for (const { proj_id, server_id } of projsWithUnlinkedTodos) {
        const channelId = 'ch_' + randomBytes(12).toString('hex').slice(0, 16);
        sqlite.prepare(`
          INSERT INTO chat_channels (id, server_id, name, type, ${projColName}, enabled_features, is_private, sort_order, created_by, created_by_name, created_at, updated_at)
          VALUES (?, ?, 'todo', 'todo', ?, '[]', 0, 0, 'system', 'System', ?, ?)
        `).run(channelId, server_id, proj_id, now, now);

        sqlite.prepare(`UPDATE todos SET channel_id = ? WHERE ${todoProjCol} = ? AND (channel_id IS NULL OR channel_id = ?)`).run(channelId, proj_id, '');
        console.log(`[DB] Typed channels migration: created todo channel ${channelId} for project ${proj_id}, linked todos`);
        migrated = true;
      }

      // Also handle projects that already have a todo channel but have unlinked todos
      const projsWithTodoChannel = sqlite.prepare(`
        SELECT DISTINCT t.id as proj_id, ch.id as channel_id
        FROM ${projsTableName} t
        INNER JOIN chat_channels ch ON ch.${projColName} = t.id AND ch.type = 'todo'
        INNER JOIN todos td ON td.${todoProjCol} = t.id AND (td.channel_id IS NULL OR td.channel_id = '')
      `).all() as Array<{ proj_id: string; channel_id: string }>;

      for (const { proj_id, channel_id } of projsWithTodoChannel) {
        sqlite.prepare(`UPDATE todos SET channel_id = ? WHERE ${todoProjCol} = ? AND (channel_id IS NULL OR channel_id = ?)`).run(channel_id, proj_id, '');
        console.log(`[DB] Typed channels migration: linked unlinked todos in project ${proj_id} to existing todo channel ${channel_id}`);
        migrated = true;
      }
    }

    // Step 3: For each project that had a preview_url, create a browser-type channel
    const projTableCols = sqlite.pragma(`table_info(${projsTableName})`) as { name: string }[];
    if (projTableCols.some(col => col.name === 'preview_url')) {
      const projsWithPreview = sqlite.prepare(`
        SELECT id, server_id, preview_url FROM ${projsTableName}
        WHERE preview_url IS NOT NULL AND preview_url != ''
        AND NOT EXISTS (
          SELECT 1 FROM chat_channels ch WHERE ch.${projColName} = ${projsTableName}.id AND ch.type = 'browser'
        )
      `).all() as Array<{ id: string; server_id: string; preview_url: string }>;

      for (const proj of projsWithPreview) {
        const channelId = 'ch_' + randomBytes(12).toString('hex').slice(0, 16);
        sqlite.prepare(`
          INSERT INTO chat_channels (id, server_id, name, type, ${projColName}, preview_url, enabled_features, is_private, sort_order, created_by, created_by_name, created_at, updated_at)
          VALUES (?, ?, 'browser', 'browser', ?, ?, '[]', 0, 1, 'system', 'System', ?, ?)
        `).run(channelId, proj.server_id, proj.id, proj.preview_url, now, now);
        // Clear preview_url on the project so this migration doesn't recreate the channel if the user deletes it
        sqlite.prepare(`UPDATE ${projsTableName} SET preview_url = NULL WHERE id = ?`).run(proj.id);
        console.log(`[DB] Typed channels migration: created browser channel ${channelId} for project ${proj.id} with URL ${proj.preview_url}`);
        migrated = true;
      }
    }

    // Step 4: Channels with no project association — assign to first project or create a default one
    const unassignedChannels = sqlite.prepare(`
      SELECT id, server_id FROM chat_channels
      WHERE (${projColName} IS NULL OR ${projColName} = '')
      AND enabled_features NOT LIKE '%agent%'
      AND type NOT IN ('agent-edit', 'workflow')
    `).all() as Array<{ id: string; server_id: string }>;

    if (unassignedChannels.length > 0) {
      // Group by server_id
      const byServer = new Map<string, string[]>();
      for (const ch of unassignedChannels) {
        const list = byServer.get(ch.server_id) || [];
        list.push(ch.id);
        byServer.set(ch.server_id, list);
      }

      for (const [serverId, channelIds] of byServer) {
        // Find or create a default project for this server
        let defaultProj = sqlite.prepare(
          `SELECT id FROM ${projsTableName} WHERE server_id = ? ORDER BY sort_order ASC LIMIT 1`
        ).get(serverId) as { id: string } | undefined;

        if (!defaultProj) {
          const newProjId = projIdPrefix + randomBytes(12).toString('hex').slice(0, 16);
          sqlite.prepare(
            `INSERT INTO ${projsTableName} (id, server_id, name, sort_order, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)`
          ).run(newProjId, serverId, 'General', now, now);
          defaultProj = { id: newProjId };
          console.log(`[DB] Typed channels migration: created default project ${newProjId} for server ${serverId}`);
        }

        for (const chId of channelIds) {
          sqlite.prepare(`UPDATE chat_channels SET ${projColName} = ? WHERE id = ?`).run(defaultProj.id, chId);
        }
        console.log(`[DB] Typed channels migration: assigned ${channelIds.length} orphaned channel(s) to project ${defaultProj.id}`);
        migrated = true;
      }
    }

    // Step 5: Fix type field on existing channels that should be browser/todo
    // Channels named 'browser' or with 'preview' feature should be type='browser'
    const browserFixed = sqlite.prepare(`
      UPDATE chat_channels SET type = 'browser'
      WHERE type = 'chat'
      AND (name = 'browser' OR enabled_features LIKE '%preview%')
    `).run();
    if (browserFixed.changes > 0) {
      console.log(`[DB] Typed channels migration: fixed type to 'browser' on ${browserFixed.changes} channel(s)`);
      migrated = true;
    }

    // Channels named 'todo' should be type='todo'
    const todoFixed = sqlite.prepare(`
      UPDATE chat_channels SET type = 'todo'
      WHERE type = 'chat'
      AND name = 'todo'
      AND enabled_features NOT LIKE '%agent%'
    `).run();
    if (todoFixed.changes > 0) {
      console.log(`[DB] Typed channels migration: fixed type to 'todo' on ${todoFixed.changes} channel(s)`);
      migrated = true;
    }

    // Step 5b: Restore the 'preview' feature on preview-capable rows whose
    // enabled_features drifted out of sync. Affects pre-March-2026 channels
    // that got a previewUrl bolted on via the settings UI without the feature
    // (the legacy update path didn't reconcile), as well as browser-typed
    // channels created via the modal before CHANNEL_TYPE_FEATURES.browser
    // included 'preview'. The client's Startup section gate keys off this
    // feature; without it the UI is hidden even when previewUrl is set.
    //
    // Done in JS because enabled_features is JSON; naive SQL string ops on
    // JSON arrays are unsafe (whitespace, ordering, partial-match risks).
    const driftedPreviewRows = sqlite.prepare(`
      SELECT id, enabled_features FROM chat_channels
      WHERE (preview_url IS NOT NULL OR type = 'browser')
      AND (enabled_features IS NULL OR enabled_features NOT LIKE '%"preview"%')
    `).all() as Array<{ id: string; enabled_features: string | null }>;
    if (driftedPreviewRows.length > 0) {
      const updateStmt = sqlite.prepare(`UPDATE chat_channels SET enabled_features = ? WHERE id = ?`);
      let repaired = 0;
      for (const row of driftedPreviewRows) {
        let features: string[];
        try {
          const parsed = row.enabled_features ? JSON.parse(row.enabled_features) : null;
          features = Array.isArray(parsed) ? parsed : ['chat'];
        } catch {
          features = ['chat'];
        }
        if (features.includes('preview')) continue; // defense in depth
        features.push('preview');
        updateStmt.run(JSON.stringify(features), row.id);
        repaired++;
      }
      if (repaired > 0) {
        console.log(`[DB] Typed channels migration: restored 'preview' feature on ${repaired} preview-capable channel(s)`);
        migrated = true;
      }
    }

    // Step 6: Create files-type channel for each project that doesn't have one
    const projsWithoutFiles = sqlite.prepare(`
      SELECT id, server_id FROM ${projsTableName}
      WHERE NOT EXISTS (
        SELECT 1 FROM chat_channels ch WHERE ch.${projColName} = ${projsTableName}.id AND ch.type = 'files'
      )
    `).all() as Array<{ id: string; server_id: string }>;

    for (const proj of projsWithoutFiles) {
      const channelId = 'ch_' + randomBytes(12).toString('hex').slice(0, 16);
      sqlite.prepare(`
        INSERT INTO chat_channels (id, server_id, name, type, ${projColName}, enabled_features, is_private, sort_order, created_by, created_by_name, created_at, updated_at)
        VALUES (?, ?, 'files', 'files', ?, '[]', 0, 2, 'system', 'System', ?, ?)
      `).run(channelId, proj.server_id, proj.id, now, now);
      console.log(`[DB] Typed channels migration: created files channel ${channelId} for project ${proj.id}`);
      migrated = true;
    }

    // Step 7: Fold each project's own preview/browser channel(s) into
    // projects.tabs (prefixed with the intrinsic folder + activity tabs) and
    // delete the channel. One-time per project: the `tabs IS NULL OR tabs = ''`
    // filter is the idempotency guard, so re-runs on every boot are no-ops.
    // Only channels whose project FK = the project id are matched, EXCEPT
    // channels that were project-less at migration entry
    // (projectlessChannelIdsAtEntry) — a channel that was project-less on entry
    // and only got adopted by the legacy rescue steps above is treated as
    // standalone and preserved. A Step-3-synthesized browser channel was not
    // project-less at entry (it did not exist), so it IS folded. todo/files
    // channels are never matched by the preview predicate.
    const step7ProjCols = sqlite.pragma(`table_info(${projsTableName})`) as { name: string }[];
    if (step7ProjCols.some(col => col.name === 'tabs')) {
      const projsToFold = sqlite.prepare(
        `SELECT id FROM ${projsTableName} WHERE tabs IS NULL OR tabs = ''`
      ).all() as Array<{ id: string }>;

      for (const proj of projsToFold) {
        const previewChannels = (sqlite.prepare(`
          SELECT * FROM chat_channels
          WHERE ${projColName} = ?
            AND type NOT IN ('todo', 'files', 'workflow', 'agent-edit')
            AND (type = 'browser' OR enabled_features LIKE '%"preview"%' OR (preview_url IS NOT NULL AND preview_url != ''))
          ORDER BY sort_order, created_at
        `).all(proj.id) as Array<{
          id: string;
          preview_url: string | null;
          agent_config: string | null;
        }>).filter(row => !projectlessChannelIdsAtEntry.has(row.id));

        const tabs: Array<Record<string, unknown>> = [
          { id: 'folder', type: 'folder' },
          { id: 'activity', type: 'activity' },
        ];
        for (const row of previewChannels) {
          let agentConfig: unknown = null;
          if (row.agent_config) {
            try { agentConfig = JSON.parse(row.agent_config); } catch { agentConfig = null; }
          }
          const entries = resolvePreviewStartups({
            id: row.id,
            previewUrl: row.preview_url ?? null,
            agentConfig,
          } as never);
          for (const e of entries) tabs.push(e as unknown as Record<string, unknown>);
        }

        sqlite.prepare(
          `UPDATE ${projsTableName} SET tabs = ?, updated_at = ? WHERE id = ?`
        ).run(JSON.stringify(tabs), now, proj.id);

        for (const row of previewChannels) {
          sqlite.prepare(`DELETE FROM chat_channels WHERE id = ?`).run(row.id);
        }

        if (previewChannels.length > 0) {
          console.log(`[DB] projectTabs migration: folded ${previewChannels.length} preview channel(s) into project ${proj.id}`);
          migrated = true;
        }
      }
    }

    // Step 8: Enforce the invariant that internal machinery channels are never
    // bucketed into a project/category. The per-agent template-editor thread
    // (`__editor:<id>`, type 'agent-edit') and per-job workflow channels (type
    // 'workflow') are resolved directly by id, never listed. Earlier boots'
    // Step-1/Step-4 backfills (before the exclusions above) wrongly assigned
    // them a default project, which surfaced them as bogus navigable sidebar
    // pills. This idempotent repair clears those assignments; it is a no-op once
    // the data is clean.
    const machineryRepair = sqlite.prepare(
      `UPDATE chat_channels SET ${projColName} = NULL, category_id = NULL
       WHERE type IN ('agent-edit', 'workflow')
       AND (${projColName} IS NOT NULL OR category_id IS NOT NULL)`
    ).run();
    if (machineryRepair.changes > 0) {
      console.log(`[DB] Typed channels migration: cleared project/category on ${machineryRepair.changes} internal machinery channel(s)`);
      migrated = true;
    }

    // Step 9: the same machinery channels are not chat surfaces, so no agent is
    // a member of one. Their NULL enabled_features read as the chat default,
    // and the agent auto-link used to add every agent to every one of them —
    // 96% of channel_agents on the dogfood workspace, ~1,000 links (and as
    // many membership broadcasts) per job created. Idempotent, like Step 8.
    const hasChannelAgents = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='channel_agents'").get();
    if (hasChannelAgents) {
      const linkRepair = sqlite.prepare(
        `DELETE FROM channel_agents
         WHERE channel_id IN (SELECT id FROM chat_channels WHERE type IN ('agent-edit', 'workflow'))`
      ).run();
      if (linkRepair.changes > 0) {
        console.log(`[DB] Typed channels migration: removed ${linkRepair.changes} agent link(s) into internal machinery channels`);
        migrated = true;
      }
    }

    sqlite.exec('COMMIT');
    if (migrated) {
      console.log('[DB] Typed channels migration complete');
    }
  } catch (err) {
    sqlite.exec('ROLLBACK');
    console.error('[DB] Typed channels migration failed:', err);
  }
}

/**
 * One-time data migration: archive orphan standalone chat channels.
 *
 * Standalone chat channels are being removed from the product. A standalone chat
 * channel is one with `type='chat'` that is NOT a job's backing channel (no
 * `jobs.channel_id` points at it). Those are ARCHIVED (a soft-delete: we set
 * `archived_at` to a timestamp) rather than deleted, so the data stays
 * recoverable. Per product decision, ALL standalone chat channels are archived
 * regardless of `project_id` (server-level chats with NULL project_id included).
 *
 * Idempotent: only touches rows with `archived_at IS NULL`, so re-running it
 * never re-stamps an already-archived row. Transaction-wrapped. If the
 * `archived_at` column does not exist yet (pre-Step-1 shape), it is a no-op.
 */
export function migrateArchiveOrphanChatChannels(sqlite: Database.Database): void {
  const chatCols = sqlite.pragma('table_info(chat_channels)') as { name: string }[];
  if (!chatCols.some(col => col.name === 'archived_at')) {
    return; // archived_at column hasn't been added yet
  }

  // Determine which table backs jobs (jobs post-Phase-2, sessions before).
  const jobsTableName = sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='jobs'")
    .all().length > 0
    ? 'jobs'
    : 'sessions';

  try {
    sqlite.exec('BEGIN');

    const now = Date.now();
    const result = sqlite
      .prepare(
        `UPDATE chat_channels
            SET archived_at = ?
          WHERE type = 'chat'
            AND archived_at IS NULL
            AND id NOT IN (SELECT channel_id FROM ${jobsTableName} WHERE channel_id IS NOT NULL)`,
      )
      .run(now);

    sqlite.exec('COMMIT');

    if (result.changes > 0) {
      console.log(`[DB] Archived ${result.changes} orphan standalone chat channel(s)`);
    }
  } catch (err) {
    sqlite.exec('ROLLBACK');
    console.error('[DB] Archive orphan chat channels migration failed:', err);
  }
}

/**
 * Phase 2 migration: Rename tanks→projects, sessions→jobs, and all related
 * tables, columns, ID prefixes, and permission JSON blobs.
 *
 * This migration is idempotent — it checks if old tables exist before running.
 */
function migrateRenameTablesPhase2(sqlite: Database.Database): void {
  // Guard: only run if old tables still exist
  const hasTanks = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='tanks'").all().length > 0;
  const hasSessions = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").all().length > 0;
  const hasTankOverrides = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='tank_role_overrides'").all().length > 0;
  const hasSessionConvos = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_conversations'").all().length > 0;
  const hasSessionMsgs = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_messages'").all().length > 0;
  const hasSessionCompression = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_compression_state'").all().length > 0;

  if (!hasTanks && !hasSessions && !hasTankOverrides && !hasSessionConvos && !hasSessionMsgs && !hasSessionCompression) {
    return; // Already migrated
  }

  console.log('[DB] Running Phase 2 migration: tanks→projects, sessions→jobs');

  sqlite.pragma('foreign_keys = OFF');
  try {
    sqlite.exec('BEGIN TRANSACTION');

    // -----------------------------------------------------------------------
    // 1. tanks → projects
    // -----------------------------------------------------------------------
    if (hasTanks) {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS projects (
          id TEXT PRIMARY KEY,
          server_id TEXT NOT NULL,
          name TEXT NOT NULL,
          description TEXT,
          icon TEXT,
          color TEXT,
          github_repo TEXT,
          github_branch TEXT DEFAULT 'main',
          project_path TEXT,
          preview_url TEXT,
          starting_folder TEXT,
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT OR IGNORE INTO projects SELECT
          REPLACE(id, 'tank_', 'proj_'),
          server_id, name, description, icon, color, github_repo, github_branch,
          project_path, preview_url, starting_folder, sort_order, created_at, updated_at
        FROM tanks;
        DROP TABLE tanks;
      `);
      console.log('[DB] Phase 2: tanks → projects (done)');
    }

    // -----------------------------------------------------------------------
    // 2. tank_role_overrides → project_role_overrides
    // -----------------------------------------------------------------------
    if (hasTankOverrides) {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS project_role_overrides (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          role_id TEXT NOT NULL REFERENCES server_roles(id) ON DELETE CASCADE,
          allow TEXT NOT NULL,
          deny TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        INSERT OR IGNORE INTO project_role_overrides SELECT
          id,
          REPLACE(tank_id, 'tank_', 'proj_'),
          role_id, allow, deny, created_at
        FROM tank_role_overrides;
        DROP TABLE tank_role_overrides;
      `);
      console.log('[DB] Phase 2: tank_role_overrides → project_role_overrides (done)');
    }

    // -----------------------------------------------------------------------
    // 3. sessions → jobs
    // -----------------------------------------------------------------------
    if (hasSessions) {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS jobs (
          id TEXT PRIMARY KEY,
          server_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          todo_id TEXT,
          name TEXT,
          status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'working', 'needs_help', 'running', 'completed', 'paused')),
          status_summary TEXT,
          objective TEXT,
          result TEXT,
          error TEXT,
          current_node TEXT,
          current_node_type TEXT,
          active_modality TEXT CHECK (active_modality IS NULL OR active_modality IN ('browser', 'terminal', 'ssh', 'files', 'chat')),
          execution_type TEXT CHECK (execution_type IS NULL OR execution_type IN ('local', 'ssh', 'cloud')),
          git_branch TEXT,
          git_worktree_path TEXT,
          preview_url TEXT,
          preview_port INTEGER,
          last_seen INTEGER,
          openclaw_port INTEGER,
          openclaw_pid INTEGER,
          next_check_at INTEGER,
          summary TEXT,
          config_snapshot TEXT,
          channel_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          closed_at INTEGER
        );
        INSERT OR IGNORE INTO jobs SELECT
          REPLACE(id, 'session_', 'job_'),
          server_id,
          REPLACE(tank_id, 'tank_', 'proj_'),
          agent_id, todo_id, name, status, status_summary,
          objective, result, error, current_node, current_node_type,
          active_modality, execution_type, git_branch, git_worktree_path,
          preview_url, preview_port, last_seen, openclaw_port, openclaw_pid,
          next_check_at, summary, config_snapshot, channel_id,
          created_at, updated_at, closed_at
        FROM sessions;
        DROP TABLE sessions;
      `);
      console.log('[DB] Phase 2: sessions → jobs (done)');
    }

    // -----------------------------------------------------------------------
    // 4. session_conversations → job_conversations
    // -----------------------------------------------------------------------
    if (hasSessionConvos) {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS job_conversations (
          id TEXT PRIMARY KEY,
          job_id TEXT NOT NULL,
          title TEXT,
          created_at INTEGER NOT NULL
        );
        INSERT OR IGNORE INTO job_conversations SELECT
          id,
          REPLACE(session_id, 'session_', 'job_'),
          title, created_at
        FROM session_conversations;
        DROP TABLE session_conversations;
      `);
      console.log('[DB] Phase 2: session_conversations → job_conversations (done)');
    }

    // -----------------------------------------------------------------------
    // 5. session_messages → job_messages
    // -----------------------------------------------------------------------
    if (hasSessionMsgs) {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS job_messages (
          id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL,
          role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
          content TEXT NOT NULL,
          metadata TEXT,
          created_at INTEGER NOT NULL
        );
        INSERT OR IGNORE INTO job_messages SELECT * FROM session_messages;
        DROP TABLE session_messages;
      `);
      console.log('[DB] Phase 2: session_messages → job_messages (done)');
    }

    // -----------------------------------------------------------------------
    // 6. session_compression_state → job_compression_state
    // -----------------------------------------------------------------------
    if (hasSessionCompression) {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS job_compression_state (
          job_id TEXT PRIMARY KEY,
          last_summarized_index INTEGER NOT NULL DEFAULT 0,
          last_masking_message_count INTEGER NOT NULL DEFAULT 0,
          total_compressions INTEGER NOT NULL DEFAULT 0
        );
        INSERT OR IGNORE INTO job_compression_state SELECT
          REPLACE(session_id, 'session_', 'job_'),
          last_summarized_index, last_masking_message_count, total_compressions
        FROM session_compression_state;
        DROP TABLE session_compression_state;
      `);
      console.log('[DB] Phase 2: session_compression_state → job_compression_state (done)');
    }

    // -----------------------------------------------------------------------
    // 7. Rename columns in chat_channels and todos
    // -----------------------------------------------------------------------
    const chatCols = sqlite.pragma('table_info(chat_channels)') as { name: string }[];
    if (chatCols.some(col => col.name === 'tank_id') && !chatCols.some(col => col.name === 'project_id')) {
      sqlite.exec('ALTER TABLE chat_channels RENAME COLUMN tank_id TO project_id');
      console.log('[DB] Phase 2: chat_channels.tank_id → project_id (done)');
    } else if (chatCols.some(col => col.name === 'tank_id') && chatCols.some(col => col.name === 'project_id')) {
      // Both columns exist — copy data from tank_id to project_id where project_id is null, then drop tank_id
      sqlite.exec(`UPDATE chat_channels SET project_id = tank_id WHERE project_id IS NULL AND tank_id IS NOT NULL`);
      // SQLite doesn't support DROP COLUMN before 3.35.0, so just leave tank_id as-is
      console.log('[DB] Phase 2: chat_channels has both tank_id and project_id — merged data');
    }

    const todoCols = sqlite.pragma('table_info(todos)') as { name: string }[];
    if (todoCols.some(col => col.name === 'tank_id') && !todoCols.some(col => col.name === 'project_id')) {
      sqlite.exec('ALTER TABLE todos RENAME COLUMN tank_id TO project_id');
      console.log('[DB] Phase 2: todos.tank_id → project_id (done)');
    } else if (todoCols.some(col => col.name === 'tank_id') && todoCols.some(col => col.name === 'project_id')) {
      sqlite.exec(`UPDATE todos SET project_id = tank_id WHERE project_id IS NULL AND tank_id IS NOT NULL`);
      console.log('[DB] Phase 2: todos has both tank_id and project_id — merged data');
    }
    if (todoCols.some(col => col.name === 'session_id') && !todoCols.some(col => col.name === 'job_id')) {
      sqlite.exec('ALTER TABLE todos RENAME COLUMN session_id TO job_id');
      console.log('[DB] Phase 2: todos.session_id → job_id (done)');
    } else if (todoCols.some(col => col.name === 'session_id') && todoCols.some(col => col.name === 'job_id')) {
      sqlite.exec(`UPDATE todos SET job_id = session_id WHERE job_id IS NULL AND session_id IS NOT NULL`);
      console.log('[DB] Phase 2: todos has both session_id and job_id — merged data');
    }

    // -----------------------------------------------------------------------
    // 8. Update FK ID prefixes in remaining tables
    // -----------------------------------------------------------------------
    // tank_* → proj_* in all project_id columns
    sqlite.exec(`UPDATE chat_channels SET project_id = REPLACE(project_id, 'tank_', 'proj_') WHERE project_id LIKE 'tank_%'`);
    sqlite.exec(`UPDATE todos SET project_id = REPLACE(project_id, 'tank_', 'proj_') WHERE project_id LIKE 'tank_%'`);

    // session_* → job_* in todos.job_id
    sqlite.exec(`UPDATE todos SET job_id = REPLACE(job_id, 'session_', 'job_') WHERE job_id LIKE 'session_%'`);

    console.log('[DB] Phase 2: FK ID prefixes updated (done)');

    // -----------------------------------------------------------------------
    // 9. Update permission JSON blobs: manage_tank → manage_project
    // -----------------------------------------------------------------------
    sqlite.exec(`UPDATE server_roles SET permissions = REPLACE(permissions, 'manage_tank', 'manage_project') WHERE permissions LIKE '%manage_tank%'`);
    console.log('[DB] Phase 2: permission JSON updated (done)');

    // -----------------------------------------------------------------------
    // 10. Drop old indexes and create new ones
    // -----------------------------------------------------------------------
    // Drop old indexes (IF EXISTS handles cases where they were already removed)
    sqlite.exec(`
      DROP INDEX IF EXISTS idx_tanks_server_id;
      DROP INDEX IF EXISTS idx_sessions_server_id;
      DROP INDEX IF EXISTS idx_sessions_tank_id;
      DROP INDEX IF EXISTS idx_sessions_agent_id;
      DROP INDEX IF EXISTS idx_sessions_status;
      DROP INDEX IF EXISTS idx_session_conversations_session_id;
      DROP INDEX IF EXISTS idx_session_messages_conversation_id;
      DROP INDEX IF EXISTS idx_tank_overrides_tank_id;
      DROP INDEX IF EXISTS idx_tank_overrides_unique;
      DROP INDEX IF EXISTS idx_todos_tank_id;
      DROP INDEX IF EXISTS idx_chat_channels_tank_id;
    `);

    // Create new indexes
    sqlite.exec(`
      CREATE INDEX IF NOT EXISTS idx_projects_server_id ON projects(server_id);
      CREATE INDEX IF NOT EXISTS idx_jobs_server_id ON jobs(server_id);
      CREATE INDEX IF NOT EXISTS idx_jobs_project_id ON jobs(project_id);
      CREATE INDEX IF NOT EXISTS idx_jobs_agent_id ON jobs(agent_id);
      CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
      CREATE INDEX IF NOT EXISTS idx_job_conversations_job_id ON job_conversations(job_id);
      CREATE INDEX IF NOT EXISTS idx_job_messages_conversation_id ON job_messages(conversation_id);
      CREATE INDEX IF NOT EXISTS idx_project_overrides_project_id ON project_role_overrides(project_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_project_overrides_unique ON project_role_overrides(project_id, role_id);
      CREATE INDEX IF NOT EXISTS idx_todos_project_id ON todos(project_id);
      CREATE INDEX IF NOT EXISTS idx_chat_channels_project_id ON chat_channels(project_id);
    `);

    sqlite.exec('COMMIT');
    console.log('[DB] Phase 2 migration complete');
  } catch (err) {
    sqlite.exec('ROLLBACK');
    console.error('[DB] Phase 2 migration failed:', err);
    throw err; // Re-throw — this is a critical migration
  } finally {
    sqlite.pragma('foreign_keys = ON');
  }
}

/**
 * Reset database (for testing)
 */
export function resetDb(): void {
  if (!sqliteInstance) return;

  // agents table may not exist after migration
  const hasAgentsTable = sqliteInstance.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='agents'").all().length > 0;
  sqliteInstance.exec(`
    DELETE FROM invite_links;
    DELETE FROM project_role_overrides;
    DELETE FROM agent_role_overrides;
    DELETE FROM category_role_overrides;
    DELETE FROM channel_role_overrides;
    DELETE FROM user_roles;
    DELETE FROM server_roles;
    DELETE FROM channel_agents;
    DELETE FROM agent_runtime;
    DELETE FROM chat_channel_messages;
    DELETE FROM chat_channels;
    DELETE FROM agent_compression_state;
    DELETE FROM messages;
    DELETE FROM conversations;
    ${hasAgentsTable ? 'DELETE FROM agents;' : ''}
    DELETE FROM categories;
    DELETE FROM agent_groups;
    DELETE FROM server_settings;
    DELETE FROM server_info;
  `);
}

/**
 * Add 'needs_review' to the todos CHECK constraint.
 * Recreates the table only if the constraint exists but lacks 'needs_review'.
 */
/**
 * Rebuild pr_audits so its status CHECK allows 'fixing' (the state a failing
 * audit enters when the user presses "Fix issues" and the coder is reworking
 * the findings). SQLite can't ALTER a CHECK constraint in place, so we recreate
 * the table. No-op when the constraint already lists 'fixing' or the table is
 * absent (fresh DBs get the widened CHECK from CREATE TABLE directly).
 */
export function migratePrAuditsAddFixingStatus(sqlite: Database.Database): void {
  const createSql = sqlite.prepare(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='pr_audits'",
  ).get() as { sql: string } | undefined;
  if (!createSql?.sql) return;
  if (createSql.sql.includes("'fixing'")) return;

  console.log('[DB] Running migration: adding fixing to pr_audits status CHECK constraint');
  // A table REBUILD copies an explicit column list, so any column not named here
  // is silently dropped. `head_sha` is normally added after this runs (callers
  // order it that way), but ordering is not something a rebuild should depend on
  // — carry the column whenever the source already has it.
  const hasHeadSha = (sqlite.pragma('table_info(pr_audits)') as { name: string }[])
    .some((c) => c.name === 'head_sha');
  const headShaDdl = hasHeadSha ? '        head_sha TEXT,\n' : '';
  // Name the columns on BOTH sides of the copy. `INSERT INTO t SELECT …` maps
  // positionally, so an optional column silently shifts every column after it
  // into the wrong slot; an explicit list cannot.
  const copied = [
    'id', 'project_id', 'pr_number', 'status', 'verdict', 'summary', 'issues', 'error',
    'triggered_by', 'job_id', 'head_ref', ...(hasHeadSha ? ['head_sha'] : []),
    'model', 'created_at', 'updated_at',
  ].join(', ');
  sqlite.pragma('foreign_keys = OFF');
  try {
    sqlite.exec('BEGIN TRANSACTION');
    sqlite.exec(`
      CREATE TABLE pr_audits_new (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'error', 'fixing')),
        verdict TEXT CHECK (verdict IN ('pass', 'fail')),
        summary TEXT,
        issues TEXT,
        error TEXT,
        triggered_by TEXT NOT NULL CHECK (triggered_by IN ('auto', 'manual')),
        job_id TEXT,
        head_ref TEXT,
${headShaDdl}        model TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO pr_audits_new (${copied})
        SELECT ${copied} FROM pr_audits;
      DROP TABLE pr_audits;
      ALTER TABLE pr_audits_new RENAME TO pr_audits;
      CREATE UNIQUE INDEX IF NOT EXISTS pr_audits_project_pr_idx
        ON pr_audits(project_id, pr_number);
    `);
    sqlite.exec('COMMIT');
  } catch (e) {
    sqlite.exec('ROLLBACK');
    throw e;
  } finally {
    sqlite.pragma('foreign_keys = ON');
  }
}

function migrateAddNeedsReviewStatus(sqlite: Database.Database): void {
  const todosTable = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='todos'").all();
  if (todosTable.length === 0) return;

  const createSql = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='todos'").get() as { sql: string } | undefined;
  if (!createSql?.sql) return;
  // Already has needs_review or doesn't have a CHECK constraint we recognize
  if (createSql.sql.includes("'needs_review'")) return;
  if (!createSql.sql.includes("'cancelled'")) return;
  // A CHECK with 'reviewed' is the post-vocabulary-rename constraint
  // (migrateAddReviewedMergedStatuses), which deliberately retired
  // needs_review. Re-adding it here would loop with that migration on every
  // boot — and this rebuild's hardcoded column list would destroy every
  // column added since (canonical_task_id, type/schedule/timezone, …).
  if (createSql.sql.includes("'reviewed'")) return;

  console.log('[DB] Running migration: adding needs_review to todos CHECK constraint');

  // Check which columns exist in the old table so we can handle missing ones
  const columns = (sqlite.pragma('table_info(todos)') as { name: string }[]).map(c => c.name);
  const hasIsArchived = columns.includes('is_archived');
  const hasIsDeleted = columns.includes('is_deleted');
  const hasSortOrder = columns.includes('sort_order');
  const hasAttachments = columns.includes('attachments');

  // Determine column names (pre-Phase-2: tank_id/session_id, post-Phase-2: project_id/job_id)
  const nrProjCol = columns.includes('project_id') ? 'project_id' : 'tank_id';
  const nrJobCol = columns.includes('job_id') ? 'job_id' : 'session_id';

  // Build SELECT with conditional columns — some may not exist on older schemas
  const isArchivedExpr = hasIsArchived ? 'is_archived' : '0';
  const isDeletedExpr = hasIsDeleted ? 'is_deleted' : '0';
  const sortOrderExpr = hasSortOrder ? 'sort_order' : '0';
  const attachmentsExpr = hasAttachments ? 'attachments' : 'NULL';

  sqlite.pragma('foreign_keys = OFF');
  try {
    sqlite.exec('BEGIN TRANSACTION');
    sqlite.exec(`
      CREATE TABLE todos_new (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        visibility TEXT NOT NULL DEFAULT 'private',
        ${nrProjCol} TEXT NOT NULL,
        channel_id TEXT,
        title TEXT NOT NULL,
        description TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'planned', 'in_progress', 'needs_review', 'done', 'deployed', 'cancelled')),
        upvotes INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        assigned_agent_id TEXT,
        ${nrJobCol} TEXT,
        created_by TEXT,
        created_by_name TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        is_archived INTEGER NOT NULL DEFAULT 0,
        is_deleted INTEGER NOT NULL DEFAULT 0,
        attachments TEXT
      );
      INSERT INTO todos_new (id, server_id, visibility, ${nrProjCol}, channel_id, title, description, status, upvotes, sort_order, assigned_agent_id, ${nrJobCol}, created_by, created_by_name, created_at, updated_at, completed_at, is_archived, is_deleted, attachments)
        SELECT id, server_id, 'private', ${nrProjCol}, channel_id, COALESCE(title, '(untitled)'), description, status, upvotes, ${sortOrderExpr}, assigned_agent_id, ${nrJobCol}, created_by, created_by_name, created_at, updated_at, completed_at, ${isArchivedExpr}, ${isDeletedExpr}, ${attachmentsExpr}
        FROM todos;
      DROP TABLE todos;
      ALTER TABLE todos_new RENAME TO todos;
    `);
    sqlite.exec('COMMIT');
  } catch (e) {
    sqlite.exec('ROLLBACK');
    throw e;
  } finally {
    sqlite.pragma('foreign_keys = ON');
  }
}

/**
 * Add 'deployed' to the todos CHECK constraint.
 * Recreates the table only if the constraint exists but lacks 'deployed'.
 *
 * Exported for testing.
 */
export function migrateAddDeployedStatus(sqlite: Database.Database): void {
  const todosTable = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='todos'").all();
  if (todosTable.length === 0) return;

  const createSql = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='todos'").get() as { sql: string } | undefined;
  if (!createSql?.sql) return;
  if (createSql.sql.includes("'deployed'")) return;
  if (!createSql.sql.includes("'cancelled'")) return;

  console.log('[DB] Running migration: adding deployed to todos CHECK constraint');

  const columns = (sqlite.pragma('table_info(todos)') as { name: string }[]).map(c => c.name);
  const hasIsArchived = columns.includes('is_archived');
  const hasIsDeleted = columns.includes('is_deleted');
  const hasSortOrder = columns.includes('sort_order');
  const hasAttachments = columns.includes('attachments');
  const hasVisibility = columns.includes('visibility');
  const projCol = columns.includes('project_id') ? 'project_id' : 'tank_id';
  const jobCol = columns.includes('job_id') ? 'job_id' : 'session_id';

  const isArchivedExpr = hasIsArchived ? 'is_archived' : '0';
  const isDeletedExpr = hasIsDeleted ? 'is_deleted' : '0';
  const sortOrderExpr = hasSortOrder ? 'sort_order' : '0';
  const attachmentsExpr = hasAttachments ? 'attachments' : 'NULL';
  const visibilityExpr = hasVisibility ? "COALESCE(visibility, 'private')" : "'private'";

  sqlite.pragma('foreign_keys = OFF');
  try {
    sqlite.exec('BEGIN TRANSACTION');
    sqlite.exec(`
      CREATE TABLE todos_new (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        visibility TEXT NOT NULL DEFAULT 'private',
        is_published INTEGER NOT NULL DEFAULT 1, -- server todos are workspace-sourced ⇒ published by default (unlike is_archived/is_deleted which default 0)
        ${projCol} TEXT NOT NULL,
        channel_id TEXT,
        title TEXT NOT NULL,
        description TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'planned', 'in_progress', 'needs_review', 'done', 'deployed', 'cancelled')),
        upvotes INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        assigned_agent_id TEXT,
        ${jobCol} TEXT,
        created_by TEXT,
        created_by_name TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        is_archived INTEGER NOT NULL DEFAULT 0,
        is_deleted INTEGER NOT NULL DEFAULT 0,
        attachments TEXT
      );
      INSERT INTO todos_new (id, server_id, visibility, is_published, ${projCol}, channel_id, title, description, status, upvotes, sort_order, assigned_agent_id, ${jobCol}, created_by, created_by_name, created_at, updated_at, completed_at, is_archived, is_deleted, attachments)
        SELECT id, server_id, ${visibilityExpr}, 1, ${projCol}, channel_id, COALESCE(title, '(untitled)'), description, status, upvotes, ${sortOrderExpr}, assigned_agent_id, ${jobCol}, created_by, created_by_name, created_at, updated_at, completed_at, ${isArchivedExpr}, ${isDeletedExpr}, ${attachmentsExpr}
        FROM todos;
      DROP TABLE todos;
      ALTER TABLE todos_new RENAME TO todos;
    `);
    sqlite.exec('COMMIT');
  } catch (e) {
    sqlite.exec('ROLLBACK');
    throw e;
  } finally {
    sqlite.pragma('foreign_keys = ON');
  }
}

/**
 * Bring the todos.status CHECK constraint to the new lifecycle vocabulary —
 * drop `needs_review`, add `reviewed`/`merged`, and allow env-qualified
 * `deployed:<envId>` (alongside the retained legacy bare `deployed`) — and fold
 * any existing `needs_review` rows into `done`.
 *
 * Rebuilds the table by string-replacing ONLY the status CHECK clause in the
 * stored CREATE statement and copying every column with `SELECT *`. This is
 * deliberately robust to schema drift: unlike the hardcoded-column rebuilds in
 * the older status migrations, it preserves whatever columns the live table has
 * (canonical_task_id, type, schedule, timezone, …) instead of silently dropping
 * them. Idempotent — the `'reviewed'` guard makes it run exactly once.
 */
export function migrateAddReviewedMergedStatuses(sqlite: Database.Database): void {
  const createSql = sqlite.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='todos'").get() as { sql: string } | undefined;
  if (!createSql?.sql) return;
  if (createSql.sql.includes("'reviewed'")) return; // already migrated

  // Match the whole `CHECK (status IN (...))` clause. The IN-list has no nested
  // parens, so `[^)]*` is exact and `\)\)` closes both the IN list and CHECK.
  const checkRe = /CHECK \(status IN \([^)]*\)\)/;
  if (!checkRe.test(createSql.sql)) {
    console.warn('[DB] reviewed/merged migration: status CHECK clause not found; skipping');
    return;
  }

  console.log('[DB] Running migration: reviewed/merged statuses + deployed:<env>; folding needs_review→done');

  const newCheck =
    "CHECK (status IN ('pending', 'planned', 'in_progress', 'done', 'reviewed', 'merged', 'cancelled', 'deployed') OR status LIKE 'deployed:%')";
  const newTableSql = createSql.sql
    .replace(checkRe, newCheck)
    .replace(/^CREATE TABLE\s+(IF NOT EXISTS\s+)?"?todos"?/i, 'CREATE TABLE "todos_new"');

  sqlite.pragma('foreign_keys = OFF');
  try {
    sqlite.exec('BEGIN TRANSACTION');
    // Fold needs_review→done in the SOURCE table first (its old CHECK allows
    // 'done'), so the copy never carries a value the new CHECK would reject.
    sqlite.exec("UPDATE todos SET status = 'done' WHERE status = 'needs_review';");
    sqlite.exec(newTableSql);
    sqlite.exec('INSERT INTO "todos_new" SELECT * FROM todos;');
    sqlite.exec('DROP TABLE todos;');
    sqlite.exec('ALTER TABLE "todos_new" RENAME TO todos;');
    sqlite.exec('COMMIT');
  } catch (e) {
    sqlite.exec('ROLLBACK');
    throw e;
  } finally {
    sqlite.pragma('foreign_keys = ON');
  }
}

/**
 * Ensure jobs.status CHECK constraint includes "running".
 * Some existing DBs still enforce: ('idle','working','needs_help','paused','completed'),
 * which rejects JobActivityMonitor transitions to "running".
 */
/**
 * Add 'closing' to the jobs.status CHECK constraint. The 'closing' status is
 * an intermediate state used by JobLifecycleService.close() to atomically
 * claim ownership of a close operation, preventing concurrent close calls
 * from both running teardown.
 */
function migrateJobsAddClosingStatus(sqlite: Database.Database): void {
  const tableSql = sqlite.prepare(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='jobs'"
  ).get() as { sql: string } | undefined;
  if (!tableSql?.sql) return;

  if (tableSql.sql.includes("'closing'")) return;

  const checkPattern = /status\s+TEXT\s+NOT\s+NULL\s+DEFAULT\s+'idle'\s+CHECK\s*\(\s*status\s+IN\s*\(([^)]*)\)\s*\)/i;
  const match = tableSql.sql.match(checkPattern);
  if (!match) return;

  const currentStatuses = match[1]
    .split(',')
    .map(s => s.trim().replace(/^'+|'+$/g, ''))
    .filter(Boolean);

  const nextStatuses = [...currentStatuses];
  const completedIdx = nextStatuses.indexOf('completed');
  if (completedIdx >= 0) {
    nextStatuses.splice(completedIdx, 0, 'closing');
  } else {
    nextStatuses.push('closing');
  }

  const uniqueStatuses = Array.from(new Set(nextStatuses));
  const nextClause = uniqueStatuses.map(s => `'${s}'`).join(', ');
  const rebuiltSql = tableSql.sql.replace(
    checkPattern,
    `status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN (${nextClause}))`
  );

  console.log('[DB] Running migration: updating jobs.status CHECK constraint to include closing');
  rebuildJobsTableWithSql(sqlite, rebuiltSql, 'closing');
}

/**
 * Add 'queued' to the jobs.status CHECK constraint. The 'queued' status is used
 * by the CPU admission queue (JobAdmissionController) to hold a job that has not
 * yet been allowed to start while the box is over its CPU threshold. Without
 * this, updateStatus(id,'queued') fails the CHECK on existing DBs.
 */
function migrateJobsAddQueuedStatus(sqlite: Database.Database): void {
  const tableSql = sqlite.prepare(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='jobs'"
  ).get() as { sql: string } | undefined;
  if (!tableSql?.sql) return;

  if (tableSql.sql.includes("'queued'")) return;

  const checkPattern = /status\s+TEXT\s+NOT\s+NULL\s+DEFAULT\s+'idle'\s+CHECK\s*\(\s*status\s+IN\s*\(([^)]*)\)\s*\)/i;
  const match = tableSql.sql.match(checkPattern);
  if (!match) return;

  const currentStatuses = match[1]
    .split(',')
    .map(s => s.trim().replace(/^'+|'+$/g, ''))
    .filter(Boolean);

  const nextStatuses = [...currentStatuses];
  // Slot 'queued' just before 'closing'/'completed' for readability; order in
  // the IN-list is cosmetic (SQLite treats it as a set).
  const anchorIdx = nextStatuses.indexOf('closing');
  if (anchorIdx >= 0) {
    nextStatuses.splice(anchorIdx, 0, 'queued');
  } else {
    nextStatuses.push('queued');
  }

  const uniqueStatuses = Array.from(new Set(nextStatuses));
  const nextClause = uniqueStatuses.map(s => `'${s}'`).join(', ');
  const rebuiltSql = tableSql.sql.replace(
    checkPattern,
    `status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN (${nextClause}))`
  );

  console.log('[DB] Running migration: updating jobs.status CHECK constraint to include queued');
  rebuildJobsTableWithSql(sqlite, rebuiltSql, 'queued');
}

function rebuildJobsTableWithSql(sqlite: Database.Database, rebuiltSql: string, label: string): void {
  // `legacy_alter_table=ON` is REQUIRED. Since SQLite 3.25, `ALTER TABLE jobs
  // RENAME TO jobs_old` auto-rewrites foreign-key references in OTHER tables to
  // follow the new name — so `job_workflows.job_id REFERENCES jobs(id)` would
  // become `REFERENCES jobs_old(id)`, and the subsequent `DROP TABLE jobs_old`
  // would leave `job_workflows` with a dangling FK. Every later insert then
  // fails with "no such table: main.jobs_old", which permanently breaks the
  // per-job workflow fork (Graph tab hangs at "Loading graph…", nothing runs).
  // `foreign_keys=OFF` alone does NOT suppress this rewrite — only legacy mode
  // does. (See migrateRepairOldJobsFkRefs for the repair that heals DBs already
  // broken by an earlier version of this function.)
  sqlite.exec('PRAGMA foreign_keys=OFF');
  sqlite.exec('PRAGMA legacy_alter_table=ON');
  sqlite.exec('BEGIN TRANSACTION');
  try {
    sqlite.exec('ALTER TABLE jobs RENAME TO jobs_old');
    sqlite.exec(rebuiltSql);
    sqlite.exec('INSERT INTO jobs SELECT * FROM jobs_old');
    sqlite.exec('DROP TABLE jobs_old');
    sqlite.exec('COMMIT');
    console.log(`[DB] jobs.status CHECK constraint updated successfully (${label})`);
  } catch (err) {
    sqlite.exec('ROLLBACK');
    console.error(`[DB] Failed to update jobs.status CHECK constraint (${label}):`, err);
  }
  sqlite.exec('PRAGMA legacy_alter_table=OFF');
  sqlite.exec('PRAGMA foreign_keys=ON');
}

function migrateJobsStatusConstraint(sqlite: Database.Database): void {
  const tableSql = sqlite.prepare(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='jobs'"
  ).get() as { sql: string } | undefined;
  if (!tableSql?.sql) return;

  // Already updated or no status check found.
  if (tableSql.sql.includes("'running'")) return;

  const checkPattern = /status\s+TEXT\s+NOT\s+NULL\s+DEFAULT\s+'idle'\s+CHECK\s*\(\s*status\s+IN\s*\(([^)]*)\)\s*\)/i;
  const match = tableSql.sql.match(checkPattern);
  if (!match) return;

  const currentStatuses = match[1]
    .split(',')
    .map(s => s.trim().replace(/^'+|'+$/g, ''))
    .filter(Boolean);
  if (currentStatuses.includes('running')) return;

  // Preserve existing values (including legacy 'paused') but add 'running'.
  const nextStatuses = [...currentStatuses];
  const completedIdx = nextStatuses.indexOf('completed');
  if (completedIdx >= 0) {
    nextStatuses.splice(completedIdx, 0, 'running');
  } else {
    nextStatuses.push('running');
  }

  const uniqueStatuses = Array.from(new Set(nextStatuses));
  const nextClause = uniqueStatuses.map(s => `'${s}'`).join(', ');
  const rebuiltSql = tableSql.sql.replace(
    checkPattern,
    `status TEXT NOT NULL DEFAULT 'idle' CHECK (status IN (${nextClause}))`
  );

  console.log('[DB] Running migration: updating jobs.status CHECK constraint to include running');
  // Shared rebuild helper sets `legacy_alter_table=ON` so the jobs rename does
  // not corrupt FK references in job_workflows (see rebuildJobsTableWithSql).
  rebuildJobsTableWithSql(sqlite, rebuiltSql, 'running');
}

/**
 * Drops NOT NULL from the `agent_id` column on `jobs`, `job_workflows`, and
 * `workflow_runs`. QuickTask jobs (created via the sidebar "+ New Agent"
 * flow) no longer create a persistent agent_entities row; they carry their
 * full agent config in the backing channel + forked workflow. The column
 * itself stays so existing rows that DO have an agentId continue to work.
 *
 * SQLite cannot alter a column's nullability in place — we rename the table,
 * recreate it from the current sqlite_master SQL with `NOT NULL` stripped
 * from `agent_id`, copy data, and drop the old table. Idempotent: a quick
 * `notnull` probe via pragma_table_info short-circuits if already migrated.
 */
function migrateAgentIdNullable(sqlite: Database.Database): void {
  const tables: ReadonlyArray<{ name: string; indexes: string[] }> = [
    { name: 'jobs', indexes: [
      "CREATE INDEX IF NOT EXISTS idx_jobs_server_id ON jobs(server_id)",
      "CREATE INDEX IF NOT EXISTS idx_jobs_project_id ON jobs(project_id)",
      "CREATE INDEX IF NOT EXISTS idx_jobs_agent_id ON jobs(agent_id)",
      "CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status)",
    ] },
    { name: 'job_workflows', indexes: [] },
    { name: 'workflow_runs', indexes: [
      "CREATE INDEX IF NOT EXISTS idx_workflow_runs_agent_started ON workflow_runs (agent_id, started_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_workflow_runs_job_started ON workflow_runs (job_id, started_at DESC)",
      "CREATE INDEX IF NOT EXISTS idx_workflow_runs_active ON workflow_runs (status) WHERE status IN ('queued', 'running')",
    ] },
  ];

  // Use prepare().run() for each DDL statement to avoid the multi-statement
  // helper. SQLite happily runs single-statement DDL through a prepared
  // statement.
  const runSql = (sql: string) => sqlite.prepare(sql).run();

  for (const { name, indexes } of tables) {
    const exists = sqlite.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?"
    ).get(name);
    if (!exists) continue;

    const cols = sqlite.prepare(`PRAGMA table_info(${name})`).all() as Array<{ name: string; notnull: number }>;
    const agentCol = cols.find(c => c.name === 'agent_id');
    if (!agentCol || agentCol.notnull === 0) continue; // Already nullable.

    const row = sqlite.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name=?"
    ).get(name) as { sql: string } | undefined;
    if (!row?.sql) continue;

    // Strip `NOT NULL` from the agent_id column definition. Anchored on word
    // boundaries so we don't accidentally rewrite a column whose name only
    // contains `agent_id` as a substring (e.g. `assigned_agent_id`).
    const rebuiltSql = row.sql.replace(
      /(\bagent_id\b\s+TEXT)\s+NOT\s+NULL/i,
      '$1'
    );
    if (rebuiltSql === row.sql) {
      console.warn(`[DB] migrateAgentIdNullable: could not rewrite ${name} CREATE TABLE`);
      continue;
    }

    console.log(`[DB] Running migration: making ${name}.agent_id nullable`);
    // `legacy_alter_table=ON` is REQUIRED here. Since SQLite 3.25, ALTER TABLE
    // RENAME auto-rewrites foreign-key references in OTHER tables to point at
    // the new name. Without legacy mode, `ALTER TABLE jobs RENAME TO jobs_old_agent_id`
    // would rewrite `job_workflows.job_id REFERENCES jobs(id)` to point at
    // `jobs_old_agent_id`, and the subsequent `DROP TABLE jobs_old_agent_id`
    // would leave `job_workflows` with a dangling FK — every later insert fails
    // with "no such table: main.jobs_old_agent_id". `foreign_keys=OFF` alone
    // does NOT suppress this rewrite. (See migrateRepairOldAgentIdFkRefs for
    // the repair that heals DBs already broken by an earlier version of this
    // function.)
    runSql('PRAGMA foreign_keys=OFF');
    runSql('PRAGMA legacy_alter_table=ON');
    sqlite.transaction(() => {
      runSql(`ALTER TABLE ${name} RENAME TO ${name}_old_agent_id`);
      runSql(rebuiltSql);
      runSql(`INSERT INTO ${name} SELECT * FROM ${name}_old_agent_id`);
      runSql(`DROP TABLE ${name}_old_agent_id`);
      for (const idx of indexes) runSql(idx);
    })();
    runSql('PRAGMA legacy_alter_table=OFF');
    runSql('PRAGMA foreign_keys=ON');
    console.log(`[DB] ${name}.agent_id is now nullable`);
  }
}

/**
 * Repair foreign-key references corrupted by an earlier version of
 * `migrateAgentIdNullable` that ran without `PRAGMA legacy_alter_table=ON`.
 *
 * On affected databases, the rename-step rewrote FK references in `job_workflows`,
 * `workflow_run_steps`, and `workflow_run_events` to point at the temporary
 * `*_old_agent_id` tables, which were then dropped — leaving dangling references
 * that fail every subsequent INSERT with "no such table: main.<x>_old_agent_id".
 *
 * For each affected table we rebuild it with the original FK target restored,
 * carrying all rows across verbatim. Idempotent: short-circuits when none of
 * the candidate tables contain a `*_old_agent_id` reference in their CREATE SQL.
 */
function migrateRepairOldAgentIdFkRefs(sqlite: Database.Database): void {
  const candidates = ['job_workflows', 'workflow_run_steps', 'workflow_run_events'];
  const runSql = (sql: string) => sqlite.prepare(sql).run();

  for (const name of candidates) {
    const row = sqlite.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name=?"
    ).get(name) as { sql: string } | undefined;
    if (!row?.sql) continue;

    const fixedSql = row.sql
      .replace(/\bjobs_old_agent_id\b/g, 'jobs')
      .replace(/\bworkflow_runs_old_agent_id\b/g, 'workflow_runs');
    if (fixedSql === row.sql) continue;

    console.log(`[DB] Repairing ${name}: FK references dropped *_old_agent_id table`);

    const indexes = (sqlite.prepare(
      "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL"
    ).all(name) as Array<{ sql: string }>).map(r => r.sql);

    const tmpName = `${name}__fk_repair_tmp`;
    runSql('PRAGMA foreign_keys=OFF');
    runSql('PRAGMA legacy_alter_table=ON');
    sqlite.transaction(() => {
      runSql(`ALTER TABLE ${name} RENAME TO ${tmpName}`);
      runSql(fixedSql);
      runSql(`INSERT INTO ${name} SELECT * FROM ${tmpName}`);
      runSql(`DROP TABLE ${tmpName}`);
      for (const idx of indexes) runSql(idx);
    })();
    runSql('PRAGMA legacy_alter_table=OFF');
    runSql('PRAGMA foreign_keys=ON');
    console.log(`[DB] ${name}: FK references repaired`);
  }
}

/**
 * Repair foreign-key references corrupted by an earlier (pre-legacy_alter_table)
 * version of `migrateJobsStatusConstraint` / `migrateJobsAddClosingStatus`.
 *
 * Those migrations rebuilt the `jobs` table via `ALTER TABLE jobs RENAME TO
 * jobs_old` WITHOUT `PRAGMA legacy_alter_table=ON`. Since SQLite 3.25 that
 * rename rewrites FK references in OTHER tables to follow the new name, so
 * `job_workflows.job_id REFERENCES jobs(id)` became `REFERENCES "jobs_old"(id)`.
 * The migration then dropped `jobs_old`, leaving a dangling FK: every later
 * INSERT into `job_workflows` fails with "no such table: main.jobs_old", which
 * permanently breaks the per-job workflow fork — the Graph tab hangs forever at
 * "Loading graph…" (the failed fork-on-read 500s) and no workflow ever runs.
 *
 * For each table whose CREATE SQL still references the dropped `jobs_old`, we
 * rebuild it with the FK target restored to `jobs`, carrying every row across
 * verbatim. Idempotent: short-circuits when no table references `jobs_old`.
 */
function migrateRepairOldJobsFkRefs(sqlite: Database.Database): void {
  const runSql = (sql: string) => sqlite.prepare(sql).run();

  // Discover every table whose definition still mentions `jobs_old`. We exclude
  // an actual leftover `jobs_old` table (there shouldn't be one) and rely on the
  // word-boundary replace below to ignore the distinct `jobs_old_agent_id`
  // refs owned by migrateRepairOldAgentIdFkRefs.
  const affected = sqlite.prepare(
    "SELECT name, sql FROM sqlite_master WHERE type='table' AND name != 'jobs_old' AND sql LIKE '%jobs_old%'"
  ).all() as Array<{ name: string; sql: string }>;

  for (const { name, sql } of affected) {
    // `\bjobs_old\b` matches only the standalone dropped-rename target; it will
    // NOT match inside `jobs_old_agent_id` (no word boundary before `_`), so we
    // never clobber refs that the agent_id repair is responsible for.
    const fixedSql = sql.replace(/\bjobs_old\b/g, 'jobs');
    if (fixedSql === sql) continue;

    console.log(`[DB] Repairing ${name}: FK references dropped jobs_old table`);

    const indexes = (sqlite.prepare(
      "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL"
    ).all(name) as Array<{ sql: string }>).map(r => r.sql);

    const tmpName = `${name}__jobs_fk_repair_tmp`;
    runSql('PRAGMA foreign_keys=OFF');
    runSql('PRAGMA legacy_alter_table=ON');
    sqlite.transaction(() => {
      runSql(`ALTER TABLE ${name} RENAME TO ${tmpName}`);
      runSql(fixedSql);
      runSql(`INSERT INTO ${name} SELECT * FROM ${tmpName}`);
      runSql(`DROP TABLE ${tmpName}`);
      for (const idx of indexes) runSql(idx);
    })();
    runSql('PRAGMA legacy_alter_table=OFF');
    runSql('PRAGMA foreign_keys=ON');
    console.log(`[DB] ${name}: jobs_old FK references repaired`);
  }
}

/**
 * One-time migration: revoke dangerous agent permissions (view_agent, interact_agent,
 * manage_agent, delete_agent) from @everyone roles. Previously this ran on every startup
 * in RoleService.ensureDefaultRoles(); now it's a proper DB migration.
 */
function migrateRevokeAgentPermissions(sqlite: Database.Database): void {
  const hasRolesTable = sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='server_roles'").all().length > 0;
  if (!hasRolesTable) return;

  const everyoneRoles = sqlite.prepare(
    "SELECT id, permissions FROM server_roles WHERE is_everyone = 1"
  ).all() as Array<{ id: string; permissions: string }>;

  for (const role of everyoneRoles) {
    try {
      const perms = JSON.parse(role.permissions);
      if (perms.view_agent || perms.interact_agent) {
        perms.view_agent = false;
        perms.interact_agent = false;
        perms.manage_agent = false;
        perms.delete_agent = false;
        sqlite.prepare("UPDATE server_roles SET permissions = ?, updated_at = ? WHERE id = ?")
          .run(JSON.stringify(perms), Date.now(), role.id);
        console.log(`[DB] Migration: revoked agent permissions from @everyone role ${role.id}`);
      }
    } catch {
      // Skip roles with invalid JSON
    }
  }
}

/**
 * Fix active_modality CHECK constraint to include 'chat'.
 * The original constraint only allowed ('browser', 'terminal', 'ssh', 'files'),
 * but the code sets 'chat' when the agent is generating text.
 * This caused CHECK constraint violations that crashed event handlers,
 * preventing modality updates from reaching the client (always showing idle/moon icon).
 */
function migrateActiveModalityChatConstraint(sqlite: Database.Database): void {
  // Check both agent_runtime and jobs tables
  for (const tableName of ['agent_runtime', 'jobs'] as const) {
    const tableExists = sqlite.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name=?"
    ).get(tableName) as { sql: string } | undefined;

    if (!tableExists) continue;

    // Skip if 'chat' is already in the constraint (or no CHECK constraint at all)
    if (!tableExists.sql.includes("active_modality") || tableExists.sql.includes("'chat'")) continue;

    // Check if the old constraint pattern exists
    const oldPattern = "active_modality IS NULL OR active_modality IN ('browser', 'terminal', 'ssh', 'files')";
    if (!tableExists.sql.includes(oldPattern)) continue;

    console.log(`[DB] Migration: updating active_modality CHECK constraint on ${tableName} to include 'chat'`);

    const newCreateSql = tableExists.sql.replace(
      oldPattern,
      "active_modality IS NULL OR active_modality IN ('browser', 'terminal', 'ssh', 'files', 'chat')"
    );

    sqlite.exec('PRAGMA foreign_keys=OFF');
    sqlite.exec('BEGIN TRANSACTION');
    try {
      sqlite.exec(`ALTER TABLE ${tableName} RENAME TO ${tableName}_old`);
      sqlite.exec(newCreateSql);
      sqlite.exec(`INSERT INTO ${tableName} SELECT * FROM ${tableName}_old`);
      sqlite.exec(`DROP TABLE ${tableName}_old`);
      sqlite.exec('COMMIT');
      console.log(`[DB] active_modality CHECK constraint updated on ${tableName}`);
    } catch (err) {
      sqlite.exec('ROLLBACK');
      console.error(`[DB] Failed to update active_modality constraint on ${tableName}:`, err);
    }
    sqlite.exec('PRAGMA foreign_keys=ON');
  }
}

/**
 * Rewrite legacy `kind: 'manual'` triggers as `kind: 'job-started'`.
 *
 * The `manual` trigger kind was removed from the protocol when graph
 * routing replaced separate prompt/graph execution modes — `job-started`
 * is now the only "fire when the user creates a job" trigger. Existing
 * agent workflows persisted before that change still carry `manual`, so
 * the takeover detection in jobs.ts (which matches `'job-started'`)
 * never fires and new jobs sit at `idle` forever.
 *
 * Touches both `agent_workflows` (master definitions) and `job_workflows`
 * (per-job forks, since forks are taken at job creation and persist).
 */
export function migrateLegacyManualTrigger(sqlite: Database.Database): void {
  for (const tableName of ['agent_workflows', 'job_workflows'] as const) {
    const tableExists = sqlite.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name=?"
    ).get(tableName) as { name: string } | undefined;
    if (!tableExists) continue;

    const cols = sqlite.pragma(`table_info(${tableName})`) as { name: string }[];
    if (!cols.some(c => c.name === 'definition')) continue;
    const keyCol = cols.some(c => c.name === 'agent_id') ? 'agent_id' : 'job_id';

    const rows = sqlite.prepare(
      `SELECT ${keyCol} AS key, definition FROM ${tableName}`
    ).all() as Array<{ key: string; definition: string }>;

    let migrated = 0;
    for (const row of rows) {
      let def: { nodes?: Array<{ type?: string; data?: { kind?: string } }> };
      try {
        def = JSON.parse(row.definition);
      } catch {
        continue;
      }
      if (!Array.isArray(def.nodes)) continue;

      let changed = false;
      for (const node of def.nodes) {
        if (node?.type === 'trigger' && node.data?.kind === 'manual') {
          node.data.kind = 'job-started';
          changed = true;
        }
      }
      if (!changed) continue;

      sqlite.prepare(
        `UPDATE ${tableName} SET definition = ? WHERE ${keyCol} = ?`
      ).run(JSON.stringify(def), row.key);
      migrated++;
    }

    if (migrated > 0) {
      console.log(`[DB] Migration: rewrote legacy 'manual' trigger -> 'job-started' in ${migrated} ${tableName} row(s)`);
    }
  }
}

/**
 * Give every project its own per-project folder.
 *
 * Terminal tabs (and the agent Bash tool) spawn with cwd = project.startingFolder
 * (see http/routes/instances.ts + ws/server.ts). Projects created before the
 * folderName field was enforced defaulted startingFolder to
 * the shared project *base* dir (getProjectBaseDir(), e.g. /app/data/home)
 * — so every command ran from that shared root instead of the project's own
 * tree. This one-time, idempotent migration repoints any project whose
 * startingFolder is NULL/empty or equal to the base dir to <base>/<slug-of-name>,
 * creating the folder on disk so the terminal cwd is always a valid path.
 *
 * Projects whose startingFolder is already a real subdirectory of the base are
 * left untouched. Folders already claimed by a healthy project are never
 * collided onto — a name clash falls back to <slug>-2, <slug>-3, … . When a
 * project's name yields no usable slug, an id-derived slug keeps the folder
 * unique. An already-existing on-disk folder is adopted as-is (its contents are
 * almost certainly the project's files), since mkdir is recursive/no-op.
 */
/** Ledger key for the one-time Worktree-Rules default-off data migration. */
export const WORKTREE_RULES_DEFAULT_OFF_KEY = 'worktree_rules_default_off_2026_07_13';

/**
 * Worktree Rules now ship OFF by default (a project opts in from Settings).
 *
 * Projects that predate this change were defaulted ON by the original
 * `ADD COLUMN ... DEFAULT 1`, NOT by anyone opting in — the feature was never
 * released. Flip those to off exactly ONCE.
 *
 * The ledger guard is load-bearing: without it this UPDATE would re-run on every
 * boot and silently re-disable confinement for any project whose owner later
 * turns it ON. Recorded in `applied_inline_migrations` (a run-once ledger for
 * in-code DATA migrations) rather than `applied_migrations`, which tracks admin
 * SQL files from admin/migrations/ and must not be polluted with synthetic rows.
 *
 * SQLite cannot ALTER a column default, so the stale `DEFAULT 1` survives on
 * existing DBs. That is inert: the drizzle schema default (0) is injected into
 * every INSERT, so new projects are created disabled regardless.
 */
export function migrateWorktreeRulesDefaultOff(sqlite: Database.Database): void {
  sqlite.prepare(`
    CREATE TABLE IF NOT EXISTS applied_inline_migrations (
      key TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )
  `).run();

  const already = sqlite
    .prepare(`SELECT 1 AS found FROM applied_inline_migrations WHERE key = ?`)
    .get(WORKTREE_RULES_DEFAULT_OFF_KEY) as { found: number } | undefined;
  if (already) return;

  // The flip and the ledger write MUST be atomic. If the process died between
  // them, the migration would re-run on the next boot and re-disable a project
  // the owner had since enabled — exactly the clobber the ledger exists to
  // prevent. One transaction makes "flipped" and "recorded as flipped"
  // inseparable.
  const apply = sqlite.transaction(() => {
    const res = sqlite
      .prepare(`UPDATE projects SET worktree_rules_enabled = 0 WHERE worktree_rules_enabled = 1`)
      .run();
    sqlite
      .prepare(`INSERT INTO applied_inline_migrations (key, applied_at) VALUES (?, ?)`)
      .run(WORKTREE_RULES_DEFAULT_OFF_KEY, Date.now());
    return res.changes;
  });

  const changed = apply();
  if (changed > 0) {
    console.log(`[DB] Worktree Rules default-off: disabled for ${changed} pre-existing project(s)`);
  }
}

export function migrateProjectStartingFolder(sqlite: Database.Database): void {
  const tableExists = sqlite.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='projects'",
  ).get() as { name: string } | undefined;
  if (!tableExists) return;

  const cols = sqlite.pragma('table_info(projects)') as { name: string }[];
  if (!cols.some(c => c.name === 'starting_folder')) return;

  const base = getProjectBaseDir().replace(/\/+$/, '');

  const affected = sqlite.prepare(
    `SELECT id, name, starting_folder FROM projects
     WHERE starting_folder IS NULL OR starting_folder = '' OR starting_folder = ? OR starting_folder = ?`,
  ).all(base, base + '/') as Array<{ id: string; name: string; starting_folder: string | null }>;
  if (affected.length === 0) return;

  // Folders already owned by a healthy project (a real subdir of base) must
  // never be clobbered by a repointed project that happens to share its name.
  const claimed = new Set(
    (sqlite.prepare(
      `SELECT starting_folder AS f FROM projects WHERE starting_folder IS NOT NULL AND starting_folder != ''`,
    ).all() as Array<{ f: string }>)
      .map(r => r.f.replace(/\/+$/, ''))
      .filter(f => f !== base),
  );

  const now = Date.now();
  let migrated = 0;
  for (const row of affected) {
    const baseSlug = slugifyFolderName(row.name ?? '') || `project-${row.id.slice(-8)}`;
    let slug = baseSlug;
    let candidate = join(base, slug);
    for (let n = 2; claimed.has(candidate); n++) {
      slug = `${baseSlug}-${n}`;
      candidate = join(base, slug);
    }
    claimed.add(candidate);

    try {
      mkdirSync(candidate, { recursive: true });
    } catch (err) {
      console.error(`[DB] startingFolder migration: mkdir failed for ${candidate}`, err);
      continue;
    }

    sqlite.prepare(
      `UPDATE projects SET starting_folder = ?, updated_at = ? WHERE id = ?`,
    ).run(candidate, now, row.id);
    migrated++;
    console.log(`[DB] startingFolder migration: project ${row.id} -> ${candidate}`);
  }

  if (migrated > 0) {
    console.log(`[DB] startingFolder migration: repointed ${migrated} project(s) to per-project folders`);
  }
}

/**
 * Rewrite each project's `deploy_config` so every environment carries the
 * `onDeploySuccess` action that superseded the `autoUpdateStatus` boolean.
 *
 * The boolean bundled two behaviours — promote merged tasks to
 * `deployed:<env id>`, and close those tasks' fully-merged jobs — which are now
 * separately selectable, so a legacy `true` maps to `promote_and_close` and a
 * legacy `false` (or a missing key) to `none`. Reads tolerate the old shape via
 * `normalizeDeploySuccessAction`; this migration exists so the dead key doesn't
 * linger in stored config and re-surface through a config round-trip.
 *
 * Idempotent: a config whose environments all already carry a valid
 * `onDeploySuccess` and no `autoUpdateStatus` is left untouched. Malformed JSON
 * is skipped, never thrown — a project with an unreadable deploy config is a
 * pre-existing problem this migration must not turn into a boot failure.
 */
export function migrateDeployEnvOnDeploySuccess(sqlite: Database.Database): void {
  const tableExists = sqlite.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='projects'",
  ).get() as { name: string } | undefined;
  if (!tableExists) return;

  const cols = sqlite.pragma('table_info(projects)') as { name: string }[];
  if (!cols.some(c => c.name === 'deploy_config')) return;

  const rows = sqlite.prepare(
    `SELECT id, deploy_config FROM projects WHERE deploy_config IS NOT NULL AND deploy_config != ''`,
  ).all() as Array<{ id: string; deploy_config: string }>;

  const update = sqlite.prepare(`UPDATE projects SET deploy_config = ? WHERE id = ?`);
  let migrated = 0;

  for (const row of rows) {
    let config: { environments?: unknown };
    try {
      config = JSON.parse(row.deploy_config);
    } catch {
      console.warn(`[DB] onDeploySuccess migration: project ${row.id} has unparseable deploy_config; skipped`);
      continue;
    }
    if (!config || !Array.isArray(config.environments)) continue;

    let changed = false;
    const environments = config.environments.map((raw) => {
      if (!raw || typeof raw !== 'object') return raw;
      const env = raw as Record<string, unknown>;
      const action = normalizeDeploySuccessAction(env);
      if (env.onDeploySuccess === action && !('autoUpdateStatus' in env)) return env;
      changed = true;
      const { autoUpdateStatus: _legacy, ...rest } = env;
      return { ...rest, onDeploySuccess: action };
    });
    if (!changed) continue;

    update.run(JSON.stringify({ ...config, environments }), row.id);
    migrated++;
  }

  if (migrated > 0) {
    console.log(`[DB] onDeploySuccess migration: upgraded deploy config for ${migrated} project(s)`);
  }
}

/**
 * Relink tasks to the job that worked them where a session close erased the
 * link.
 *
 * `JobService.close`/`finishClose` used to clear the task's execution state
 * (`assigned_agent_id`, `job_id`) whenever a job's session ended — the
 * deployed-jobs reaper's reclaim, a manual close, crash recovery — although
 * the job row, its transcript and worktree all survived. The task was left
 * pointing at nothing: no way back to the conversation that did the work, and
 * on a shipped task not even "Assign Agent". Closing no longer unlinks; this
 * repairs the rows it already did, from the job's own `todo_id` back-link.
 *
 * Only rows with NEITHER an agent nor a job are touched: that pair is exactly
 * what the close left behind (an agent assigned with no job yet is a live
 * assignment, and deleting a job removes the row the back-link lives on, so a
 * deliberate unlink never matches). The newest job wins when a task had
 * several. Idempotent; a database without the tables is left alone.
 */
export function migrateRelinkClosedTaskJobs(sqlite: Database.Database): void {
  const tables = sqlite.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('jobs', 'canonical_task_execution_states')",
  ).all() as Array<{ name: string }>;
  if (tables.length < 2) return;

  const result = sqlite.prepare(`
    UPDATE canonical_task_execution_states
    SET job_id = (
          SELECT j.id FROM jobs j WHERE j.todo_id = canonical_task_execution_states.todo_id
          ORDER BY j.created_at DESC, j.id DESC LIMIT 1
        ),
        assigned_agent_id = (
          SELECT j.agent_id FROM jobs j WHERE j.todo_id = canonical_task_execution_states.todo_id
          ORDER BY j.created_at DESC, j.id DESC LIMIT 1
        )
    WHERE job_id IS NULL
      AND assigned_agent_id IS NULL
      AND EXISTS (SELECT 1 FROM jobs j WHERE j.todo_id = canonical_task_execution_states.todo_id)
  `).run();

  if (result.changes > 0) {
    console.log(`[DB] Relinked ${result.changes} task(s) to the job a session close had unlinked`);
  }
}

// Re-export schema
export * from './schema.js';
