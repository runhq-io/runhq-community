import { sqliteTable, text, integer, unique, primaryKey } from 'drizzle-orm/sqlite-core';
import type { AuditClaudeModel, AuditEngineKind } from '@runhq/server-protocol';

// ============================================================================
// Server Info
// ============================================================================

export const serverInfo = sqliteTable('server_info', {
  id: text('id').primaryKey(),
  serverId: text('server_id').notNull(),
  name: text('name'),
  version: text('version').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
});

// ============================================================================
// Legacy Agents table (shadow rows — dropped by migration, kept for Drizzle schema compat)
// ============================================================================

/** @deprecated Dropped by removeAgentsShadowTable migration. FKs now point to chatChannels. */
export const agents = sqliteTable('agents', {
  id: text('id').primaryKey(),
  serverId: text('server_id').notNull(),

  // Identity
  name: text('name').notNull(),
  jobTitle: text('job_title'),

  // Persona/Configuration
  systemPrompt: text('system_prompt'),
  model: text('model'),
  config: text('config'), // JSON string
  character: text('character').$type<'bot' | 'dog' | 'fish' | 'lobster' | 'man' | 'witch' | 'woman' | 'worker' | null>(),

  // Status
  status: text('status').notNull().$type<'idle' | 'working' | 'needs_help' | 'completed'>(),

  // Work
  objective: text('objective'),
  result: text('result'),
  error: text('error'),

  // Runtime state
  currentNode: text('current_node'),
  currentNodeType: text('current_node_type'),
  activeModality: text('active_modality').$type<'browser' | 'terminal' | 'ssh' | 'files' | 'chat' | null>(),

  // Execution environment
  executionType: text('execution_type').$type<'local' | 'ssh' | 'cloud' | null>(),
  capabilities: text('capabilities'), // JSON string array
  lastSeen: integer('last_seen', { mode: 'timestamp' }),

  // Flags
  undeletable: integer('undeletable', { mode: 'boolean' }).notNull().default(false),

  // Monitoring
  monitoringIntervalMs: integer('monitoring_interval_ms'), // null = disabled
  // Kept for old rows, no longer read: monitoring watches the terminal only (the browser pool it could also watch is gone).
  monitoringTarget: text('monitoring_target').$type<'browser' | 'terminal' | 'auto'>(),
  nextCheckAt: integer('next_check_at'), // timestamp in ms

  // Category (unified sidebar organization)
  categoryId: text('category_id'),
  sortOrder: integer('sort_order').notNull().default(0),

  /** @deprecated Use categoryId */
  groupId: text('group_id'),

  // Runtime type
  runtime: text('runtime').notNull().$type<'peonbot' | 'openclaw'>().default('peonbot'),

  // OpenClaw-specific fields (only set when runtime === 'openclaw')
  openclawPort: integer('openclaw_port'),
  openclawPid: integer('openclaw_pid'),

  // Timestamps
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
  createdBy: text('created_by'),
});

// ============================================================================
// Categories (unified sidebar organization for agents + channels)
// ============================================================================

export const categories = sqliteTable('categories', {
  id: text('id').primaryKey(),
  serverId: text('server_id').notNull(),
  name: text('name').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
});

/** @deprecated Use categories */
export const agentGroups = sqliteTable('agent_groups', {
  id: text('id').primaryKey(),
  serverId: text('server_id').notNull(),
  name: text('name').notNull(),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
});

// ============================================================================
// Conversations
// ============================================================================

