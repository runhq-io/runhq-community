import { eq, ne, desc, asc, lt, and, inArray, isNull, isNotNull, like, or, sql, count, max } from 'drizzle-orm';
import * as fs from 'fs';
import * as path from 'path';
import { ids, generateVerbAnimalName } from '@runhq/server-shared';
import {
  DEFAULT_CHANNEL_FEATURES,
} from '@runhq/server-protocol';
import type {
  Channel,
  ChatChannel,
  ChatChannelMessage,
  ChannelFeature,
  AppChannelType,
  AgentConfig,
  AgentRuntimeState,
  TodoChannelConfig,
  AgentStatus,
  CreateChannelInput,
  UpdateChannelInput,
  Agent,
  AgentRuntime,
  Modality,
  ExecutionType,
  ChatMessage,
  CreateAgentInput,
  UpdateAgentInput,
  Category,
  CreateCategoryInput,
  UpdateCategoryInput,
} from '@runhq/server-protocol';
import type { DrizzleDb } from '../db/index.js';
import {
  chatChannels,
  chatChannelMessages,
  agentRuntime,
  conversations,
  messages,
  agentCompressionState,
  categories,
  agents,
  channelAgents,
  type ChatChannelRow,
  type ChatChannelMessageRow,
  type AgentRuntimeRow,
  type MessageRow,
  type CategoryRow,
  type AgentCompressionStateRow,
} from '../db/schema.js';

/**
 * Collect all chat-upload refs referenced from a message row — both
 * `[chat-image:<ref>]` markers in the content column and `{ref}` entries in
 * the attachments JSON column.
 */
function collectChatUploadRefs(row: ChatChannelMessageRow): Set<string> {
  const refs = new Set<string>();
  if (row.content) {
    const re = /\[chat-image:([^\]]+)\]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(row.content)) !== null) refs.add(m[1]);
  }
  if (row.attachments) {
    try {
      const atts = JSON.parse(row.attachments) as { ref?: string }[];
      for (const a of atts) if (a.ref) refs.add(a.ref);
    } catch { /* ignore */ }
  }
  return refs;
}

/**
 * Resolve a chat-upload reference (either legacy `<filename>` or per-channel
 * `<channelId>/<filename>`) into an absolute path under uploadDir. Returns
 * null when the ref fails any safety check (path traversal, unknown shape).
 */
function resolveChatUploadPath(uploadDir: string, ref: string): string | null {
  if (!ref || ref.includes('..') || ref.includes('\\')) return null;
  const segments = ref.split('/');
  if (segments.length === 1) {
    const [filename] = segments;
    if (!filename) return null;
    return path.join(uploadDir, filename);
  }
  if (segments.length === 2) {
    const [channelId, filename] = segments;
    if (!/^[a-zA-Z0-9_-]+$/.test(channelId)) return null;
    if (!filename || filename.includes('/') || filename.includes('\\')) return null;
    return path.join(uploadDir, channelId, filename);
  }
  return null;
}

/**
 * Channel `type`s that are internal machinery, never user-facing "places":
 *   - `agent-edit` — the per-agent template-editor chat thread
 *     (`__editor:<agentEntityId>`), created lazily by
 *     {@link ChatChannelService.getOrCreateAgentEditChannel} and resolved only
 *     by the editor-chat HTTP routes.
 *   - `workflow` — the per-job workflow channel (`wf-<jobId>`).
 *
 * These must never be surfaced through the normal channel list the client
 * hydrates from (`GET /init`, `GET /channels`); otherwise they show up as bogus
 * navigable sidebar pills. The client mirrors this set in `isNavigableChannel`
 * (`@runhq/ui`). Keep the two in sync.
 */
export const INTERNAL_CHANNEL_TYPES: ReadonlySet<string> = new Set(['agent-edit', 'workflow']);

export class ChannelService {
  constructor(private db: DrizzleDb, private dataDir?: string) {}

  /** Delete chat upload files referenced in a message row's content and attachments column.
   *  Only unlinks a file when no OTHER non-deleted message still references the
   *  same ref — otherwise a user could forge a [chat-image:cid/file] marker
   *  pointing at someone else's upload, then delete their own message to
   *  destroy the original file. */
  private deleteChatUploadFiles(row: ChatChannelMessageRow): void {
    if (!this.dataDir) return;
    const uploadDir = path.join(this.dataDir, 'chat', 'uploads');
    const refs = collectChatUploadRefs(row);
    for (const ref of refs) {
      if (this.isChatUploadRefStillUsed(row.id, ref)) continue;
      const target = resolveChatUploadPath(uploadDir, ref);
      if (!target) continue;
      try { fs.unlinkSync(target); } catch { /* already gone */ }
    }
  }

  /** Returns true if any message OTHER than `excludeMessageId` still references
   *  this ref via either the [chat-image:ref] content marker or the attachments
   *  JSON column. */
  private isChatUploadRefStillUsed(excludeMessageId: string, ref: string): boolean {
    const marker = `%[chat-image:${ref}]%`;
    const attachmentNeedle = `%"ref":"${ref}"%`;
    // The `deleted` column is nullable: legacy rows are stored as NULL, only
    // soft-deleted rows are explicitly false-or-true. Treat NULL as live so
    // a forged-marker delete cannot unlink an upload that is still referenced
    // from a (NULL-deleted) original message.
    const result = this.db
      .select({ c: count() })
      .from(chatChannelMessages)
      .where(and(
        ne(chatChannelMessages.id, excludeMessageId),
        or(isNull(chatChannelMessages.deleted), eq(chatChannelMessages.deleted, false)),
        or(
          like(chatChannelMessages.content, marker),
          like(chatChannelMessages.attachments, attachmentNeedle),
        ),
      ))
      .get();
    return (result?.c ?? 0) > 0;
  }

  // =========================================================================
  // Row → Protocol Conversions
  // =========================================================================

  private parseAgentConfig(raw: string | null): AgentConfig | null {
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }

  private parseTodoConfig(raw: string | null): TodoChannelConfig | null {
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }

  private parseFeatures(raw: string | null, previewUrl?: string | null): ChannelFeature[] {
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      } catch { /* fall through */ }
    }
    // Backwards compat: if no features stored but previewUrl exists, infer both
    if (previewUrl) return ['chat', 'preview'];
    return [...DEFAULT_CHANNEL_FEATURES];
  }

  /**
   * Reconcile `enabledFeatures` against the channel's preview-capability signals.
   *
   * Invariant: a channel has 'preview' in `enabledFeatures` iff it is
   * preview-capable, defined as (`previewUrl` is set) OR (`type === 'browser'`).
   *
   * Historical drift: pre-March-2026 `create()` accepted only `enabledFeatures`
   * and `previewUrl` independently, and `update()` still allows setting
   * `previewUrl` without touching `enabledFeatures`. That left rows like
   * `{type:'chat', previewUrl:'http://...', enabled_features:'["chat"]'}` —
   * preview-capable in intent but invisible to clients gating on the
   * 'preview' feature. This helper restores the invariant on every write.
   */
  private reconcilePreviewFeature(
    features: ChannelFeature[],
    previewUrl: string | null,
    type: AppChannelType,
  ): ChannelFeature[] {
    const hasPreview = features.includes('preview');
    const shouldHavePreview = !!previewUrl || type === 'browser';
    if (shouldHavePreview === hasPreview) return features;
    return shouldHavePreview
      ? [...features, 'preview']
      : features.filter(f => f !== 'preview');
  }

  private toChannel(row: ChatChannelRow, runtimeRow?: AgentRuntimeRow | null): Channel {
    const enabledFeatures = this.parseFeatures(row.enabledFeatures, row.previewUrl);
    const agentConfig = this.parseAgentConfig(row.agentConfig ?? null);
    const todoConfig = this.parseTodoConfig(row.todoConfig ?? null);

    let runtimeState: AgentRuntimeState | null = null;
    if (runtimeRow) {
      runtimeState = {
        channelId: runtimeRow.channelId,
        status: runtimeRow.status as AgentStatus,
        statusSummary: runtimeRow.statusSummary ?? null,
        objective: runtimeRow.objective,
        result: runtimeRow.result,
        error: runtimeRow.error,
        currentNode: runtimeRow.currentNode,
        currentNodeType: runtimeRow.currentNodeType,
        activeModality: runtimeRow.activeModality as Modality | null,
        executionType: runtimeRow.executionType as ExecutionType | null,
        capabilities: runtimeRow.capabilities ? JSON.parse(runtimeRow.capabilities) : null,
        lastSeen: runtimeRow.lastSeen ? new Date(runtimeRow.lastSeen * 1000).toISOString() : null,
        openclawPort: runtimeRow.openclawPort,
        openclawPid: runtimeRow.openclawPid,
        nextCheckAt: runtimeRow.nextCheckAt,
        summary: runtimeRow.summary ?? null,
      };
    }

    return {
      id: row.id,
      serverId: row.serverId,
      name: row.name,
      description: row.description,
      type: (row.type as AppChannelType) ?? 'chat',
      enabledFeatures,
      previewUrl: row.previewUrl ?? null,
      isPrivate: row.isPrivate ?? false,
      projectId: row.projectId ?? null,
      categoryId: row.categoryId ?? null,
      sortOrder: row.sortOrder ?? 0,
      createdBy: row.createdBy,
      createdByName: row.createdByName,
      createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
      updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : (row.updatedAt ? String(row.updatedAt) : row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt)),
      agentConfig,
      agentRuntime: runtimeState,
      todoConfig,
      assistantAgentId: row.assistantAgentId ?? null,
      assistantSessionId: row.assistantSessionId ?? null,
    };
  }

  /**
   * Convert a unified Channel back to the legacy Agent interface.
   * Used by AgentService wrapper and ToolLoopRunner compatibility.
   */
  channelToAgent(channel: Channel): Agent {
    const cfg = channel.agentConfig || {};
    const rt = channel.agentRuntime;
    return {
      id: channel.id,
      serverId: channel.serverId,
      name: channel.name,
      jobTitle: channel.description,
      systemPrompt: cfg.systemPrompt ?? null,
      model: cfg.model ?? null,
      config: cfg.config ?? null,
      character: cfg.character ?? null,
      status: (rt?.status ?? 'idle') as AgentStatus,
      statusSummary: rt?.statusSummary ?? null,
      objective: rt?.objective ?? null,
      result: rt?.result ?? null,
      error: rt?.error ?? null,
      currentNode: rt?.currentNode ?? null,
      currentNodeType: rt?.currentNodeType ?? null,
      activeModality: (rt?.activeModality ?? null) as Modality | null,
      executionType: (rt?.executionType ?? null) as ExecutionType | null,
      capabilities: rt?.capabilities ?? null,
      lastSeen: rt?.lastSeen ? new Date(rt.lastSeen) : null,
      undeletable: cfg.undeletable ?? false,
      rawSystemPrompt: cfg.rawSystemPrompt ?? false,
      monitoringIntervalMs: cfg.monitoringIntervalMs ?? null,
      nextCheckAt: rt?.nextCheckAt ?? null,
      categoryId: channel.categoryId,
      sortOrder: channel.sortOrder,
      groupId: channel.categoryId,
      runtime: (cfg.runtime ?? 'peonbot') as AgentRuntime,
      openclawPort: rt?.openclawPort ?? null,
      openclawPid: rt?.openclawPid ?? null,
      createdAt: new Date(channel.createdAt),
      updatedAt: new Date(channel.updatedAt),
      createdBy: channel.createdBy,
    };
  }

  private toChatChannel(row: ChatChannelRow): ChatChannel {
    const enabledFeatures = this.parseFeatures(row.enabledFeatures, row.previewUrl);
    const agentConfig = this.parseAgentConfig(row.agentConfig ?? null);
    const todoConfig = this.parseTodoConfig(row.todoConfig ?? null);
    return {
      id: row.id,
      serverId: row.serverId,
      name: row.name,
      description: row.description,
      previewUrl: row.previewUrl ?? null,
      enabledFeatures,
      isPrivate: row.isPrivate ?? false,
      categoryId: row.categoryId ?? null,
      sortOrder: row.sortOrder ?? 0,
      createdBy: row.createdBy,
      createdByName: row.createdByName,
      createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
      updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : undefined,
      agentConfig,
      todoConfig,
      assistantAgentId: row.assistantAgentId ?? null,
    };
  }

  private toMessage(row: ChatChannelMessageRow): ChatChannelMessage {
    let attachments: import('@runhq/server-protocol').ChatMessageAttachment[] | null = null;
    if (row.attachments) {
      try { attachments = JSON.parse(row.attachments); } catch { /* ignore */ }
    }
    let metadata: Record<string, unknown> | null = null;
    if (row.metadata) {
      try { metadata = JSON.parse(row.metadata); } catch { /* ignore */ }
    }
    return {
      id: row.id,
      channelId: row.channelId,
      userId: row.userId,
      userName: row.userName,
      content: row.content,
      metadata,
      agentChannelId: row.agentChannelId ?? null,
      attachments,
      createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
      editedAt: row.editedAt instanceof Date ? row.editedAt.toISOString() : (row.editedAt ? String(row.editedAt) : null),
      deleted: row.deleted ?? false,
    };
  }

  // =========================================================================
  // Channel CRUD
  // =========================================================================

  get(id: string): Channel | null {
    const row = this.db.select().from(chatChannels).where(eq(chatChannels.id, id)).get();
    if (!row) return null;
    const rt = this.db.select().from(agentRuntime).where(eq(agentRuntime.channelId, id)).get();
    return this.toChannel(row, rt);
  }

  list(serverId: string, opts?: { projectId?: string; type?: string }): Channel[] {
    const conditions = [eq(chatChannels.serverId, serverId), isNull(chatChannels.archivedAt)];
    if (opts?.projectId) conditions.push(eq(chatChannels.projectId, opts.projectId));
    if (opts?.type) conditions.push(eq(chatChannels.type, opts.type as AppChannelType));

    let rows = this.db.select().from(chatChannels).where(and(...conditions)).all();
    // Internal machinery channels (agent-edit, workflow) are never part of the
    // user-facing channel list — they leak into the sidebar as bogus pills.
    // Honor an explicit `type` request (the editor-chat routes resolve their
    // channel that way), but exclude them from the unfiltered/project-scoped list.
    if (!opts?.type) {
      rows = rows.filter(r => !INTERNAL_CHANNEL_TYPES.has((r.type as string) ?? 'chat'));
    }
    // Batch-load all runtime states for this server's channels
    const channelIds = new Set(rows.map(r => r.id));
    const runtimes = channelIds.size > 0
      ? this.db.select().from(agentRuntime).all().filter(r => channelIds.has(r.channelId))
      : [];
    const runtimeMap = new Map(runtimes.map(r => [r.channelId, r]));
    return rows.map(row => this.toChannel(row, runtimeMap.get(row.id)));
  }

  /**
   * List todo-type channels across all servers (or scoped to one), with their
   * `todoConfig` parsed. Returns no runtime metadata — todo channels never have
   * agent runtimes.
   */
  listTodoChannels(serverId?: string): Channel[] {
    const rows = serverId
      ? this.db.select().from(chatChannels)
          .where(and(eq(chatChannels.serverId, serverId), eq(chatChannels.type, 'todo')))
          .all()
      : this.db.select().from(chatChannels).where(eq(chatChannels.type, 'todo')).all();
    return rows.map(row => this.toChannel(row, undefined));
  }

  /** List only channels that have the 'agent' feature */
  listAgentChannels(serverId?: string): Channel[] {
    let rows: ChatChannelRow[];
    if (serverId) {
      rows = this.db.select().from(chatChannels).where(eq(chatChannels.serverId, serverId)).all();
    } else {
      rows = this.db.select().from(chatChannels).all();
    }
    // Filter to agent-feature channels
    const agentRows = rows.filter(r => {
      const features = this.parseFeatures(r.enabledFeatures, r.previewUrl);
      return features.includes('agent');
    });
    const channelIds = new Set(agentRows.map(r => r.id));
    const runtimes = channelIds.size > 0
      ? this.db.select().from(agentRuntime).all().filter(r => channelIds.has(r.channelId))
      : [];
    const runtimeMap = new Map(runtimes.map(r => [r.channelId, r]));
    return agentRows.map(row => this.toChannel(row, runtimeMap.get(row.id)));
  }

  create(input: CreateChannelInput, createdBy?: string, createdByName?: string): Channel {
    const sanitized = input.name.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 32);
    if (!sanitized) throw new Error('Invalid channel name');

    const id = ids.chatChannel();
    const now = new Date();
    const previewUrl = input.previewUrl || null;
    const type = input.type ?? 'chat';
    const features = this.reconcilePreviewFeature(
      input.enabledFeatures ?? ['chat'],
      previewUrl,
      type,
    );

    this.db.insert(chatChannels).values({
      id,
      serverId: input.serverId,
      name: sanitized,
      description: input.description || null,
      previewUrl,
      enabledFeatures: JSON.stringify(features),
      isPrivate: input.isPrivate ?? false,
      type,
      projectId: input.projectId || null,
      categoryId: input.categoryId || null,
      createdBy: createdBy || null,
      createdByName: createdByName || null,
      createdAt: now,
      updatedAt: now,
      agentConfig: input.agentConfig ? JSON.stringify(input.agentConfig) : null,
      todoConfig: input.todoConfig ? JSON.stringify(input.todoConfig) : null,
      assistantAgentId: input.assistantAgentId ?? null,
      // Never from the input: a session id names a resumable conversation,
      // and only the engine that started one may point the room at it
      // (rememberAssistantSession).
      assistantSessionId: null,
    }).run();

    // If agent feature enabled, create runtime row
    if (features.includes('agent')) {
      this.db.insert(agentRuntime).values({
        channelId: id,
        status: 'idle',
        objective: input.objective || null,
        updatedAt: Date.now(),
      }).run();
    }

    // Auto-link agents <-> chat channels
    this.autoLinkAgents(id, input.serverId, features);

    const channel = this.get(id)!;

    return channel;
  }

  /** Create a channel from a legacy CreateAgentInput */
  createFromAgentInput(input: CreateAgentInput, createdBy?: string, extraConfig?: {
    startupTools?: string[];
    startingFolder?: string;
    startingCommand?: string;
    jobStartCommand?: string;
    /** Link the agent into every chat room (default). Never for a private browser job's agent (services/privacy/JobPrivacy.ts). */
    autoLink?: boolean;
  }): Channel {
    const id = ids.agent();
    const now = new Date();
    const name = input.name?.trim() || generateVerbAnimalName({ maxLength: 30 });

    const agentConfig: AgentConfig = {
      systemPrompt: input.systemPrompt ?? null,
      model: input.model ?? null,
      character: input.character ?? null,
      runtime: input.runtime ?? 'peonbot',
      config: input.config ?? null,
      ...(input.rawSystemPrompt ? { rawSystemPrompt: true } : {}),
      ...(extraConfig?.startupTools ? { startupTools: extraConfig.startupTools } : {}),
      ...(extraConfig?.startingFolder ? { startingFolder: extraConfig.startingFolder } : {}),
      ...(extraConfig?.startingCommand ? { startingCommand: extraConfig.startingCommand } : {}),
      ...(extraConfig?.jobStartCommand ? { jobStartCommand: extraConfig.jobStartCommand } : {}),
    };

    this.db.insert(chatChannels).values({
      id,
      serverId: input.serverId,
      name,
      description: input.jobTitle ?? null,
      enabledFeatures: JSON.stringify(['agent']),
      isPrivate: false,
      categoryId: input.categoryId ?? input.groupId ?? null,
      createdBy: createdBy || null,
      createdAt: now,
      updatedAt: now,
      agentConfig: JSON.stringify(agentConfig),
    }).run();

    this.db.insert(agentRuntime).values({
      channelId: id,
      status: 'idle',
      objective: input.objective || null,
      executionType: input.executionType || null,
      capabilities: input.capabilities ? JSON.stringify(input.capabilities) : null,
      updatedAt: Date.now(),
    }).run();

    // Auto-link this agent to all existing chat channels
    if (extraConfig?.autoLink !== false) this.autoLinkAgents(id, input.serverId, ['agent']);

    const channel = this.get(id)!;

    return channel;
  }

  update(id: string, updates: UpdateChannelInput): Channel | null {
    const existing = this.db.select().from(chatChannels).where(eq(chatChannels.id, id)).get();
    if (!existing) return null;

    const dbUpdates: Partial<ChatChannelRow> = { updatedAt: new Date() };

    if (updates.name !== undefined) {
      const features = this.parseFeatures(existing.enabledFeatures, existing.previewUrl);
      if (features.includes('agent')) {
        // Agent channels preserve original name (no lowercase/sanitization)
        dbUpdates.name = updates.name.trim().slice(0, 32) || existing.name;
      } else {
        const sanitized = updates.name.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 32);
        if (!sanitized) throw new Error('Invalid channel name');
        dbUpdates.name = sanitized;
      }
    }
    if (updates.description !== undefined) dbUpdates.description = updates.description;
    if (updates.projectId !== undefined) dbUpdates.projectId = updates.projectId;
    if (updates.categoryId !== undefined) dbUpdates.categoryId = updates.categoryId;
    if (updates.sortOrder !== undefined) dbUpdates.sortOrder = updates.sortOrder;
    if (updates.isPrivate !== undefined) dbUpdates.isPrivate = updates.isPrivate;
    if (updates.previewUrl !== undefined) {
      if (updates.previewUrl === null || updates.previewUrl === '') {
        dbUpdates.previewUrl = null;
      } else {
        let urlStr = updates.previewUrl;
        if (!/^https?:\/\//i.test(urlStr)) urlStr = `http://${urlStr}`;
        try {
          new URL(urlStr);
          dbUpdates.previewUrl = urlStr;
        } catch {
          throw new Error('Invalid preview URL');
        }
      }
    }
    if (updates.enabledFeatures !== undefined) {
      dbUpdates.enabledFeatures = JSON.stringify(updates.enabledFeatures);

      // If agent feature newly enabled, ensure runtime row exists
      if (updates.enabledFeatures.includes('agent')) {
        const existingRuntime = this.db.select().from(agentRuntime).where(eq(agentRuntime.channelId, id)).get();
        if (!existingRuntime) {
          this.db.insert(agentRuntime).values({
            channelId: id,
            status: 'idle',
            updatedAt: Date.now(),
          }).run();
        }
      }
    }
    if (updates.agentConfig !== undefined) {
      dbUpdates.agentConfig = updates.agentConfig ? JSON.stringify(updates.agentConfig) : null;
    }
    if (updates.todoConfig !== undefined) {
      dbUpdates.todoConfig = updates.todoConfig ? JSON.stringify(updates.todoConfig) : null;
    }
    if (updates.assistantAgentId !== undefined) dbUpdates.assistantAgentId = updates.assistantAgentId;
    // `assistantSessionId` is deliberately not read from `updates`: every
    // update path takes a request body, and a body that could point a room
    // at another conversation is a hijack path. See rememberAssistantSession.

    // Reconcile the 'preview' feature against effective previewUrl + type.
    // Either side of the invariant may have moved in this update (the caller
    // can change previewUrl, enabledFeatures, or both — or change one in a way
    // that leaves the other stale on the row). Compute the post-update values
    // and rewrite enabled_features whenever the invariant would otherwise break.
    const effectivePreviewUrl: string | null =
      dbUpdates.previewUrl !== undefined ? dbUpdates.previewUrl : existing.previewUrl;
    const effectiveType = (existing.type as AppChannelType) ?? 'chat';
    const effectiveFeatures =
      updates.enabledFeatures !== undefined
        ? updates.enabledFeatures
        : this.parseFeatures(existing.enabledFeatures, existing.previewUrl);
    const reconciled = this.reconcilePreviewFeature(
      effectiveFeatures,
      effectivePreviewUrl,
      effectiveType,
    );
    if (reconciled !== effectiveFeatures || updates.enabledFeatures !== undefined) {
      dbUpdates.enabledFeatures = JSON.stringify(reconciled);
    }

    this.db.update(chatChannels).set(dbUpdates).where(eq(chatChannels.id, id)).run();

    return this.get(id);
  }

  /**
   * Point the room at the engine's resumable conversation (a claude session
   * id / codex thread id), or forget it with null. Internal on purpose —
   * this is the ONLY writer of `assistant_session_id`: `create`/`update`
   * take request bodies, and a body that could name another room's
   * conversation would resume it here. The assistant service calls this
   * when an engine starts or resumes a session for the room.
   */
  rememberAssistantSession(channelId: string, sessionId: string | null): void {
    this.db.update(chatChannels)
      .set({ assistantSessionId: sessionId, updatedAt: new Date() })
      .where(eq(chatChannels.id, channelId))
      .run();
  }

  /**
   * Clone an existing channel by copying every persisted field (type, projectId,
   * previewUrl, isPrivate, enabledFeatures, agentConfig, todoConfig, description).
   *
   * Excluded by design: id, sortOrder, runtime state, conversation history, channel
   * messages, agent runtime row contents (a fresh idle row is created for agent
   * channels via `create()`), and channel-agent links beyond what `autoLinkAgents`
   * re-establishes.
   *
   * The new channel name defaults to `${source.name} (copy)` (sanitized by `create`).
   * Callers may override via `overrides.name`.
   */
  clone(sourceId: string, overrides?: { name?: string }, createdBy?: string, createdByName?: string): Channel | null {
    const source = this.get(sourceId);
    if (!source) return null;

    const input: CreateChannelInput = {
      name: overrides?.name ?? `${source.name} (copy)`,
      serverId: source.serverId,
      description: source.description ?? undefined,
      type: source.type,
      enabledFeatures: source.enabledFeatures,
      previewUrl: source.previewUrl ?? undefined,
      isPrivate: source.isPrivate,
      projectId: source.projectId ?? undefined,
      categoryId: source.categoryId ?? undefined,
      agentConfig: source.agentConfig ?? undefined,
      todoConfig: source.todoConfig ?? undefined,
    };

    return this.create(input, createdBy, createdByName);
  }

  delete(id: string): boolean {
    const existing = this.db.select().from(chatChannels).where(eq(chatChannels.id, id)).get();
    if (!existing) return false;

    // Check undeletable via agent config
    const cfg = this.parseAgentConfig(existing.agentConfig ?? null);
    if (cfg?.undeletable) return false;

    // Clean up channel_agents (both as chat channel and as agent channel)
    this.db.delete(channelAgents).where(eq(channelAgents.channelId, id)).run();
    this.db.delete(channelAgents).where(eq(channelAgents.agentChannelId, id)).run();
    // Delete runtime, messages, conversations
    this.db.delete(agentRuntime).where(eq(agentRuntime.channelId, id)).run();
    const convRows = this.db.select().from(conversations).where(eq(conversations.agentId, id)).all();
    for (const conv of convRows) {
      this.db.delete(messages).where(eq(messages.conversationId, conv.id)).run();
    }
    this.db.delete(conversations).where(eq(conversations.agentId, id)).run();
    this.db.delete(agentCompressionState).where(eq(agentCompressionState.agentId, id)).run();
    this.db.delete(chatChannels).where(eq(chatChannels.id, id)).run();
    return true;
  }

  // =========================================================================
  // Agent Runtime State (for channels with 'agent' feature)
  // =========================================================================

  getRuntime(channelId: string): AgentRuntimeState | null {
    const row = this.db.select().from(agentRuntime).where(eq(agentRuntime.channelId, channelId)).get();
    if (!row) return null;
    return {
      channelId: row.channelId,
      status: row.status as AgentStatus,
      objective: row.objective,
      result: row.result,
      error: row.error,
      currentNode: row.currentNode,
      currentNodeType: row.currentNodeType,
      activeModality: row.activeModality as Modality | null,
      executionType: row.executionType as ExecutionType | null,
      capabilities: row.capabilities ? JSON.parse(row.capabilities) : null,
      lastSeen: row.lastSeen ? new Date(row.lastSeen * 1000).toISOString() : null,
      openclawPort: row.openclawPort,
      openclawPid: row.openclawPid,
      nextCheckAt: row.nextCheckAt,
      summary: row.summary ?? null,
    };
  }

  updateRuntime(channelId: string, updates: Partial<{
    status: AgentStatus;
    statusSummary: string | null;
    objective: string | null;
    result: string | null;
    error: string | null;
    currentNode: string | null;
    currentNodeType: string | null;
    activeModality: Modality | null;
    executionType: ExecutionType | null;
    capabilities: string[] | null;
    lastSeen: Date | null;
    openclawPort: number | null;
    openclawPid: number | null;
    nextCheckAt: number | null;
  }>): void {
    const existing = this.db.select().from(agentRuntime).where(eq(agentRuntime.channelId, channelId)).get();

    const dbUpdates: Partial<AgentRuntimeRow> = { updatedAt: Date.now() };
    if (updates.status !== undefined) dbUpdates.status = updates.status;
    if (updates.statusSummary !== undefined) dbUpdates.statusSummary = updates.statusSummary;
    if (updates.objective !== undefined) dbUpdates.objective = updates.objective;
    if (updates.result !== undefined) dbUpdates.result = updates.result;
    if (updates.error !== undefined) dbUpdates.error = updates.error;
    if (updates.currentNode !== undefined) dbUpdates.currentNode = updates.currentNode;
    if (updates.currentNodeType !== undefined) dbUpdates.currentNodeType = updates.currentNodeType;
    if (updates.activeModality !== undefined) dbUpdates.activeModality = updates.activeModality;
    if (updates.executionType !== undefined) dbUpdates.executionType = updates.executionType;
    if (updates.capabilities !== undefined) dbUpdates.capabilities = updates.capabilities ? JSON.stringify(updates.capabilities) : null;
    if (updates.lastSeen !== undefined) dbUpdates.lastSeen = updates.lastSeen ? Math.floor(updates.lastSeen.getTime() / 1000) : null;
    if (updates.openclawPort !== undefined) dbUpdates.openclawPort = updates.openclawPort;
    if (updates.openclawPid !== undefined) dbUpdates.openclawPid = updates.openclawPid;
    if (updates.nextCheckAt !== undefined) dbUpdates.nextCheckAt = updates.nextCheckAt;

    if (existing) {
      this.db.update(agentRuntime).set(dbUpdates).where(eq(agentRuntime.channelId, channelId)).run();
    } else {
      this.db.insert(agentRuntime).values({
        channelId,
        status: updates.status ?? 'idle',
        updatedAt: Date.now(),
        ...dbUpdates,
      } as typeof agentRuntime.$inferInsert).run();
    }
  }

  /** Reset all non-idle agents to idle on startup (clears stale working/completed/needs_help/legacy statuses).
   *  Also clears stale activeModality on ALL agents (no tool is running after restart). */
  resetWorkingAgents(): number {
    const nonIdle = this.db.select().from(agentRuntime)
      .where(inArray(agentRuntime.status, ['working', 'needs_help', 'completed']))
      .all();
    for (const row of nonIdle) {
      this.db.update(agentRuntime).set({
        status: 'idle',
        statusSummary: null,
        currentNode: null,
        currentNodeType: null,
        activeModality: null,
        updatedAt: Date.now(),
      }).where(eq(agentRuntime.channelId, row.channelId)).run();
    }
    // Also clear stale activeModality on idle agents (they may have had a modality set
    // when the server stopped, but no tool is running after restart)
    this.db.update(agentRuntime).set({
      activeModality: null,
      updatedAt: Date.now(),
    }).where(isNotNull(agentRuntime.activeModality)).run();
    return nonIdle.length;
  }

  /** Get channels due for monitoring */
  getChannelsDueForMonitoring(): Channel[] {
    const now = Date.now();
    const runtimeRows = this.db.select().from(agentRuntime)
      .where(eq(agentRuntime.status, 'idle'))
      .all()
      .filter(r => r.nextCheckAt !== null && r.nextCheckAt <= now);

    return runtimeRows.map(rt => this.get(rt.channelId)).filter((c): c is Channel => c !== null)
      .filter(c => c.agentConfig?.monitoringIntervalMs != null);
  }

  // =========================================================================
  // Conversations & Messages (agent 1:1 chat)
  // =========================================================================

  getOrCreateConversation(channelId: string): string {
    const existing = this.db.select().from(conversations).where(eq(conversations.agentId, channelId)).get();
    if (existing) return existing.id;

    const id = ids.conv();
    this.db.insert(conversations).values({
      id,
      agentId: channelId,
      title: null,
      createdAt: new Date(),
    }).run();
    return id;
  }

  getConversationMessages(channelId: string): ChatMessage[] {
    const conv = this.db.select().from(conversations).where(eq(conversations.agentId, channelId)).get();
    if (!conv) return [];
    // Order: legacy rows (seq IS NULL) first by createdAt, then sequenced
    // rows ascending by seq. Drizzle doesn't expose `IS NULL` as a typed
    // orderBy primitive, so we use a raw SQL fragment for the first key.
    // SQLite evaluates `(seq IS NULL) DESC` so NULL-seq rows sort first.
    const rows = this.db
      .select()
      .from(messages)
      .where(eq(messages.conversationId, conv.id))
      .orderBy(sql`(${messages.seq} IS NULL) DESC`, asc(messages.seq), asc(messages.createdAt))
      .all();
    return rows.map(row => this.toConversationMessage(row));
  }

  /**
   * Return conversation messages whose `seq` is strictly greater than
   * `fromSeq`, plus any legacy rows that predate the monotonic-seq
   * introduction (M3) — those rows have `seq IS NULL` and cannot
   * participate in seq-based filtering. We surface them first so the model
   * still sees the channel's earliest context, then the sequenced rows
   * ordered ascending by seq.
   *
   * Used by {@link OperatorContextBuilder} (M8 D14) to start chat history
   * from the high-water mark of the latest pinned summary
   * (`coversUntilSeq`) — anything older is already encoded in the summary
   * and doesn't need to be re-sent to the model. Callers should pass
   * `0` (or omit) when no summary exists to receive the full history.
   */
  getConversationMessagesSinceSeq(channelId: string, fromSeq: number): ChatMessage[] {
    const conv = this.db.select().from(conversations).where(eq(conversations.agentId, channelId)).get();
    if (!conv) return [];
    const rows = this.db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conv.id),
          // Null-seq rows are pre-M3 legacy and never participate in the
          // watermark; include them unconditionally. Sequenced rows must
          // satisfy `seq > fromSeq` to land in the slice.
          or(isNull(messages.seq), sql`${messages.seq} > ${fromSeq}`),
        ),
      )
      .orderBy(sql`(${messages.seq} IS NULL) DESC`, asc(messages.seq), asc(messages.createdAt))
      .all();
    return rows.map(row => this.toConversationMessage(row));
  }

  /**
   * Return the subset of `channelIds` whose agent conversation contains a
   * message matching `query` (case-insensitive substring). Backs job search:
   * lets the client find jobs whose chat content matches without loading
   * every message. Returns [] for an empty channel set or a query shorter
   * than 2 characters. LIKE wildcards (% and _) in the query are escaped so
   * they match literally.
   */
  searchConversationContent(channelIds: string[], query: string): string[] {
    const q = query.trim();
    if (channelIds.length === 0 || q.length < 2) return [];
    const escaped = q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
    const pattern = `%${escaped}%`;
    // SQLite caps bound parameters per statement (SQLITE_LIMIT_VARIABLE_NUMBER,
    // 999 by default), and `inArray` binds one per channel id. Chunk the set so
    // a project with very many jobs can't overflow that limit and throw.
    const CHUNK = 500;
    const matched = new Set<string>();
    for (let i = 0; i < channelIds.length; i += CHUNK) {
      const slice = channelIds.slice(i, i + CHUNK);
      const rows = this.db
        .selectDistinct({ channelId: conversations.agentId })
        .from(messages)
        .innerJoin(conversations, eq(messages.conversationId, conversations.id))
        .where(
          and(
            inArray(conversations.agentId, slice),
            sql`${messages.content} LIKE ${pattern} ESCAPE '\\'`,
          ),
        )
        .all();
      for (const r of rows) {
        if (r.channelId != null) matched.add(r.channelId);
      }
    }
    return [...matched];
  }

  addConversationMessage(channelId: string, role: 'user' | 'assistant' | 'system', content: string, metadata?: Record<string, unknown>): ChatMessage {
    const conversationId = this.getOrCreateConversation(channelId);
    const id = ids.msg();
    const now = new Date();

    // Atomic seq assignment per conversation — wrap the read+insert in a
    // single transaction so concurrent posters don't observe the same
    // `last`. better-sqlite3 transactions are synchronous; drizzle's
    // `db.transaction` invokes the callback immediately and returns its
    // result (matches the pattern in WorkflowRunEventsStore.append).
    this.db.transaction((tx) => {
      const last = tx
        .select({ seq: messages.seq })
        .from(messages)
        .where(eq(messages.conversationId, conversationId))
        .orderBy(desc(messages.seq))
        .limit(1)
        .get();
      const nextSeq = (last?.seq ?? 0) + 1;
      tx.insert(messages).values({
        id,
        conversationId,
        role,
        content,
        metadata: metadata ? JSON.stringify(metadata) : null,
        seq: nextSeq,
        createdAt: now,
      }).run();
    });

    const row = this.db.select().from(messages).where(eq(messages.id, id)).get();
    return this.toConversationMessage(row!);
  }

  clearConversation(channelId: string): boolean {
    const conv = this.db.select().from(conversations).where(eq(conversations.agentId, channelId)).get();
    if (!conv) return false;
    this.db.delete(messages).where(eq(messages.conversationId, conv.id)).run();
    return true;
  }

  updateMessageMetadata(messageId: string, metadataUpdate: Record<string, unknown>): boolean {
    const existing = this.db.select().from(messages).where(eq(messages.id, messageId)).get();
    if (!existing) return false;
    const existingMetadata = existing.metadata ? JSON.parse(existing.metadata) : {};
    const merged = { ...existingMetadata, ...metadataUpdate };
    this.db.update(messages).set({ metadata: JSON.stringify(merged) }).where(eq(messages.id, messageId)).run();
    return true;
  }

  /**
   * Resolve a conversation message by id together with the channel (agentId)
   * its conversation belongs to. Used by the broadcasting layer to push an
   * in-place update frame to the right channel's subscribers after a
   * metadata patch, since {@link updateMessageMetadata} only takes a message
   * id. Returns null when the message no longer exists.
   */
  getConversationMessageWithChannel(
    messageId: string,
  ): { channelId: string; message: ChatMessage } | null {
    const row = this.db.select().from(messages).where(eq(messages.id, messageId)).get();
    if (!row) return null;
    const conv = this.db
      .select({ agentId: conversations.agentId })
      .from(conversations)
      .where(eq(conversations.id, row.conversationId))
      .get();
    if (!conv?.agentId) return null;
    return { channelId: conv.agentId, message: this.toConversationMessage(row) };
  }

  deleteMessage(messageId: string): boolean {
    const existing = this.db.select().from(messages).where(eq(messages.id, messageId)).get();
    if (!existing) return false;
    this.db.delete(messages).where(eq(messages.id, messageId)).run();
    return true;
  }

  private toConversationMessage(row: MessageRow): ChatMessage {
    const metadata = row.metadata ? JSON.parse(row.metadata) : {};
    const senderId = this.readSenderString(metadata?.senderId, metadata?.userId, metadata?.authorId, metadata?.sender_id, metadata?.user_id);
    const senderName = this.readSenderString(metadata?.senderName, metadata?.userName, metadata?.displayName, metadata?.name, metadata?.authorName, metadata?.sender_name, metadata?.user_name, metadata?.userEmail, metadata?.email);
    return {
      id: row.id,
      role: row.role,
      content: row.content,
      metadata,
      seq: row.seq ?? undefined,
      createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
      senderId,
      senderName,
    };
  }

  private readSenderString(...values: unknown[]): string | undefined {
    for (const value of values) {
      if (typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed.length > 0) return trimmed;
      }
    }
    return undefined;
  }

  // =========================================================================
  // Compression State
  // =========================================================================

  getCompressionState(channelId: string): AgentCompressionStateRow | null {
    return this.db.select().from(agentCompressionState).where(eq(agentCompressionState.agentId, channelId)).get() ?? null;
  }

  upsertCompressionState(channelId: string, updates: {
    lastSummarizedIndex?: number;
    lastMaskingMessageCount?: number;
    totalCompressions?: number;
    lastCompressionAt?: number | null;
  }): void {
    const existing = this.getCompressionState(channelId);
    const now = Date.now();

    if (existing) {
      const setFields: Partial<AgentCompressionStateRow> = { updatedAt: now };
      if (updates.lastSummarizedIndex !== undefined) setFields.lastSummarizedIndex = updates.lastSummarizedIndex;
      if (updates.lastMaskingMessageCount !== undefined) setFields.lastMaskingMessageCount = updates.lastMaskingMessageCount;
      if (updates.totalCompressions !== undefined) setFields.totalCompressions = updates.totalCompressions;
      if (updates.lastCompressionAt !== undefined) setFields.lastCompressionAt = updates.lastCompressionAt;
      this.db.update(agentCompressionState).set(setFields).where(eq(agentCompressionState.agentId, channelId)).run();
    } else {
      this.db.insert(agentCompressionState).values({
        agentId: channelId,
        lastSummarizedIndex: updates.lastSummarizedIndex ?? 0,
        lastMaskingMessageCount: updates.lastMaskingMessageCount ?? 0,
        totalCompressions: updates.totalCompressions ?? 0,
        lastCompressionAt: updates.lastCompressionAt ?? null,
        updatedAt: now,
      }).run();
    }
  }

  // =========================================================================
  // Chat messages (multi-user)
  // =========================================================================

  addChatMessage(
    channelId: string,
    userId: string,
    userName: string,
    content: string,
    opts?: {
      agentChannelId?: string;
      attachments?: import('@runhq/server-protocol').ChatMessageAttachment[];
      /** Structured extras round-tripped to clients (assistant action logs, card snapshots). */
      metadata?: Record<string, unknown>;
    }
  ): ChatChannelMessage {
    const trimmed = content.trim();
    if (trimmed.length === 0 || trimmed.length > 4000) {
      throw new Error('Message content must be between 1 and 4000 characters');
    }
    const id = ids.chatMsg();
    const now = new Date();
    this.db.insert(chatChannelMessages).values({
      id,
      channelId,
      userId,
      userName,
      content: trimmed,
      // Explicit false rather than NULL so refcount queries can rely on the
      // invariant that live messages have deleted=false.
      deleted: false,
      agentChannelId: opts?.agentChannelId ?? null,
      attachments: opts?.attachments ? JSON.stringify(opts.attachments) : null,
      metadata: opts?.metadata ? JSON.stringify(opts.metadata) : null,
      createdAt: now,
    }).run();
    const row = this.db.select().from(chatChannelMessages).where(eq(chatChannelMessages.id, id)).get();
    return this.toMessage(row!);
  }

  getChatMessages(channelId: string, opts?: { before?: Date; limit?: number }): ChatChannelMessage[] {
    const limit = opts?.limit ?? 50;
    const conditions = [eq(chatChannelMessages.channelId, channelId)];
    if (opts?.before) {
      conditions.push(lt(chatChannelMessages.createdAt, opts.before));
    }
    const rows = this.db.select().from(chatChannelMessages)
      .where(and(...conditions))
      .orderBy(desc(chatChannelMessages.createdAt))
      .limit(limit)
      .all();
    return rows.map(row => this.toMessage(row));
  }

  getChatMessageCounts(channelIds: string[]): Record<string, number> {
    if (channelIds.length === 0) return {};
    const rows = this.db.select({
      channelId: chatChannelMessages.channelId,
      count: count(),
    }).from(chatChannelMessages)
      .where(inArray(chatChannelMessages.channelId, channelIds))
      .groupBy(chatChannelMessages.channelId)
      .all();
    const result: Record<string, number> = {};
    for (const row of rows) {
      result[row.channelId] = row.count;
    }
    return result;
  }

  /**
   * The last message time per channel — every row counts (deleted messages
   * are activity too), keyed only for channels that have at least one
   * message. ISO string, the same conversion `toMessage`/`toChatChannel` use.
   */
  getLastChatMessageTimes(channelIds: string[]): Record<string, string> {
    if (channelIds.length === 0) return {};
    const rows = this.db.select({
      channelId: chatChannelMessages.channelId,
      lastCreatedAt: max(chatChannelMessages.createdAt),
    }).from(chatChannelMessages)
      .where(inArray(chatChannelMessages.channelId, channelIds))
      .groupBy(chatChannelMessages.channelId)
      .all();
    const result: Record<string, string> = {};
    for (const row of rows) {
      if (row.lastCreatedAt == null) continue;
      result[row.channelId] = row.lastCreatedAt instanceof Date ? row.lastCreatedAt.toISOString() : String(row.lastCreatedAt);
    }
    return result;
  }

  /** Look up the channelId and authoring userId for a chat message. */
  getChatMessageMeta(messageId: string): { channelId: string; userId: string; deleted: boolean } | null {
    const row = this.db
      .select({ channelId: chatChannelMessages.channelId, userId: chatChannelMessages.userId, deleted: chatChannelMessages.deleted })
      .from(chatChannelMessages)
      .where(eq(chatChannelMessages.id, messageId))
      .get();
    return row ? { channelId: row.channelId, userId: row.userId, deleted: row.deleted ?? false } : null;
  }

  editChatMessage(messageId: string, newContent: string, userId: string): ChatChannelMessage {
    const trimmed = newContent.trim();
    if (trimmed.length === 0 || trimmed.length > 4000) {
      throw new Error('Message content must be between 1 and 4000 characters');
    }
    const row = this.db.select().from(chatChannelMessages).where(eq(chatChannelMessages.id, messageId)).get();
    if (!row) throw new Error('Message not found');
    if (row.deleted) throw new Error('Cannot edit a deleted message');
    if (row.userId !== userId) throw new Error('Permission denied');

    const now = new Date();
    this.db.update(chatChannelMessages)
      .set({ content: trimmed, editedAt: now })
      .where(eq(chatChannelMessages.id, messageId))
      .run();
    const updated = this.db.select().from(chatChannelMessages).where(eq(chatChannelMessages.id, messageId)).get();
    return this.toMessage(updated!);
  }

  deleteChatMessage(messageId: string, userId: string, isAdmin: boolean): ChatChannelMessage {
    const row = this.db.select().from(chatChannelMessages).where(eq(chatChannelMessages.id, messageId)).get();
    if (!row) throw new Error('Message not found');
    if (row.userId !== userId && !isAdmin) throw new Error('Permission denied');

    // Delete uploaded files from disk before clearing the message
    this.deleteChatUploadFiles(row);

    this.db.update(chatChannelMessages)
      .set({ content: '', deleted: true })
      .where(eq(chatChannelMessages.id, messageId))
      .run();
    const updated = this.db.select().from(chatChannelMessages).where(eq(chatChannelMessages.id, messageId)).get();
    return this.toMessage(updated!);
  }

  // =========================================================================
  // Channel Agent Management (which agents are in which chat channels)
  // =========================================================================

  /**
   * Auto-link agents when a channel is created:
   * - New chat channel (has 'agents' feature): link all existing agent channels to it
   * - New agent channel (has 'agent' feature): link it to all existing chat channels
   */
  private autoLinkAgents(channelId: string, serverId: string, features: string[]): void {
    // Internal machinery channels (a job's `wf-<id>`, an agent's template
    // editor thread) are never listed or posted to, so they are never a chat
    // surface an agent can be a member of. They carry NULL enabled_features,
    // which parseFeatures reads as the chat default — filter on the row type.
    const allRows = this.db.select().from(chatChannels)
      .where(eq(chatChannels.serverId, serverId))
      .all()
      .filter((r) => !INTERNAL_CHANNEL_TYPES.has((r.type as string) ?? 'chat'));

    if (features.includes('agents') || (features.includes('chat') && !features.includes('agent'))) {
      // New chat channel — link all existing agents to it
      const agentChs = allRows.filter(r => {
        const f = this.parseFeatures(r.enabledFeatures, r.previewUrl);
        return f.includes('agent');
      });
      this.linkAgents(agentChs.map((agent) => ({ channelId, agentChannelId: agent.id })));
    } else if (features.includes('agent')) {
      // New agent channel — link it to all existing chat channels
      const chatChs = allRows.filter(r => {
        const f = this.parseFeatures(r.enabledFeatures, r.previewUrl);
        return (f.includes('chat') || f.includes('agents')) && !f.includes('agent');
      });
      this.linkAgents(chatChs.map((chat) => ({ channelId: chat.id, agentChannelId: channelId })));
    }
  }

  /**
   * Insert many agent↔channel links at once — one statement per batch, the
   * primary key making it idempotent. `addAgentToChannel` one pair at a time
   * costs three reads and a write per pair, and a new job's agent channel is
   * linked into every chat channel on the server: measured on the dogfood
   * workspace, 4,009 statements and 1.4 s per job creation.
   */
  private linkAgents(pairs: Array<{ channelId: string; agentChannelId: string }>): void {
    pairs = pairs.filter((p) => !this.isPrivateAgent(p.agentChannelId));
    if (pairs.length === 0) return;
    const joinedAt = Date.now();
    // Three bound parameters per row; keep every statement under SQLite's
    // historical 999-variable limit so this holds on any build of the library.
    const ROWS_PER_STATEMENT = 300;
    // One transaction: the whole link set commits (and fsyncs) once, and a
    // reader never sees a half-linked channel.
    this.db.transaction((tx) => {
      for (let i = 0; i < pairs.length; i += ROWS_PER_STATEMENT) {
        tx.insert(channelAgents).values(
          pairs.slice(i, i + ROWS_PER_STATEMENT).map((p) => ({ channelId: p.channelId, agentChannelId: p.agentChannelId, joinedAt })),
        ).onConflictDoNothing().run();
      }
    });
  }

  /**
   * Backfill: ensure every agent is linked to every chat channel.
   * Safe to call repeatedly — addAgentToChannel is idempotent (skips duplicates).
   */
  backfillAgentLinks(): number {
    const allRows = this.db.select().from(chatChannels).all()
      .filter((r) => !INTERNAL_CHANNEL_TYPES.has((r.type as string) ?? 'chat'));
    const agentChs = allRows.filter(r => {
      const f = this.parseFeatures(r.enabledFeatures, r.previewUrl);
      return f.includes('agent');
    });
    const chatChs = allRows.filter(r => {
      const f = this.parseFeatures(r.enabledFeatures, r.previewUrl);
      return (f.includes('chat') || f.includes('agents')) && !f.includes('agent');
    });
    let added = 0;
    for (const agent of agentChs) {
      for (const chat of chatChs) {
        if (this.addAgentToChannel(chat.id, agent.id)) added++;
      }
    }
    return added;
  }

  /**
   * Agents never made a member of a room: a private browser job's (services/privacy/JobPrivacy.ts). In a room, group chat
   * would run it on teammates' messages and put its status, task, result and memory in the coordinator's prompt. Set
   * once at boot; every link path (a new room, a new agent, the backfill, `channel:add_agent`) asks it.
   */
  private isPrivateAgent: (agentChannelId: string) => boolean = () => false;

  setPrivateAgents(isPrivate: (agentChannelId: string) => boolean): void {
    this.isPrivateAgent = isPrivate;
  }

  /** Removes a (private) agent from every room it was linked into before that was refused; returns the rooms left. */
  removeAgentFromAllRooms(agentChannelId: string): string[] {
    const rooms = this.db.select().from(channelAgents).where(eq(channelAgents.agentChannelId, agentChannelId)).all().map((r) => r.channelId);
    if (rooms.length > 0) this.db.delete(channelAgents).where(eq(channelAgents.agentChannelId, agentChannelId)).run();
    return rooms;
  }

  addAgentToChannel(channelId: string, agentChannelId: string): boolean {
    if (this.isPrivateAgent(agentChannelId)) return false;
    // Verify both channels exist
    const channel = this.db.select().from(chatChannels).where(eq(chatChannels.id, channelId)).get();
    const agentChannel = this.db.select().from(chatChannels).where(eq(chatChannels.id, agentChannelId)).get();
    if (!channel || !agentChannel) return false;

    // Verify agent channel actually has agent feature
    const features = this.parseFeatures(agentChannel.enabledFeatures, agentChannel.previewUrl);
    if (!features.includes('agent')) return false;

    // Check if already added
    const existing = this.db.select().from(channelAgents)
      .where(and(eq(channelAgents.channelId, channelId), eq(channelAgents.agentChannelId, agentChannelId)))
      .get();
    if (existing) return false;

    this.db.insert(channelAgents).values({
      channelId,
      agentChannelId,
      joinedAt: Date.now(),
    }).run();
    return true;
  }

  removeAgentFromChannel(channelId: string, agentChannelId: string): boolean {
    const existing = this.db.select().from(channelAgents)
      .where(and(eq(channelAgents.channelId, channelId), eq(channelAgents.agentChannelId, agentChannelId)))
      .get();
    if (!existing) return false;

    this.db.delete(channelAgents)
      .where(and(eq(channelAgents.channelId, channelId), eq(channelAgents.agentChannelId, agentChannelId)))
      .run();
    return true;
  }

  getAgentsInChannel(channelId: string): Channel[] {
    const rows = this.db.select().from(channelAgents)
      .where(eq(channelAgents.channelId, channelId))
      .all();
    if (rows.length === 0) return [];

    const agentIds = rows.map(r => r.agentChannelId);
    const channelRows = this.db.select().from(chatChannels).all()
      .filter(r => agentIds.includes(r.id));
    const runtimes = this.db.select().from(agentRuntime).all()
      .filter(r => agentIds.includes(r.channelId));
    const runtimeMap = new Map(runtimes.map(r => [r.channelId, r]));
    return channelRows.map(row => this.toChannel(row, runtimeMap.get(row.id)));
  }

  /** The ids of the agents linked into a channel — no channel/runtime rows loaded. */
  getAgentIdsInChannel(channelId: string): string[] {
    return this.db.select({ agentChannelId: channelAgents.agentChannelId }).from(channelAgents)
      .where(eq(channelAgents.channelId, channelId))
      .all()
      .map((r) => r.agentChannelId);
  }

  getChannelsForAgent(agentChannelId: string): string[] {
    return this.db.select().from(channelAgents)
      .where(eq(channelAgents.agentChannelId, agentChannelId))
      .all()
      .map(r => r.channelId);
  }

  /** Get all channels that have the 'agent' feature enabled */
  getAllAgentChannels(): Channel[] {
    const allRows = this.db.select().from(chatChannels).all();
    const agentRows = allRows.filter(r => {
      const features = this.parseFeatures(r.enabledFeatures, r.previewUrl);
      return features.includes('agent');
    });
    if (agentRows.length === 0) return [];
    const agentIds = agentRows.map(r => r.id);
    const runtimes = this.db.select().from(agentRuntime).all()
      .filter(r => agentIds.includes(r.channelId));
    const runtimeMap = new Map(runtimes.map(r => [r.channelId, r]));
    return agentRows.map(row => this.toChannel(row, runtimeMap.get(row.id)));
  }

  /** Check if a channel has agents feature enabled */
  hasAgentsEnabled(channelId: string): boolean {
    const row = this.db.select().from(chatChannels).where(eq(chatChannels.id, channelId)).get();
    if (!row) return false;
    const features = this.parseFeatures(row.enabledFeatures, row.previewUrl);
    return features.includes('agents') || features.includes('agent');
  }

  /** Update the summary for an agent's runtime */
  updateSummary(channelId: string, summary: string): void {
    const existing = this.db.select().from(agentRuntime).where(eq(agentRuntime.channelId, channelId)).get();
    if (existing) {
      this.db.update(agentRuntime).set({ summary, updatedAt: Date.now() }).where(eq(agentRuntime.channelId, channelId)).run();
    }
  }

  getSummary(channelId: string): string | null {
    const row = this.db.select().from(agentRuntime).where(eq(agentRuntime.channelId, channelId)).get();
    return row?.summary ?? null;
  }

  // =========================================================================
  // Categories (delegated from AgentService)
  // =========================================================================

  createCategory(input: CreateCategoryInput): Category {
    const id = ids.category();
    const now = new Date();
    this.db.insert(categories).values({
      id,
      serverId: input.serverId,
      name: input.name,
      sortOrder: input.sortOrder ?? 0,
      createdAt: now,
    }).run();
    const row = this.db.select().from(categories).where(eq(categories.id, id)).get();
    return this.toCategoryRow(row!);
  }

  getCategory(id: string): Category | null {
    const row = this.db.select().from(categories).where(eq(categories.id, id)).get();
    return row ? this.toCategoryRow(row) : null;
  }

  listCategories(serverId?: string): Category[] {
    let query = this.db.select().from(categories);
    if (serverId) {
      query = query.where(eq(categories.serverId, serverId)) as typeof query;
    }
    return query.all().map(row => this.toCategoryRow(row)).sort((a, b) => a.sortOrder - b.sortOrder);
  }

  updateCategory(id: string, input: UpdateCategoryInput): Category | null {
    const existing = this.getCategory(id);
    if (!existing) return null;
    const updates: Partial<CategoryRow> = {};
    if (input.name !== undefined) updates.name = input.name;
    if (input.sortOrder !== undefined) updates.sortOrder = input.sortOrder;
    if (Object.keys(updates).length > 0) {
      this.db.update(categories).set(updates).where(eq(categories.id, id)).run();
    }
    return this.getCategory(id);
  }

  deleteCategory(id: string): boolean {
    const existing = this.getCategory(id);
    if (!existing) return false;
    const allCategories = this.listCategories(existing.serverId);
    if (allCategories.length <= 1) return false;
    const target = allCategories.find(c => c.id !== id)!;

    // Reassign channels
    this.db.update(chatChannels).set({ categoryId: target.id }).where(eq(chatChannels.categoryId, id)).run();
    // Reassign agents (legacy table)
    try {
      this.db.update(agents).set({ categoryId: target.id, groupId: target.id }).where(eq(agents.categoryId, id)).run();
    } catch { /* agents table may not exist */ }

    this.db.delete(categories).where(eq(categories.id, id)).run();
    return true;
  }

  ensureDefaultCategory(serverId: string): Category {
    const existing = this.listCategories(serverId);
    if (existing.length > 0) return existing[0];
    return this.createCategory({ name: 'Text Channels', serverId, sortOrder: 0 });
  }

  private toCategoryRow(row: CategoryRow): Category {
    return {
      id: row.id,
      serverId: row.serverId,
      name: row.name,
      sortOrder: row.sortOrder,
      createdAt: row.createdAt,
    };
  }

  // =========================================================================
  // Monitoring helpers
  // =========================================================================

  getMonitoringConfig(channelId: string): { intervalMs: number | null; nextCheckAt: number | null } | null {
    const channel = this.get(channelId);
    if (!channel) return null;
    const rt = channel.agentRuntime;
    return {
      intervalMs: channel.agentConfig?.monitoringIntervalMs ?? null,
      nextCheckAt: rt?.nextCheckAt ?? null,
    };
  }

  scheduleNextCheck(channelId: string): number | null {
    const channel = this.get(channelId);
    if (!channel?.agentConfig?.monitoringIntervalMs) return null;
    const nextCheckAt = Date.now() + channel.agentConfig.monitoringIntervalMs;
    this.updateRuntime(channelId, { nextCheckAt });
    return nextCheckAt;
  }

  setMonitoringConfig(channelId: string, intervalMs: number | null): { intervalMs: number | null; nextCheckAt: number | null } | null {
    const channel = this.get(channelId);
    if (!channel) return null;

    // Update agentConfig with monitoring fields
    const existingConfig = channel.agentConfig || {};
    const updatedConfig = { ...existingConfig, monitoringIntervalMs: intervalMs };
    this.update(channelId, { agentConfig: updatedConfig });

    // Update runtime nextCheckAt
    const nextCheckAt = intervalMs ? Date.now() + intervalMs : null;
    this.updateRuntime(channelId, { nextCheckAt });

    return { intervalMs, nextCheckAt };
  }

  clearMonitoringTimer(channelId: string): void {
    this.updateRuntime(channelId, { nextCheckAt: null });
  }

  // =========================================================================
  // OpenClaw helpers
  // =========================================================================

  listOpenClawChannels(serverId?: string): Channel[] {
    const channels = serverId ? this.listAgentChannels(serverId) : this.listAgentChannels();
    return channels.filter(c => c.agentConfig?.runtime === 'openclaw');
  }

  updateOpenClawInfo(channelId: string, port: number | null, pid: number | null): Channel | null {
    this.updateRuntime(channelId, { openclawPort: port, openclawPid: pid });
    return this.get(channelId);
  }

  // =========================================================================
  // Legacy ChatChannel methods (for backward compat with ChatChannelService)
  // =========================================================================

  listChatChannels(serverId: string): ChatChannel[] {
    const rows = this.db
      .select()
      .from(chatChannels)
      .where(and(eq(chatChannels.serverId, serverId), isNull(chatChannels.archivedAt)))
      .all();
    // Exclude internal machinery (agent-edit/workflow). `ChatChannel` carries no
    // `type`, so the client re-synthesizes any of these not already in the
    // unified list as a plain channel — re-leaking them into the sidebar. Filter
    // on the raw row (which has `type`) before that information is dropped.
    return rows
      .filter(row => !INTERNAL_CHANNEL_TYPES.has((row.type as string) ?? 'chat'))
      .map(row => this.toChatChannel(row));
  }

  getChatChannel(channelId: string): ChatChannel | null {
    const row = this.db.select().from(chatChannels).where(eq(chatChannels.id, channelId)).get();
    return row ? this.toChatChannel(row) : null;
  }
}