export const conversations = sqliteTable('conversations', {
  id: text('id').primaryKey(),
  agentId: text('agent_id').references(() => chatChannels.id, { onDelete: 'cascade' }),
  title: text('title'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
});

// ============================================================================
// Messages
// ============================================================================

export const messages = sqliteTable('messages', {
  id: text('id').primaryKey(),
  conversationId: text('conversation_id')
    .notNull()
    .references(() => conversations.id, { onDelete: 'cascade' }),
  role: text('role').notNull().$type<'user' | 'assistant' | 'system'>(),
  content: text('content').notNull(),
  metadata: text('metadata'), // JSON string
  /**
   * Monotonic per-conversation sequence number — assigned by
   * ChannelService.addConversationMessage. Nullable for legacy rows
   * inserted before the control-room M3 migration; new rows always get
   * a value. UI sorts by (seq IS NULL DESC, seq ASC, createdAt ASC) so
   * the legacy/new mix orders correctly.
   */
  seq: integer('seq'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
});

// ============================================================================
// Agent Compression State (persists compression tracking across restarts)
// ============================================================================

export const agentCompressionState = sqliteTable('agent_compression_state', {
  agentId: text('agent_id').primaryKey().references(() => chatChannels.id, { onDelete: 'cascade' }),
  lastSummarizedIndex: integer('last_summarized_index').notNull().default(0),
  lastMaskingMessageCount: integer('last_masking_message_count').notNull().default(0),
  totalCompressions: integer('total_compressions').notNull().default(0),
  lastCompressionAt: integer('last_compression_at'),
  updatedAt: integer('updated_at').notNull(),
});

// ============================================================================
// Server Settings
// ============================================================================

export const serverSettings = sqliteTable('server_settings', {
  id: text('id').primaryKey(),
  serverId: text('server_id').notNull().unique(),

  // Persona - default system prompt for agents in this server
  defaultSystemPrompt: text('default_system_prompt'),

  // Tool categories - JSON object: { terminal: true, ssh: false, ... }
  // All categories enabled by default (null = all enabled)
  enabledToolCategories: text('enabled_tool_categories'),

  // Kept for old rows, no longer read or written: the headless browser pool they configured is gone.
  browserBackend: text('browser_backend').$type<'browserbase' | 'playwright'>(),
  browserDomainRules: text('browser_domain_rules'),

  // Channel ID where server logs (restarts, errors, etc.) are posted
  // null = auto-created #server-logs channel
  logChannelId: text('log_channel_id'),

  // Preview token expiry in seconds (null = never expire, 0 = never expire)
  // @deprecated — per-channel previewTokenExpiry on chatChannels is preferred
  previewTokenExpiry: integer('preview_token_expiry'),

  // Agent defaults — server-wide defaults applied to every agent in this server.
  // When true, the chat panel opens by default on agent job views.
  defaultPinnedChat: integer('default_pinned_chat', { mode: 'boolean' }).notNull().default(false),

  // Task defaults — controls the "Run on an isolated branch" checkbox shown when
  // creating a task. When false the checkbox starts unchecked and the AI
  // assignment suggestion stops proposing a worktree (humans opt in manually).
  // Defaults to true, which is the behaviour servers had before this setting.
  defaultTaskUseWorktree: integer('default_task_use_worktree', { mode: 'boolean' }).notNull().default(true),

  // Job defaults — the agent every job runs on (agent_entities id). When set,
  // starting a job or task never asks for an agent. null = pick per job. Not a
  // FK: a deleted agent leaves a dangling id, which reads as unset.
  defaultJobAgentId: text('default_job_agent_id'),

  // CPU admission queue — when enabled, new job starts are held in a FIFO queue
  // while the box's CPU is at/over cpuQueueThreshold, then released one at a
  // time as CPU drops. Opt-in (off by default); threshold default 70%.
  cpuQueueEnabled: integer('cpu_queue_enabled', { mode: 'boolean' }).notNull().default(false),
  cpuQueueThreshold: integer('cpu_queue_threshold').notNull().default(70),

  // Isolate jobs — every job and personal terminal runs as its own OS user; browser jobs get
  // its protections when it is on (they do not need it). Off by default: off, every launch is exactly what it was (root).
  isolateJobs: integer('isolate_jobs', { mode: 'boolean' }).notNull().default(false),
  /** The team browser: one real Chrome for the workspace's jobs, signed in to team accounts. */
  teamBrowser: integer('team_browser', { mode: 'boolean' }).notNull().default(false),
  /** What the team browser asks a person's OK for (TeamBrowserApprovals): 'everything' | 'what-matters' | 'never'. */
  teamBrowserApprovals: text('team_browser_approvals').notNull().default('what-matters'),

  // Memory admission queue — the memory-pressure analogue of the CPU queue.
  // When enabled, new job starts are held while used-memory is at/over
  // memoryQueueThreshold, then released as memory frees up. Opt-in (off by
  // default); threshold default 80% (memory runs higher steady-state than CPU).
  memoryQueueEnabled: integer('memory_queue_enabled', { mode: 'boolean' }).notNull().default(false),
  memoryQueueThreshold: integer('memory_queue_threshold').notNull().default(80),

  // Which engine finds the issues in a PR audit: 'auto' | 'claude' | 'codex' | 'api'.
  // null = inherit the server's RUNHQ_AUDIT_ENGINE default. Owner-settable.
  auditEngine: text('audit_engine').$type<AuditEngineKind>(),
  // Per-CLI audit model and effort overrides. null = use server/default CLI model
  // or the CLI/model's own default effort.
  auditClaudeModel: text('audit_claude_model').$type<AuditClaudeModel>(),
  auditClaudeThinkingEffort: text('audit_claude_thinking_effort').$type<'low' | 'medium' | 'high' | 'xhigh' | 'max'>(),
  auditCodexModel: text('audit_codex_model').$type<'gpt-5.5' | 'gpt-5.6-sol'>(),
  auditCodexThinkingEffort: text('audit_codex_thinking_effort').$type<'low' | 'medium' | 'high' | 'xhigh'>(),

  // Claude account pool (services/claudeAccounts) — swap the workspace's live
  // Claude sign-in to another pooled account when the live one reaches
  // claudeAutoSwitchThreshold percent of any plan limit. On by default: the
  // pool only switches when it holds a second account with headroom.
  claudeAutoSwitch: integer('claude_auto_switch', { mode: 'boolean' }).notNull().default(true),
  claudeAutoSwitchThreshold: integer('claude_auto_switch_threshold').notNull().default(99),

  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
});

// ============================================================================
// Applied Migrations (tracks manual admin SQL migrations from admin/migrations/)
// ============================================================================

export const appliedMigrations = sqliteTable('applied_migrations', {
  // Migration filename (e.g. '2026-05-05-drop-vault.sql') — stable, unique key
  filename: text('filename').primaryKey(),
  appliedAt: integer('applied_at', { mode: 'timestamp' }).notNull(),
  // User ID of the admin who triggered the migration; null when applied via CLI.
  appliedBy: text('applied_by'),
  // SHA-256 of the SQL content at apply time, so we can detect tampered files.
  contentSha256: text('content_sha256').notNull(),
});

export type AppliedMigrationRow = typeof appliedMigrations.$inferSelect;
export type NewAppliedMigration = typeof appliedMigrations.$inferInsert;

// ============================================================================
// Channel Messages (for external messaging channels)
// ============================================================================

export const channelMessages = sqliteTable('channel_messages', {
  id: text('id').primaryKey(),
  agentId: text('agent_id').notNull(),
  conversationId: text('conversation_id').notNull(),
  direction: text('direction').notNull().$type<'incoming' | 'outgoing'>(),
  channelType: text('channel_type').notNull(),
  senderId: text('sender_id'),
  senderName: text('sender_name'),
  content: text('content').notNull(),
  contentType: text('content_type').notNull().$type<'text' | 'voice'>().default('text'),
  metadata: text('metadata'), // JSON string
  externalMessageId: text('external_message_id'), // For idempotency
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
});

// ============================================================================
// Rate Limits (per-user, per-channel rate limiting)
// ============================================================================

export const rateLimits = sqliteTable('rate_limits', {
  id: text('id').primaryKey(), // Format: channel_type:sender_id
  channelType: text('channel_type').notNull(),
  senderId: text('sender_id').notNull(),
  requestCount: integer('request_count').notNull().default(0),
  windowStart: integer('window_start').notNull(), // timestamp in ms
});

// ============================================================================
// Processed Messages (for idempotency / replay protection)
// ============================================================================

export const processedMessages = sqliteTable('processed_messages', {
  id: text('id').primaryKey(), // External message ID
  channelType: text('channel_type').notNull(),
  agentId: text('agent_id').notNull(),
  processedAt: integer('processed_at').notNull(), // timestamp in ms
});

// ============================================================================
// Agent Channel Config (per-agent channel settings)
// ============================================================================

export const agentChannelConfig = sqliteTable('agent_channel_config', {
  id: text('id').primaryKey(),
  agentId: text('agent_id').notNull().unique(),
  config: text('config').notNull(), // JSON string of AgentChannels
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
});

// ============================================================================
// Chat Channels (Discord-style text channels)
// ============================================================================

export const chatChannels = sqliteTable('chat_channels', {
  id: text('id').primaryKey(),
  serverId: text('server_id').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  previewUrl: text('preview_url'),
  enabledFeatures: text('enabled_features'), // JSON: ChannelFeature[] e.g. '["chat","preview","agent"]'
  isPrivate: integer('is_private', { mode: 'boolean' }).notNull().default(false),
  type: text('type').notNull().$type<'chat' | 'todo' | 'browser' | 'files' | 'workflow' | 'agent-edit'>().default('chat'),
  projectId: text('project_id'),
  categoryId: text('category_id'), // @deprecated — use projectId
  sortOrder: integer('sort_order').notNull().default(0),
  createdBy: text('created_by'),
  createdByName: text('created_by_name'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }),
  agentConfig: text('agent_config'), // JSON: AgentConfig
  todoConfig: text('todo_config'), // JSON: TodoChannelConfig (only meaningful for type='todo' channels)
  // Preview token expiry in seconds (null = use server default, 0 = never expire)
  previewTokenExpiry: integer('preview_token_expiry'),
  // FK to agent_entities: set on 'agent-edit' channels; CASCADE ensures the channel is wiped
  // when the template is deleted. Partial unique index enforces one editor channel per template.
  agentEntityId: text('agent_entity_id').references(() => agentEntities.id, { onDelete: 'cascade' }),
  // Non-null = channel has been archived (soft-delete). Set by
  // migrateArchiveOrphanChatChannels for orphan standalone chat channels.
  // Archived channels are excluded from listings but remain recoverable.
  archivedAt: integer('archived_at'),
  // Which of the server's agents an agent chat runs on (an agent_entities
  // id), or null for "no choice" — the server's default agent, resolved per
  // turn. Not a FK: a deleted agent leaves the room readable and the next
  // turn falls back to the default with a note.
  assistantAgentId: text('assistant_agent_id'),
  // The engine's resumable conversation for this room — a claude session id
  // or a codex thread id, whichever engine the room's agent runs on. Written
  // by the engine when it starts or resumes one (EngineTurn.rememberSession);
  // null until then. Server-owned: clients read it, never set it.
  assistantSessionId: text('assistant_session_id'),
});

// ============================================================================
// Agent Runtime State (transient execution state for agent-enabled channels)
// ============================================================================

export const agentRuntime = sqliteTable('agent_runtime', {
  channelId: text('channel_id').primaryKey(),
  status: text('status').notNull().$type<'idle' | 'working' | 'needs_help' | 'completed'>().default('idle'),
  statusSummary: text('status_summary'),
  objective: text('objective'),
  result: text('result'),
  error: text('error'),
  currentNode: text('current_node'),
  currentNodeType: text('current_node_type'),
  activeModality: text('active_modality').$type<'browser' | 'terminal' | 'ssh' | 'files' | 'chat' | null>(),
  executionType: text('execution_type').$type<'local' | 'ssh' | 'cloud' | null>(),
  capabilities: text('capabilities'), // JSON string array
  lastSeen: integer('last_seen'),
  openclawPort: integer('openclaw_port'),
  openclawPid: integer('openclaw_pid'),
  nextCheckAt: integer('next_check_at'),
  summary: text('summary'), // Auto-generated summary for group chat coordinator
  updatedAt: integer('updated_at').notNull(),
});

export const chatChannelMessages = sqliteTable('chat_channel_messages', {
  id: text('id').primaryKey(),
  channelId: text('channel_id').notNull().references(() => chatChannels.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull(),
  userName: text('user_name').notNull(),
  content: text('content').notNull(),
  metadata: text('metadata'), // JSON string — choiceRequest / workflowApproval token / card snapshots
  agentChannelId: text('agent_channel_id'), // Non-null for agent-sent messages
  attachments: text('attachments'), // JSON: [{type, ref, mimeType}]
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  editedAt: integer('edited_at', { mode: 'timestamp' }), // Non-null if message was edited
  deleted: integer('deleted', { mode: 'boolean' }), // Soft-delete flag
});

// ============================================================================
// Channel Agents (junction: which agent-channels are in which chat channels)
// ============================================================================

export const channelAgents = sqliteTable('channel_agents', {
  channelId: text('channel_id').notNull().references(() => chatChannels.id, { onDelete: 'cascade' }),
  agentChannelId: text('agent_channel_id').notNull().references(() => chatChannels.id, { onDelete: 'cascade' }),
  joinedAt: integer('joined_at').notNull(),
});

// ============================================================================
// Server Roles (Discord-style)
// ============================================================================

export const serverRoles = sqliteTable('server_roles', {
  id: text('id').primaryKey(),
  serverId: text('server_id').notNull(),
  name: text('name').notNull(),
  color: text('color'),
  position: integer('position').notNull().default(0),
  permissions: text('permissions').notNull(), // JSON string of PermissionSet
  isEveryone: integer('is_everyone', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull(),
});

export const userRoles = sqliteTable('user_roles', {
  id: text('id').primaryKey(),
  serverId: text('server_id').notNull(),
  userId: text('user_id').notNull(),
  roleId: text('role_id').notNull().references(() => serverRoles.id, { onDelete: 'cascade' }),
  assignedAt: integer('assigned_at', { mode: 'timestamp' }).notNull(),
});

/**
 * Roles granted ahead of time to someone invited by email who has no session
 * here yet (they may not even have a RunHQ account). Keyed by the invite's
 * email, normalized to lower case. The first time a person whose BE-attested
 * session email matches signs in to this workspace, every grant for that email
 * becomes a real user_roles row and the pending rows are deleted — see
 * RoleService.redeemPendingRoleGrants.
 */
export const pendingRoleGrants = sqliteTable('pending_role_grants', {
  serverId: text('server_id').notNull(),
  email: text('email').notNull(),
  roleId: text('role_id').notNull().references(() => serverRoles.id, { onDelete: 'cascade' }),
  grantedAt: integer('granted_at', { mode: 'timestamp' }).notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.serverId, t.email, t.roleId] }) }));

export const channelRoleOverrides = sqliteTable('channel_role_overrides', {
  id: text('id').primaryKey(),
  channelId: text('channel_id').notNull().references(() => chatChannels.id, { onDelete: 'cascade' }),
  roleId: text('role_id').notNull().references(() => serverRoles.id, { onDelete: 'cascade' }),
  allow: text('allow').notNull(), // JSON string of PermissionSet
  deny: text('deny').notNull(),   // JSON string of PermissionSet
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
});

export const categoryRoleOverrides = sqliteTable('category_role_overrides', {
  id: text('id').primaryKey(),
  categoryId: text('category_id').notNull().references(() => categories.id, { onDelete: 'cascade' }),
  roleId: text('role_id').notNull().references(() => serverRoles.id, { onDelete: 'cascade' }),
  allow: text('allow').notNull(), // JSON string of PermissionSet
  deny: text('deny').notNull(),   // JSON string of PermissionSet
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
});

export const agentRoleOverrides = sqliteTable('agent_role_overrides', {
  id: text('id').primaryKey(),
  agentId: text('agent_id').notNull().references(() => chatChannels.id, { onDelete: 'cascade' }),
  roleId: text('role_id').notNull().references(() => serverRoles.id, { onDelete: 'cascade' }),
  allow: text('allow').notNull(), // JSON string of PermissionSet
  deny: text('deny').notNull(),   // JSON string of PermissionSet
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
});

export const projectRoleOverrides = sqliteTable('project_role_overrides', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull(),
  roleId: text('role_id').notNull().references(() => serverRoles.id, { onDelete: 'cascade' }),
  allow: text('allow').notNull(), // JSON string of PermissionSet
  deny: text('deny').notNull(),   // JSON string of PermissionSet
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
});

// ============================================================================
// Invite Links
// ============================================================================

export const inviteLinks = sqliteTable('invite_links', {
  id: text('id').primaryKey(),
  serverId: text('server_id').notNull(),
  code: text('code').notNull().unique(),
  createdBy: text('created_by'),
  expiresAt: integer('expires_at').notNull(), // timestamp ms
  maxUses: integer('max_uses'), // null = unlimited
  uses: integer('uses').notNull().default(0),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
});

// ============================================================================
// Redesign: Projects, Agent Entities, Todos, Jobs
// ============================================================================

/** Project — lightweight category container (name, icon, color) */
export const projects = sqliteTable('projects', {
  id: text('id').primaryKey(),
  serverId: text('server_id').notNull(),
  name: text('name').notNull(),
  icon: text('icon'),
  color: text('color'),
  startingFolder: text('starting_folder'),
  tabs: text('tabs'), // JSON-encoded ProjectTabEntry[]
  prPreviewStartCommand: text('pr_preview_start_command'), // @deprecated legacy single PR-preview dev-server command (mirror of first prPreviewStartCommands entry)
  prPreviewStartCommands: text('pr_preview_start_commands'), // JSON-encoded PrPreviewStartCommand[] (worktree dev-server commands, $PORT)
  prPreviewSetupCommand: text('pr_preview_setup_command'), // one-time PR-preview setup/install command (worktree, runs before start)
  // Single preview slot (2026-08-04)
  previewMode: text('preview_mode'), // 'split' | 'slot'; null = split (today's behavior)
  previewBasePort: integer('preview_base_port'), // pinned slot base port ('slot' mode only)
  previewServices: text('preview_services'),
  previewCopyPaths: text('preview_copy_paths'), // JSON string[] — opt-in files copied into preview worktrees // JSON-encoded PreviewServiceEntry[] (shared daemons, never slot-owned)
  previewMainDisabled: integer('preview_main_disabled').notNull().default(0), // suppresses main auto-restore
  // JSON-encoded AutoCloseDeployedJobsConfig (project-wide policy). Column name
  // kept as `auto_archive_jobs` for backward compat; tolerates the legacy
  // {idleThresholdMs, parentTodoStatus} shape on read (see TankService).
  autoCloseDeployedJobs: text('auto_archive_jobs'),
  deployConfig: text('deploy_config'), // JSON-encoded DeployConfig (per-environment deploy settings)
  deployHistory: text('deploy_history'), // JSON-encoded DeployRecord[] (most-recent-first, capped)
  // JSON AutoDeployConfig — deploy after merging (2026-10-30). Null = never set up (off).
  autoDeploy: text('auto_deploy'),
  // JSON ScheduledDeploy — the deploy that landed work has scheduled, or null.
  scheduledDeploy: text('scheduled_deploy'),
  // JSON AutoFixTestsConfig — fix failed tests (2026-10-30). Null = never set up (off).
  autoFixTests: text('auto_fix_tests'),
  // JSON AutoFixTestsState — the fix jobs started since the tests last passed, or null.
  autoFixTestsState: text('auto_fix_tests_state'),
  // JSON DeployFixLoop[] — "Deploy until it works" (2026-11-04), one per environment.
  deployFixLoops: text('deploy_fix_loops'),
  // JSON QueuedDeploy[] — deploys queued behind a running one (2026-12-02), one per environment.
  queuedDeploys: text('queued_deploys'),
  sortOrder: integer('sort_order').notNull().default(0),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  sandboxEnabled: integer('sandbox_enabled').notNull().default(0),
  sandboxTrusted: integer('sandbox_trusted').notNull().default(0),
  // Worktree Rules ship OFF by default — a project opts in from Settings.
  worktreeRulesEnabled: integer('worktree_rules_enabled').notNull().default(0),
  worktreeRulesDeniedGlobs: text('worktree_rules_denied_globs')
    .notNull()
    .default('[".env",".env.*","**/.env","**/.env.*"]'),
  githubInstallationId: integer('github_installation_id'),
  githubRepoOwner: text('github_repo_owner'),
  githubRepoName: text('github_repo_name'),
  githubDefaultBranch: text('github_default_branch'),
  baseBranchOverride: text('base_branch_override'),
  githubLinkedAt: integer('github_linked_at'),
  githubLinkedByUserId: text('github_linked_by_user_id'),
  githubAutoAuditEnabled: integer('github_auto_audit_enabled').notNull().default(0),
  githubAutoFixEnabled: integer('github_auto_fix_enabled').notNull().default(0),
  githubAutoResolveConflictsEnabled: integer('github_auto_resolve_conflicts_enabled').notNull().default(0),
  githubAutoMergeEnabled: integer('github_auto_merge_enabled').notNull().default(0),
  /** JSON string[] — whose work auto-merge may merge (see ProjectGithubLink.autoMergeUserIds). */
  githubAutoMergeUserIds: text('github_auto_merge_user_ids'),
  /** JSON string[] — app users (widget user ids) whose widget tickets auto-merge may merge (see ProjectGithubLink.autoMergeAppUserIds). */
  githubAutoMergeAppUserIds: text('github_auto_merge_app_user_ids'),
  githubAutoSyncBaseEnabled: integer('github_auto_sync_base_enabled').notNull().default(0),
});

/**
 * AI audit of a pull request — one row per (project, PR number), enforced by a
 * unique index; re-running an audit replaces the previous result.
 */
export const prAudits = sqliteTable('pr_audits', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull(),
  prNumber: integer('pr_number').notNull(),
  status: text('status').notNull().$type<'running' | 'completed' | 'error' | 'fixing'>(),
  verdict: text('verdict').$type<'pass' | 'fail'>(),
  summary: text('summary'),
  issues: text('issues'), // JSON-encoded PrAuditIssue[]
  error: text('error'),
  trigger: text('triggered_by').notNull().$type<'auto' | 'manual'>(),
  jobId: text('job_id'),
  headRef: text('head_ref'),
  /** The commit the audit reviewed — what makes a stored audit re-usable or stale. */
  headSha: text('head_sha'),
  model: text('model'),
  /** JSON PrAuditAutoFixStop — auto-fix gave up on this verdict; null otherwise. */
  autoFixStopped: text('auto_fix_stopped'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});
export type PrAuditRow = typeof prAudits.$inferSelect;

/**
 * The persisted half of WorktreeMetricsService's cache — the expensive, derived
 * columns of the Git tab's worktree list.
 *
 * A worktree's disk size: apparent bytes unique to the checkout (the
 * `find -links 1` walk; null when it couldn't be measured) and when it was
 * measured — stale-while-revalidate on read. One row per worktree path.
 */
export const worktreeMetrics = sqliteTable('worktree_metrics', {
  worktreePath: text('worktree_path').primaryKey(),
  sizeBytes: integer('size_bytes'),
  sizeMeasuredAt: integer('size_measured_at').notNull(),
});
export type WorktreeMetricsRow = typeof worktreeMetrics.$inferSelect;

/**
 * The permission mode a Claude Code conversation last ran in under a RunHQ
 * chat process, so a relaunch continues in it (`--resume` does not). Read
 * and written by `SqliteConversationModeLedger`.
 */
export const claudeConversationModes = sqliteTable('claude_conversation_modes', {
  claudeSessionId: text('claude_session_id').primaryKey(),
  permissionMode: text('permission_mode').notNull(),
  setAt: integer('set_at').notNull(),
});

/**
 * The model and `--effort` the person chose for a Claude Code conversation
 * under a RunHQ chat process, so a relaunch naming neither continues with them
 * (a flagless `--resume` does not). Null: never chosen. Read and written by
 * `SqliteConversationSettingsLedger`.
 */
export const claudeConversationSettings = sqliteTable('claude_conversation_settings', {
  claudeSessionId: text('claude_session_id').primaryKey(),
  model: text('model'),
  effort: text('effort'),
  setAt: integer('set_at').notNull(),
});

/**
 * A Claude Code conversation to continue from a point other than its
 * transcript's end (a rewind, a fork) until the CLI files the next message
 * there. Read and written by `SqliteConversationBranchLedger`.
 */
export const claudeConversationBranches = sqliteTable('claude_conversation_branches', {
  claudeSessionId: text('claude_session_id').primaryKey(),
  sourceSessionId: text('source_session_id').notNull(),
  resumeAt: text('resume_at'),
  name: text('name'),
  setAt: integer('set_at').notNull(),
});

/**
 * A worktree's divergence from ONE base branch: ahead-count / merged-ness of
 * its HEAD against that base's tip, exact for the (head_sha, base_sha) pair it
 * was computed for. Keyed by (path, base branch) — projects that share a
 * checkout need not share a base, and the answer differs per base.
 */
export const worktreeDivergence = sqliteTable('worktree_divergence', {
  worktreePath: text('worktree_path').notNull(),
  baseBranch: text('base_branch').notNull(),
  headSha: text('head_sha').notNull(),
  baseSha: text('base_sha').notNull(),
  aheadOfBase: integer('ahead_of_base'),
  /** 0/1; null when unknown for the recorded (head_sha, base_sha). */
  mergedIntoBase: integer('merged_into_base'),
}, (t) => ({ pk: primaryKey({ columns: [t.worktreePath, t.baseBranch] }) }));
export type WorktreeDivergenceRow = typeof worktreeDivergence.$inferSelect;

/**
 * Per-project filesystem sandbox allowlist — host paths bound into the project's
 * mount namespace beyond the default Tier 1 (project root + user home essentials).
 * Tier 2 = auto-detected dev tooling (~/.cache/pnpm, etc.); Tier 3 = user-added.
 */
export const projectSandboxAllowlist = sqliteTable('project_sandbox_allowlist', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  projectId: text('project_id').notNull(),
  hostPath: text('host_path').notNull(),
  sandboxPath: text('sandbox_path').notNull(),
  mode: text('mode').notNull().$type<'ro' | 'rw'>(),
  tier: integer('tier').notNull().$type<2 | 3>(),
  addedBy: text('added_by').notNull(),
  addedAt: integer('added_at').notNull(),
});
export type ProjectSandboxAllowlistRow = typeof projectSandboxAllowlist.$inferSelect;
export type NewProjectSandboxAllowlistEntry = typeof projectSandboxAllowlist.$inferInsert;

/** Agent entity — persistent server-wide identity */
export const agentEntities = sqliteTable('agent_entities', {
  id: text('id').primaryKey(),
  serverId: text('server_id').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  character: text('character').$type<'bot' | 'dog' | 'fish' | 'lobster' | 'man' | 'witch' | 'woman' | 'worker' | null>(),
  systemPrompt: text('system_prompt'),
  model: text('model'),
  enabledTools: text('enabled_tools'), // JSON array of tool category strings
  // Kept for old rows, no longer read or written: the headless browser pool it chose a backend for is gone.
  browserBackend: text('browser_backend'),
  startingFolder: text('starting_folder'),
  startingCommand: text('starting_command'),
  jobStartCommand: text('job_start_command'),
  // NOTE: the `pinned_chat` SQLite column may still exist in legacy DBs but is no
  // longer read or written by application code. Migrated to
  // server_settings.default_pinned_chat (see ServerSettingsService).
  capabilities: text('capabilities'), // JSON: freeform description
  memory: text('memory'), // JSON: persistent cross-session knowledge
  runtime: text('runtime').notNull().$type<'peonbot' | 'openclaw'>().default('peonbot'),
  config: text('config'), // JSON: additional config
  // The starter template the agent was created from ('general' | 'support' |
  // 'claude-code' | 'codex' | 'claude-code-widget' | 'codex-widget'). Drives template-gated
  // behavior at job start (e.g. 'claude-code-widget' → isolated worktree+branch).
  // Nullable for agents created before this column existed.
  starterTemplate: text('starter_template'),
  autoStartTasks: integer('auto_start_tasks', { mode: 'boolean' }).notNull().default(true),
  // execution_mode column is a vestigial DB artifact from the removed executionMode
  // setting (dropped in feat/wildcard-agent). The column remains in the live SQLite
  // schema for existing DBs but is no longer read or written by application code.
  // Do NOT re-add it to the Drizzle schema.
  undeletable: integer('undeletable', { mode: 'boolean' }).notNull().default(false),
  sortOrder: integer('sort_order').notNull().default(0),
  createdBy: text('created_by'),
  createdByName: text('created_by_name'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

/** Workspace-local execution/presentation state for canonical tasks */
export const canonicalTaskExecutionStates = sqliteTable('canonical_task_execution_states', {
  todoId: text('todo_id').primaryKey(),
  canonicalTaskId: text('canonical_task_id').notNull(),
  serverId: text('server_id').notNull(),
  projectId: text('project_id').notNull().default(''),
  channelId: text('channel_id'),
  assignedAgentId: text('assigned_agent_id'),
  jobId: text('job_id'),
  /** Isolated worktree branch for this task; outlives the job (hard-deleted on unassign). */
  gitBranch: text('git_branch'),
  /**
   * When the task first entered a `deployed:<env>` status (epoch ms), or null.
   * Set-once and preserved across staging→prod re-promotion; cleared if the task
   * leaves a deployed status. Anchors the auto-close-deployed-jobs timer.
   */
  deployedAt: integer('deployed_at'),
  sortOrder: integer('sort_order').notNull().default(0),
  isPinned: integer('is_pinned').notNull().default(0),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

/** Workspace-local cache state for canonical task attachments */
export const taskAttachmentMaterializations = sqliteTable('task_attachment_materializations', {
  canonicalAttachmentId: text('canonical_attachment_id').primaryKey(),
  localFilename: text('local_filename').notNull(),
  status: text('status').notNull().$type<'materializing' | 'local_ready' | 'failed'>().default('materializing'),
  sourceStorageKey: text('source_storage_key'),
  mimeType: text('mime_type'),
  originalName: text('original_name'),
  lastError: text('last_error'),
  lastMaterializedAt: integer('last_materialized_at'),
  updatedAt: integer('updated_at').notNull(),
});

/** Job — long-lived execution context */
export const jobs = sqliteTable('jobs', {
  id: text('id').primaryKey(),
  serverId: text('server_id').notNull(),
  projectId: text('project_id').notNull(),
  // Nullable: jobs created via QuickTask "+ New Agent" carry their full
  // agent config in the channel + forked workflow and do not need (or want)
  // a persistent agent_entities row. See server/src/db/index.ts migration
  // migrateAgentIdNullable for the schema change on existing databases.
  agentId: text('agent_id'),
  todoId: text('todo_id'),
  name: text('name'),
  status: text('status').notNull().$type<'idle' | 'working' | 'needs_help' | 'running' | 'queued' | 'paused' | 'closing' | 'completed'>().default('idle'),
  /** True when this job is driven by an untrusted (not member-written) ticket; derived from isUntrustedTodoSource(todo.sourceType) at creation. */
  untrusted: integer('untrusted').notNull().default(0),
  /** Creation-time snapshot; default keeps every pre-feature job terminal-owned. */
  coderLaunchMode: text('coder_launch_mode').notNull().$type<'chat' | 'terminal'>().default('terminal'),
  /** The model its starter chose for the coder (New job); null = the coder's default. Read when its first conversation starts. */
  coderModel: text('coder_model'),
  statusSummary: text('status_summary'),
  objective: text('objective'),
  result: text('result'),
  error: text('error'),
  currentNode: text('current_node'),
  currentNodeType: text('current_node_type'),
  activeModality: text('active_modality').$type<'browser' | 'terminal' | 'ssh' | 'files' | 'chat' | null>(),
  executionType: text('execution_type').$type<'local' | 'ssh' | 'cloud' | null>(),
  gitBranch: text('git_branch'),
  gitWorktreePath: text('git_worktree_path'),
  previewUrl: text('preview_url'),
  previewPort: integer('preview_port'),
  lastSeen: integer('last_seen'),
  openclawPort: integer('openclaw_port'),
  openclawPid: integer('openclaw_pid'),
  nextCheckAt: integer('next_check_at'),
  /** Epoch ms when placed in the CPU admission queue (status 'queued'); null otherwise. */
  queuedAt: integer('queued_at'),
  /**
   * JSON `QueuedStartDescriptor` — the durable, serializable description of the
   * start that the admission queue is holding for this job (status 'queued').
   * The queue itself is in-memory, so without this a restart loses the start
   * thunk and the job can never run. Cleared when the job is released.
   */
  queuedStart: text('queued_start'),
  summary: text('summary'),
  configSnapshot: text('config_snapshot'), // JSON: agent config at job creation
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  channelId: text('channel_id'), // backing channel for modality/chat
  ownerUserId: text('owner_user_id'), // job owner (initialised to the triggering user; null = system/unassigned; mutable)
  startedByUserId: text('started_by_user_id'), // who triggered the job (null = system/unknown); immutable, unlike owner_user_id
  startedByWidgetUserId: text('started_by_widget_user_id'), // widget user (not a member) who triggered the job; display only, immutable
  startedByWidgetUserName: text('started_by_widget_user_name'), // their display name, set with started_by_widget_user_id
  origin: text('origin'), // the tool that started the job (a ToolId, e.g. 'evolve'); null = a person's own job. Immutable
  sortOrder: integer('sort_order').notNull().default(0),
  closedAt: integer('closed_at'),
  /** Set when the job has been archived (soft-delete). Filtered out of default queries. */
  archivedAt: integer('archived_at'),
  /**
   * JSON-encoded `JobArchiveReason` — WHY the row was archived, written by the
   * same statement that sets `archived_at` and cleared with it. Null on rows
   * archived before this column existed.
   */
  archiveReason: text('archive_reason'),
  /**
   * When the job last came BACK from the archive (`JobService.unarchive`);
   * null on a job that has never been un-archived. It is the record that a
   * person (or the task going back to work) overruled an archive, and it is
   * what stops an automatic sweep from re-applying a verdict older than that
   * override: `archive()` refuses a cause that predates it, and the
   * deployed-jobs reaper never selects a job un-archived after the deployment
   * it is judging. Without it an un-archive of any job the reaper's rule
   * applied to was undone on the reaper's very next tick.
   */
  unarchivedAt: integer('unarchived_at'),
  /**
   * Set when a PERSON brought the job back from the archive
   * (`JobService.unarchiveByUser`); cleared when a person archives it again.
   * While set the job is exempt from every automatic archive, like a pin:
   * `unarchived_at` alone only refuses causes older than the un-archive, so
   * the next deploy of the job's own branch archived it straight back.
   */
  keptAt: integer('kept_at'),
  /**
   * Set when a PERSON ended the job's session (End session → `JobLifecycleService.close`);
   * cleared the moment the job is worked again. `completed` alone cannot say this:
   * an agent finishing its round lands there too, and every automatic GitHub
   * follow-up reads `completed` as "at rest, safe to drive" — so without this an
   * ended job was reopened by auto-resolve within a second of End session.
   */
  endedAt: integer('ended_at'),
  /**
   * Set when a user pinned the job. A pinned job is exempt from every
   * AUTOMATIC removal (the deployed-jobs reaper and the post-deploy
   * fully-merged auto-close) no matter how long it has been done/deployed;
   * explicit user actions (End Session / Delete) still apply.
   */
  pinnedAt: integer('pinned_at'),
  /**
   * The commit the coder last declared ready (`runhq ready-for-review`): its
   * worktree's HEAD at that moment. Null before the first declaration. The
   * coder's own word that THIS commit is the finished work — unlike `status`,
   * which the activity monitor re-guesses from the screen afterwards. Auto-merge
   * reads it (a PR whose head is the declared commit is finished work).
   */
  readyHeadSha: text('ready_head_sha'),
  /**
   * JSON-encoded `ShippedReopenMarker` — set while this job's resumed round has
   * knocked its linked ticket out of a SHIPPING status (reviewed / merged /
   * deployed) and back to `in_progress`. It records the status to put back and
   * the published commit that must still be the branch's tip for putting it
   * back to be honest. Null whenever no such reopen is outstanding, which is
   * almost always. See `services/resumedRoundTicketSync.ts`.
   */
  reopenedFrom: text('reopened_from'),
});

/** Job conversations */
export const jobConversations = sqliteTable('job_conversations', {
  id: text('id').primaryKey(),
  jobId: text('job_id').notNull(),
  title: text('title'),
  createdAt: integer('created_at').notNull(),
});

/** Job messages */
export const jobMessages = sqliteTable('job_messages', {
  id: text('id').primaryKey(),
  conversationId: text('conversation_id').notNull(),
  role: text('role').notNull().$type<'user' | 'assistant' | 'system'>(),
  content: text('content').notNull(),
  metadata: text('metadata'), // JSON
  createdAt: integer('created_at').notNull(),
});

// ============================================================================
// Server Logs (lifecycle events, errors, diagnostics)
// ============================================================================

export const serverLogs = sqliteTable('server_logs', {
  id: text('id').primaryKey(),
  serverId: text('server_id').notNull(),
  level: text('level').notNull().$type<'info' | 'warn' | 'error'>(),
  category: text('category').notNull().$type<'lifecycle' | 'session' | 'agent' | 'browser' | 'network' | 'database' | 'error'>(),
  message: text('message').notNull(),
  details: text('details'), // JSON string for extra context
  createdAt: integer('created_at').notNull(), // timestamp ms
});

/** Job compression state */
export const jobCompressionState = sqliteTable('job_compression_state', {
  jobId: text('job_id').primaryKey(),
  lastSummarizedIndex: integer('last_summarized_index').notNull().default(0),
  lastMaskingMessageCount: integer('last_masking_message_count').notNull().default(0),
  totalCompressions: integer('total_compressions').notNull().default(0),
});

// ============================================================================
// Type exports for use in services
// ============================================================================

export type ServerInfoRow = typeof serverInfo.$inferSelect;
export type AgentRow = typeof agents.$inferSelect;
export type CategoryRow = typeof categories.$inferSelect;
export type AgentGroupRow = typeof agentGroups.$inferSelect;
export type ConversationRow = typeof conversations.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;

export type NewServerInfo = typeof serverInfo.$inferInsert;
export type NewAgent = typeof agents.$inferInsert;
export type NewCategory = typeof categories.$inferInsert;
export type NewAgentGroup = typeof agentGroups.$inferInsert;
export type NewConversation = typeof conversations.$inferInsert;
export type NewMessage = typeof messages.$inferInsert;
export type ServerSettingsRow = typeof serverSettings.$inferSelect;
export type NewServerSettings = typeof serverSettings.$inferInsert;
export type ChannelMessageRow = typeof channelMessages.$inferSelect;
export type NewChannelMessage = typeof channelMessages.$inferInsert;
export type RateLimitRow = typeof rateLimits.$inferSelect;
export type ProcessedMessageRow = typeof processedMessages.$inferSelect;
export type AgentChannelConfigRow = typeof agentChannelConfig.$inferSelect;
/**
 * What an agent chat is waiting for: one row per armed automation.
 *
 * `kind` discriminates. A TRIGGER carries `event`/`scope`/`matchRules` and is
 * matched against the server's own event bus; a SCHEDULE carries `cron` (with
 * `timezone`, and an optional `startsAt`/`endsAt` window) or a one-shot
 * `runAt`, and is mirrored to the cloud scheduler, which wakes this machine
 * to fire it. Both carry `instruction` — what the agent is told when it
 * fires — and `createdBy`, the identity the unattended turn runs as.
 *
 * Deliberately one table with nullable halves rather than two: the UI, the
 * API and the firing path all treat them as one list ("what this chat is
 * waiting for"), and a CHECK across a discriminated union would only
 * duplicate the validation ChatAutomationService already has to do to parse
 * the cron.
 */
export const chatAutomations = sqliteTable('chat_automations', {
  id: text('id').primaryKey(),
  serverId: text('server_id').notNull(),
  channelId: text('channel_id').notNull().references(() => chatChannels.id, { onDelete: 'cascade' }),
  kind: text('kind').notNull().$type<'trigger' | 'schedule'>(),
  instruction: text('instruction').notNull(),
  createdBy: text('created_by'),
  createdByName: text('created_by_name'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  // trigger
  event: text('event'),
  scope: text('scope'),            // JSON: ChatTriggerScope
  matchRules: text('match_rules'), // JSON: ChatTriggerMatch
  once: integer('once', { mode: 'boolean' }).notNull().default(true),
  // schedule
  cron: text('cron'),
  timezone: text('timezone'),
  runAt: integer('run_at'),
  startsAt: integer('starts_at'),
  endsAt: integer('ends_at'),
  // bookkeeping
  lastFiredAt: integer('last_fired_at'),
  fireCount: integer('fire_count').notNull().default(0),
  lastError: text('last_error'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at'),
});

export type ChatAutomationRow = typeof chatAutomations.$inferSelect;
export type NewChatAutomation = typeof chatAutomations.$inferInsert;

/**
 * The in-process scheduler's schedules (Community's `LocalScheduler`): one row
 * per (owner, trigger node), replaced as a set whenever the owner syncs. All
 * instants are epoch ms. See the DDL in db/index.ts for the claim invariants.
 */
export const localCronSchedules = sqliteTable('local_cron_schedules', {
  id: text('id').primaryKey(),
  ownerKind: text('owner_kind').notNull().$type<'agent' | 'job' | 'chat' | 'project'>(),
  ownerId: text('owner_id').notNull(),
  triggerNodeId: text('trigger_node_id').notNull(),
  workflowVersion: integer('workflow_version').notNull(),
  schedule: text('schedule'),
  timezone: text('timezone'),
  startsAt: integer('starts_at'),
  endsAt: integer('ends_at'),
  oneShot: integer('one_shot', { mode: 'boolean' }).notNull().default(false),
  nextFireAt: integer('next_fire_at').notNull(),
  lastFiredAt: integer('last_fired_at'),
  /** What the last fire came to (`accepted`, `skipped: <reason>`, `not_found: <message>`, …). */
  lastOutcome: text('last_outcome'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (t) => ({
  ownerNode: unique('local_cron_schedules_owner_node').on(t.ownerKind, t.ownerId, t.triggerNodeId),
}));

export type LocalCronScheduleRow = typeof localCronSchedules.$inferSelect;

export type ChatChannelRow = typeof chatChannels.$inferSelect;
export type NewChatChannel = typeof chatChannels.$inferInsert;
export type ChatChannelMessageRow = typeof chatChannelMessages.$inferSelect;
export type NewChatChannelMessage = typeof chatChannelMessages.$inferInsert;
export type ServerRoleRow = typeof serverRoles.$inferSelect;
export type NewServerRole = typeof serverRoles.$inferInsert;
export type UserRoleRow = typeof userRoles.$inferSelect;
export type NewUserRole = typeof userRoles.$inferInsert;
export type PendingRoleGrantRow = typeof pendingRoleGrants.$inferSelect;
export type ChannelRoleOverrideRow = typeof channelRoleOverrides.$inferSelect;
export type NewChannelRoleOverride = typeof channelRoleOverrides.$inferInsert;
export type CategoryRoleOverrideRow = typeof categoryRoleOverrides.$inferSelect;
export type NewCategoryRoleOverride = typeof categoryRoleOverrides.$inferInsert;
export type AgentRoleOverrideRow = typeof agentRoleOverrides.$inferSelect;
export type NewAgentRoleOverride = typeof agentRoleOverrides.$inferInsert;
export type ProjectRoleOverrideRow = typeof projectRoleOverrides.$inferSelect;
export type NewProjectRoleOverride = typeof projectRoleOverrides.$inferInsert;
export type AgentCompressionStateRow = typeof agentCompressionState.$inferSelect;
export type AgentRuntimeRow = typeof agentRuntime.$inferSelect;
export type NewAgentRuntime = typeof agentRuntime.$inferInsert;
export type InviteLinkRow = typeof inviteLinks.$inferSelect;
export type NewInviteLink = typeof inviteLinks.$inferInsert;
export type ChannelAgentRow = typeof channelAgents.$inferSelect;
export type NewChannelAgent = typeof channelAgents.$inferInsert;

// Server logs type exports
export type ServerLogRow = typeof serverLogs.$inferSelect;
export type NewServerLog = typeof serverLogs.$inferInsert;

// Redesign type exports
export type ProjectRow = typeof projects.$inferSelect;
export type NewProject = typeof projects.$inferInsert;
export type AgentEntityRow = typeof agentEntities.$inferSelect;
export type NewAgentEntity = typeof agentEntities.$inferInsert;
export type JobRow = typeof jobs.$inferSelect;
export type NewJob = typeof jobs.$inferInsert;
export type JobConversationRow = typeof jobConversations.$inferSelect;
export type NewJobConversation = typeof jobConversations.$inferInsert;
export type JobMessageRow = typeof jobMessages.$inferSelect;
export type NewJobMessage = typeof jobMessages.$inferInsert;
export type JobCompressionStateRow = typeof jobCompressionState.$inferSelect;

// ============================================================================
// Workflow Editor (agent_workflows, job_workflows, workflow_runs, steps)
// ============================================================================

export const agentWorkflows = sqliteTable('agent_workflows', {
  id: text('id').primaryKey(),
  agentId: text('agent_id')
    .notNull()
    .references(() => agentEntities.id, { onDelete: 'cascade' })
    .unique(),
  version: integer('version').notNull().default(1),
  definition: text('definition').notNull(),       // JSON-encoded WorkflowDefinition
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export type AgentWorkflowRow = typeof agentWorkflows.$inferSelect;

export const jobWorkflows = sqliteTable('job_workflows', {
  id: text('id').primaryKey(),
  jobId: text('job_id')
    .notNull()
    .references(() => jobs.id, { onDelete: 'cascade' })
    .unique(),
  // Nullable: a job's forked workflow no longer requires a master agent —
  // QuickTask jobs fork from buildDefaultWorkflow(template) directly.
  agentId: text('agent_id'),
  definition: text('definition').notNull(),
  forkedFromVersion: integer('forked_from_version').notNull(),
  forkedAt: integer('forked_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export type JobWorkflowRow = typeof jobWorkflows.$inferSelect;

export const workflowRuns = sqliteTable('workflow_runs', {
  id: text('id').primaryKey(),
  jobId: text('job_id').notNull(),
  // Nullable for jobs that have no persistent agent_entities row.
  agentId: text('agent_id'),
  definitionSnapshot: text('definition_snapshot').notNull(),     // JSON
  status: text('status').notNull(),                              // queued|running|completed|failed|cancelled
  triggerNodeId: text('trigger_node_id').notNull(),
  triggerInput: text('trigger_input'),                           // JSON, truncated
  ctx: text('ctx').notNull().default('{}'),                      // JSON, accumulating
  resources: text('resources').notNull().default('[]'),          // JSON, V1.5 populated
  startedAt: integer('started_at').notNull(),
  endedAt: integer('ended_at'),
  error: text('error'),                                          // JSON {nodeId, message}
});

export const workflowRunSteps = sqliteTable('workflow_run_steps', {
  id: text('id').primaryKey(),
  runId: text('run_id')
    .notNull()
    .references(() => workflowRuns.id, { onDelete: 'cascade' }),
  nodeId: text('node_id').notNull(),
  nodeType: text('node_type').notNull(),
  status: text('status').notNull(),
  input: text('input'),
  output: text('output'),
  error: text('error'),
  startedAt: integer('started_at').notNull(),
  endedAt: integer('ended_at'),
  durationMs: integer('duration_ms'),
});

export type WorkflowRunRow = typeof workflowRuns.$inferSelect;
export type WorkflowRunStepRow = typeof workflowRunSteps.$inferSelect;

export const workflowRunEvents = sqliteTable('workflow_run_events', {
  id: text('id').primaryKey(),                                     // wre_<ulid>
  runId: text('run_id')
    .notNull()
    .references(() => workflowRuns.id, { onDelete: 'cascade' }),
  jobId: text('job_id').notNull(),
  channelId: text('channel_id').notNull(),
  seq: integer('seq').notNull(),
  type: text('type').notNull(),
  nodeId: text('node_id'),                                         // null for run-level events
  payload: text('payload').notNull(),                              // JSON, secrets masked
  occurredAt: integer('occurred_at').notNull(),
});

export type WorkflowRunEventRow = typeof workflowRunEvents.$inferSelect;

// Per-run cursor + ctx snapshot, written by the engine at each node boundary
// (D2) and swept on startup to fail-loud orphaned runs (D3). Checkpoints
// evaporate with their run via the ON DELETE CASCADE FK to workflow_runs.
export const workflowRunCheckpoints = sqliteTable('workflow_run_checkpoints', {
  runId: text('run_id')
    .primaryKey()
    .references(() => workflowRuns.id, { onDelete: 'cascade' }),
  jobId: text('job_id').notNull(),
  cursorNodeId: text('cursor_node_id').notNull(),
  ctxJson: text('ctx_json').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export type WorkflowRunCheckpointRow = typeof workflowRunCheckpoints.$inferSelect;

// ============================================================================
// Agent Memory (cross-run, agent-scoped domain facts — graph-invariant)
// ============================================================================

export const agentMemory = sqliteTable('agent_memory', {
  agentId: text('agent_id').notNull(),
  namespace: text('namespace').notNull(),
  key: text('key').notNull(),
  value: text('value').notNull(),                 // JSON-encoded domain fact
  writtenByRunId: text('written_by_run_id'),      // provenance
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.agentId, t.namespace, t.key] }) }));

export type AgentMemoryRow = typeof agentMemory.$inferSelect;

// ============================================================================
// Operator (M5 — Operator Foundation)
// ============================================================================

export const operatorAgents = sqliteTable('operator_agents', {
  id: text('id').primaryKey(),
  channelId: text('channel_id')
    .notNull()
    .unique()
    .references(() => chatChannels.id, { onDelete: 'cascade' }),
  workflowId: text('workflow_id').notNull(),
  model: text('model').notNull(),
  systemPrompt: text('system_prompt'),
  thinkingBudget: integer('thinking_budget').notNull().default(4096),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const operatorTurns = sqliteTable('operator_turns', {
  id: text('id').primaryKey(),
  operatorId: text('operator_id')
    .notNull()
    .references(() => operatorAgents.id, { onDelete: 'cascade' }),
  channelId: text('channel_id').notNull(),
  userMessageId: text('user_message_id').notNull(),
  phase: text('phase').notNull().$type<
    | 'understand'
    | 'plan'
    | 'execute'
    | 'verify'
    | 'report'
    | 'awaiting_user'
    | 'awaiting_approval'
    | 'completed'
    | 'failed'
    | 'cancelled'
  >(),
  status: text('status').notNull().$type<
    'pending' | 'running' | 'completed' | 'failed' | 'cancelled'
  >(),
  planMessageId: text('plan_message_id'),
  // M8 Cooperation: id of the operator_plans row pinned for this turn (one
  // plan per turn). Set by `set_plan`; checked by `update_plan_step` as the
  // turn-scope guard. NULL until `set_plan` runs.
  planId: text('plan_id'),
  activeGoalId: text('active_goal_id'),
  startedAt: integer('started_at').notNull(),
  endedAt: integer('ended_at'),
  tokensIn: integer('tokens_in'),
  tokensOut: integer('tokens_out'),
  thinkingTokens: integer('thinking_tokens'),
  toolCallCount: integer('tool_call_count').default(0),
  error: text('error'),
  // M8: set when phase = 'awaiting_user' so resume knows which tool_use_id to
  // satisfy with a tool_result. Cleared on resume.
  pendingToolUseId: text('pending_tool_use_id'),
});

// ============================================================================
// Operator M8 — Cooperation Primitives (user questions, plans, summaries)
// ============================================================================

export const operatorUserQuestions = sqliteTable('operator_user_questions', {
  id: text('id').primaryKey(),                                       // qu_<ulid>
  turnId: text('turn_id').notNull().references(() => operatorTurns.id, { onDelete: 'cascade' }),
  channelId: text('channel_id').notNull(),
  question: text('question').notNull(),
  optionsJson: text('options_json'),                                 // nullable JSON string[]
  multiselect: integer('multiselect').notNull().default(0),
  blocking: integer('blocking').notNull().default(1),                // reserved; V1 always blocks
  cardMessageId: text('card_message_id').notNull(),
  status: text('status').notNull().$type<'pending' | 'answered' | 'expired'>(),
  answerJson: text('answer_json'),                                   // string | string[] | null
  createdAt: integer('created_at').notNull(),
  resolvedAt: integer('resolved_at'),
  expiresAt: integer('expires_at').notNull(),
});
export type OperatorUserQuestionRow = typeof operatorUserQuestions.$inferSelect;

export const operatorPlans = sqliteTable('operator_plans', {
  id: text('id').primaryKey(),                                       // pl_<ulid>
  turnId: text('turn_id').notNull().references(() => operatorTurns.id, { onDelete: 'cascade' }),
  channelId: text('channel_id').notNull(),
  goal: text('goal').notNull(),
  stepsJson: text('steps_json').notNull(),                           // PlanStep[]
  messageId: text('message_id').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});
export type OperatorPlanRow = typeof operatorPlans.$inferSelect;

export const operatorSummaries = sqliteTable('operator_summaries', {
  id: text('id').primaryKey(),                                       // sm_<ulid>
  channelId: text('channel_id').notNull(),
  messageId: text('message_id').notNull(),
  coversUntilSeq: integer('covers_until_seq').notNull(),
  summaryText: text('summary_text').notNull(),
  generatedAt: integer('generated_at').notNull(),
  supersededBy: text('superseded_by'),                               // newer summary id
  editedByUser: integer('edited_by_user').notNull().default(0),
});
export type OperatorSummaryRow = typeof operatorSummaries.$inferSelect;

export const activeGoals = sqliteTable('active_goals', {
  id: text('id').primaryKey(),
  channelId: text('channel_id')
    .notNull()
    .unique()
    .references(() => chatChannels.id, { onDelete: 'cascade' }),
  goal: text('goal').notNull(),
  status: text('status').notNull().$type<'in_progress' | 'paused' | 'done'>(),
  setByActorKind: text('set_by_actor_kind').notNull().$type<'user' | 'operator'>(),
  setByActorId: text('set_by_actor_id').notNull(),
  startedAt: integer('started_at').notNull(),
  lastUpdatedAt: integer('last_updated_at').notNull(),
});

export type OperatorAgentRow = typeof operatorAgents.$inferSelect;
export type OperatorTurnRow = typeof operatorTurns.$inferSelect;
export type ActiveGoalRow = typeof activeGoals.$inferSelect;

export const workflowAuditLog = sqliteTable('workflow_audit_log', {
  id: text('id').primaryKey(),
  workflowId: text('workflow_id').notNull(),
  actorKind: text('actor_kind').notNull(),
  actorId: text('actor_id').notNull(),
  action: text('action').notNull(),
  beforeVersion: integer('before_version').notNull(),
  afterVersion: integer('after_version').notNull(),
  patchJson: text('patch_json').notNull(),
  inversePatchJson: text('inverse_patch_json').notNull(),
  approvalId: text('approval_id'),
  occurredAt: integer('occurred_at').notNull(),
});
export type WorkflowAuditLogRow = typeof workflowAuditLog.$inferSelect;

export const operatorApprovals = sqliteTable('operator_approvals', {
  id: text('id').primaryKey(),
  turnId: text('turn_id').notNull(),
  channelId: text('channel_id').notNull(),
  workflowId: text('workflow_id').notNull(),
  baseVersion: integer('base_version').notNull(),
  patchJson: text('patch_json').notNull(),
  diffSummary: text('diff_summary').notNull(),
  cardMessageId: text('card_message_id').notNull(),
  status: text('status').notNull(),
  approvedBy: text('approved_by'),
  createdAt: integer('created_at').notNull(),
  resolvedAt: integer('resolved_at'),
  expiresAt: integer('expires_at').notNull(),
});
export type OperatorApprovalRow = typeof operatorApprovals.$inferSelect;

// ============================================================================
// /tests harness durable run history
// ============================================================================

export const harnessRuns = sqliteTable('harness_runs', {
  id: text('id').primaryKey(),
  serverId: text('server_id').notNull(),
  caseId: text('case_id').notNull(),
  verdict: text('verdict').notNull(),
  reasoning: text('reasoning').notNull().default(''),
  structuralOk: integer('structural_ok').notNull().default(0),
  expectedNodeTypes: text('expected_node_types').notNull().default('[]'),
  actualNodeTypes: text('actual_node_types').notNull().default('[]'),
  questionsAsked: text('questions_asked').notNull().default('[]'),
  credentialsFilled: integer('credentials_filled').notNull().default(0),
  jobId: text('job_id').notNull().default(''),
  channelId: text('channel_id').notNull().default(''),
  finalGraph: text('final_graph'),
  transcript: text('transcript'),
  startedAt: integer('started_at').notNull(),
  finishedAt: integer('finished_at').notNull(),
});
export type HarnessRunRow = typeof harnessRuns.$inferSelect;

// ============================================================================
// Per-user, per-project navbar tab layout
// ============================================================================

export const projectTabLayouts = sqliteTable(
  'project_tab_layouts',
  {
    id: text('id').primaryKey(),
    serverId: text('server_id').notNull(),
    projectId: text('project_id').notNull(),
    userId: text('user_id').notNull(),
    // JSON-encoded { openTabs: string[]; activeTab: string }
    layout: text('layout').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    uniqByScope: unique().on(t.serverId, t.projectId, t.userId),
  }),
);
export type ProjectTabLayoutRow = typeof projectTabLayouts.$inferSelect;

// ============================================================================
// Per-user UI preferences (small key/value store)
// ============================================================================

/**
 * A signed-in user's UI preferences, kept per (server, user, key) so a choice
 * follows the person across browsers and devices instead of living in one
 * browser's localStorage.
 *
 * Deliberately a narrow key/value store, not a column per preference: these are
 * opaque UI strings the client owns the vocabulary for (see
 * `UserUiPreferencesService` for the size bounds that keep it honest), and a
 * new one must not need a schema migration.
 */
export const userUiPreferences = sqliteTable(
  'user_ui_preferences',
  {
    id: text('id').primaryKey(),
    serverId: text('server_id').notNull(),
    userId: text('user_id').notNull(),
    key: text('key').notNull(),
    value: text('value').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    uniqByScope: unique().on(t.serverId, t.userId, t.key),
  }),
);
export type UserUiPreferenceRow = typeof userUiPreferences.$inferSelect;

/**
 * A person's unsent New Job / New Task form, one per (server, user, kind).
 * `draft` is the client's opaque JSON, or NULL once the form was sent or
 * discarded (a tombstone that keeps its `updatedAt` so it outranks older
 * drafts). See `FormDraftService`.
 */
export const userFormDrafts = sqliteTable(
  'user_form_drafts',
  {
    serverId: text('server_id').notNull(),
    userId: text('user_id').notNull(),
    kind: text('kind').notNull(),
    draft: text('draft'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.serverId, t.userId, t.kind] }),
  }),
);
export type UserFormDraftRow = typeof userFormDrafts.$inferSelect;

/**
 * Where a person goes in the Files tool — a path typed into its path bar, a
 * file opened — one row per (server, user, path) with a visit count, so the
 * path bar can suggest the locations they use most, on any device. Ranked by
 * frecency; see `FileLocationVisitsService`.
 */
export const userFileLocationVisits = sqliteTable(
  'user_file_location_visits',
  {
    serverId: text('server_id').notNull(),
    userId: text('user_id').notNull(),
    path: text('path').notNull(),
    isDirectory: integer('is_directory', { mode: 'boolean' }).notNull(),
    visits: integer('visits').notNull(),
    lastVisitedAt: integer('last_visited_at').notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.serverId, t.userId, t.path] }),
  }),
);
export type UserFileLocationVisitRow = typeof userFileLocationVisits.$inferSelect;

/**
 * Every change to a project's deploy environments, field by field: who made it
 * (`source` person | assistant | job, the person, the job) and each field before
 * and after (`changes`, JSON DeployEnvironmentFieldChange[]). Written by
 * `DeployEnvironmentChangeLog` from every path that saves environments.
 */
export const deployEnvironmentChanges = sqliteTable('deploy_environment_changes', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull(),
  environmentId: text('environment_id').notNull(),
  environmentName: text('environment_name').notNull(),
  kind: text('kind').notNull(),
  changes: text('changes').notNull(),
  source: text('source').notNull(),
  userId: text('user_id'),
  jobId: text('job_id'),
  createdAt: integer('created_at').notNull(),
});
export type DeployEnvironmentChangeRow = typeof deployEnvironmentChanges.$inferSelect;


/**
 * Pending "notify me when the preview slot frees" watches.
 *
 * Keyed by user alone: the watched resource is the workspace-wide worktree
 * preview capacity (one at a time), so a user has at most one pending watch.
 * `projectId`/`jobId` record where the watch was created — the notification's
 * deep-link target. Rows are deleted the moment they fire.
 */
export const previewSlotWatches = sqliteTable('preview_slot_watches', {
  userId: text('user_id').primaryKey(),
  projectId: text('project_id').notNull(),
  jobId: text('job_id'),
  /** Display name at watch time — lets the occupant see WHO is waiting. */
  userName: text('user_name'),
  createdAt: integer('created_at').notNull(),
});

/**
 * A user's private conversation in the chat dock (its default view). One row per message, scoped to (server, user); `/agent`
 * commands issued IN a chat room are chat_channel_messages, not these.
 */
export const assistantMessages = sqliteTable('assistant_messages', {
  id: text('id').primaryKey(),
  serverId: text('server_id').notNull(),
  userId: text('user_id').notNull(),
  role: text('role', { enum: ['user', 'assistant'] }).notNull(),
  content: text('content').notNull(),
  /** JSON — `{ actions: AssistantAction[] }` on replies that ran tools. */
  metadata: text('metadata'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
});

export type AssistantMessageRow = typeof assistantMessages.$inferSelect;

/**
 * One chat turn that left a trace: which room it ran in and which agent ran
 * it, named once here rather than on every event row. Rows are inserted with
 * the turn's first event and pruned by age with their events.
 */
export const assistantTurns = sqliteTable('assistant_turns', {
  turnId: text('turn_id').primaryKey(),
  channelId: text('channel_id').notNull(),
  agentId: text('agent_id').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
});

export type AssistantTurnRow = typeof assistantTurns.$inferSelect;

/**
 * A turn's trace, one row per stream-json event the engine emitted (an
 * `AssistantTraceEvent`, JSON), in the order the service assigned. `seq`
 * starts at 1 per turn; a reader sorts on it, never on created_at, because a
 * burst of events shares a millisecond.
 */
export const assistantTurnEvents = sqliteTable('assistant_turn_events', {
  turnId: text('turn_id').notNull(),
  channelId: text('channel_id').notNull(),
  seq: integer('seq').notNull(),
  event: text('event').notNull(),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.turnId, t.seq] }),
}));

export type AssistantTurnEventRow = typeof assistantTurnEvents.$inferSelect;

