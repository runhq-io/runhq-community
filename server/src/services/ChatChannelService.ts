import { eq, ne, desc, lt, gte, and, isNull, like, or, count, notInArray, inArray } from 'drizzle-orm';
import * as fs from 'fs';
import * as path from 'path';
import { ids } from '@runhq/server-shared';
import { DEFAULT_CHANNEL_FEATURES } from '@runhq/server-protocol';
import type { ChatChannel, ChatChannelMessage, ChannelFeature } from '@runhq/server-protocol';
import type { DrizzleDb } from '../db/index.js';
import { chatChannels, chatChannelMessages, agentRuntime, agentEntities, type ChatChannelRow, type ChatChannelMessageRow } from '../db/schema.js';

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
 * Collect all chat-upload refs referenced from a message row.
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

export class ChatChannelService {
  constructor(private db: DrizzleDb, private dataDir?: string) {}

  /** Delete chat upload files referenced in a message row's content.
   *  Only unlinks when no message OUTSIDE excludeIds still references the same
   *  ref — prevents users from forging another message's [chat-image:cid/file]
   *  marker into their own message and then deleting their own to destroy the
   *  original upload. */
  private deleteChatUploadFiles(row: ChatChannelMessageRow, excludeIds: ReadonlySet<string> = new Set([row.id])): void {
    if (!this.dataDir) return;
    const uploadDir = path.join(this.dataDir, 'chat', 'uploads');
    const refs = collectChatUploadRefs(row);
    for (const ref of refs) {
      if (this.isChatUploadRefStillUsed(excludeIds, ref)) continue;
      const target = resolveChatUploadPath(uploadDir, ref);
      if (!target) continue;
      try { fs.unlinkSync(target); } catch { /* already gone */ }
    }
  }

  private isChatUploadRefStillUsed(excludeIds: ReadonlySet<string>, ref: string): boolean {
    const marker = `%[chat-image:${ref}]%`;
    const attachmentNeedle = `%"ref":"${ref}"%`;
    // The `deleted` column is nullable: legacy rows are stored as NULL, only
    // soft-deleted rows are explicitly false-or-true. Treat NULL as live so
    // a forged-marker delete cannot unlink an upload that is still referenced
    // from a (NULL-deleted) original message.
    const conditions = [
      or(isNull(chatChannelMessages.deleted), eq(chatChannelMessages.deleted, false)),
      or(
        like(chatChannelMessages.content, marker),
        like(chatChannelMessages.attachments, attachmentNeedle),
      ),
    ];
    if (excludeIds.size > 0) {
      conditions.push(notInArray(chatChannelMessages.id, [...excludeIds]));
    }
    const result = this.db
      .select({ c: count() })
      .from(chatChannelMessages)
      .where(and(...conditions))
      .get();
    return (result?.c ?? 0) > 0;
  }

  // =========================================================================
  // Channel Methods
  // =========================================================================

  private toChannel(row: ChatChannelRow): ChatChannel {
    let enabledFeatures: ChannelFeature[] | null = null;
    if (row.enabledFeatures) {
      try { enabledFeatures = JSON.parse(row.enabledFeatures); } catch { /* null */ }
    }
    // Backwards compat: if no features stored but previewUrl exists, infer both
    if (!enabledFeatures && row.previewUrl) {
      enabledFeatures = ['chat', 'preview'];
    }
    if (!enabledFeatures) {
      enabledFeatures = [...DEFAULT_CHANNEL_FEATURES];
    }
    let agentConfig: ChatChannel['agentConfig'] = null;
    if (row.agentConfig) {
      try { agentConfig = JSON.parse(row.agentConfig); } catch { /* null */ }
    }
    let todoConfig: ChatChannel['todoConfig'] = null;
    if (row.todoConfig) {
      try { todoConfig = JSON.parse(row.todoConfig); } catch { /* null */ }
    }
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
      createdAt: row.createdAt.toISOString(),
      agentConfig,
      todoConfig,
    };
  }

  private toMessage(row: ChatChannelMessageRow): ChatChannelMessage {
    let metadata: Record<string, unknown> | null = null;
    if (row.metadata) {
      try {
        const parsed = JSON.parse(row.metadata) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          metadata = parsed as Record<string, unknown>;
        }
      } catch {
        // Corrupt metadata JSON must never break message rendering — drop it.
        metadata = null;
      }
    }
    return {
      id: row.id,
      channelId: row.channelId,
      userId: row.userId,
      userName: row.userName,
      content: row.content,
      ...(metadata ? { metadata } : {}),
      createdAt: row.createdAt.toISOString(),
    };
  }

  listChannels(serverId: string): ChatChannel[] {
    const rows = this.db
      .select()
      .from(chatChannels)
      .where(eq(chatChannels.serverId, serverId))
      .all();
    return rows.map(row => this.toChannel(row));
  }

  getChannel(channelId: string): ChatChannel | null {
    const row = this.db
      .select()
      .from(chatChannels)
      .where(eq(chatChannels.id, channelId))
      .get();
    return row ? this.toChannel(row) : null;
  }

  createChannel(
    serverId: string,
    name: string,
    description?: string,
    userId?: string,
    userName?: string,
    isPrivate?: boolean,
    categoryId?: string,
    enabledFeatures?: ChannelFeature[],
  ): ChatChannel {
    // Validate name: lowercase, alphanumeric + hyphens, max 32 chars
    const sanitized = name.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 32);
    if (!sanitized) {
      throw new Error('Invalid channel name');
    }

    const id = ids.chatChannel();
    const now = new Date();

    this.db.insert(chatChannels).values({
      id,
      serverId,
      name: sanitized,
      description: description || null,
      isPrivate: isPrivate ?? false,
      categoryId: categoryId || null,
      createdBy: userId || null,
      createdByName: userName || null,
      createdAt: now,
      enabledFeatures: enabledFeatures ? JSON.stringify(enabledFeatures) : null,
    }).run();

    const row = this.db.select().from(chatChannels).where(eq(chatChannels.id, id)).get();
    if (!row) {
      throw new Error(`Failed to create channel: insert succeeded but channel ${id} not found`);
    }
    return this.toChannel(row);
  }

  updateChannel(channelId: string, updates: { categoryId?: string | null; sortOrder?: number; name?: string; description?: string | null; previewUrl?: string | null; enabledFeatures?: ChannelFeature[] | null; agentConfig?: Record<string, unknown> | null; todoConfig?: Record<string, unknown> | null }): ChatChannel | null {
    const existing = this.getChannel(channelId);
    if (!existing) {
      return null;
    }

    const dbUpdates: Partial<ChatChannelRow> = {};
    if (updates.categoryId !== undefined) dbUpdates.categoryId = updates.categoryId;
    if (updates.sortOrder !== undefined) dbUpdates.sortOrder = updates.sortOrder;
    if (updates.name !== undefined) {
      const sanitized = updates.name.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 32);
      if (!sanitized) throw new Error('Invalid channel name');
      dbUpdates.name = sanitized;
    }
    if (updates.description !== undefined) dbUpdates.description = updates.description;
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
      dbUpdates.enabledFeatures = updates.enabledFeatures ? JSON.stringify(updates.enabledFeatures) : null;

      // If agent feature newly enabled, ensure agent_runtime row exists
      if (updates.enabledFeatures?.includes('agent')) {
        const existingRuntime = this.db.select().from(agentRuntime).where(eq(agentRuntime.channelId, channelId)).get();
        if (!existingRuntime) {
          this.db.insert(agentRuntime).values({
            channelId,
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
    if (Object.keys(dbUpdates).length > 0) {
      this.db.update(chatChannels).set(dbUpdates).where(eq(chatChannels.id, channelId)).run();
    }

    return this.getChannel(channelId);
  }

  deleteChannel(channelId: string): boolean {
    const existing = this.getChannel(channelId);
    if (!existing) {
      return false;
    }
    // Messages are cascade-deleted via FK
    this.db.delete(chatChannels).where(eq(chatChannels.id, channelId)).run();
    return true;
  }

  /**
   * Returns the single editor-chat channel for an agent template, creating it
   * lazily on first access. The channel is uniquely indexed on (agent_entity_id)
   * WHERE type='agent-edit', so repeated calls are idempotent and concurrent
   * callers are safe.
   *
   * The channel is named `__editor:<agentEntityId>`, marked private, and is
   * not surfaced through normal channel-list endpoints — only the editor-chat
   * HTTP routes resolve it.
   *
   * Throws if the agent entity does not exist (FK constraint protection).
   */
  /**
   * Returns the raw row iff `channelId` is an `agent-edit` (template editor)
   * channel, else null. Single source of truth for "is this the editor-chat
   * channel" — used by the conversation bridge (live `chat:message` →
   * `agent:message`) and the GET /agents/:id/messages history branch so the
   * reused `ToolAgentChat` surface loads and streams the editor thread.
   */
  getAgentEditChannel(channelId: string): ChatChannelRow | null {
    const row = this.db
      .select()
      .from(chatChannels)
      .where(and(eq(chatChannels.id, channelId), eq(chatChannels.type, 'agent-edit')))
      .get();
    return row ?? null;
  }

  getOrCreateAgentEditChannel(agentEntityId: string): ChatChannelRow {
    const existing = this.db
      .select()
      .from(chatChannels)
      .where(and(eq(chatChannels.agentEntityId, agentEntityId), eq(chatChannels.type, 'agent-edit')))
      .get();
    if (existing) return existing;

    // Look up the serverId from the agent entity — required for the NOT NULL column.
    const agent = this.db
      .select({ serverId: agentEntities.serverId })
      .from(agentEntities)
      .where(eq(agentEntities.id, agentEntityId))
      .get();
    if (!agent) {
      throw new Error(`Agent entity not found: ${agentEntityId}`);
    }

    const id = ids.chatChannel();
    const now = new Date();
    this.db.insert(chatChannels).values({
      id,
      serverId: agent.serverId,
      name: `__editor:${agentEntityId}`,
      description: null,
      previewUrl: null,
      enabledFeatures: JSON.stringify(['chat']),
      isPrivate: true,
      type: 'agent-edit',
      projectId: null,
      categoryId: null,
      sortOrder: 0,
      createdBy: null,
      createdByName: null,
      createdAt: now,
      updatedAt: now,
      agentConfig: null,
      todoConfig: null,
      previewTokenExpiry: null,
      agentEntityId,
    }).run();

    const row = this.db.select().from(chatChannels).where(eq(chatChannels.id, id)).get();
    if (!row) {
      throw new Error(`Failed to create agent-edit channel for agent ${agentEntityId}`);
    }
    return row;
  }

  // =========================================================================
  // Message Methods
  // =========================================================================

  addMessage(
    channelId: string,
    userId: string,
    userName: string,
    content: string,
    /**
     * Optional structured metadata persisted alongside the message and
     * round-tripped on read/broadcast. Used by `modify_workflow`'s
     * destructive-op confirmation on the template-editor surface to carry
     * `choiceRequest` + `workflowApproval.token` (the chat UI renders these
     * as Approve/Reject buttons). Same contract as the conversation-message
     * metadata blob.
     */
    metadata?: Record<string, unknown>,
  ): ChatChannelMessage {
    // Validate content length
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
      ...(metadata !== undefined ? { metadata: JSON.stringify(metadata) } : {}),
      // Explicit false rather than NULL so refcount queries can rely on the
      // invariant that live messages have deleted=false.
      deleted: false,
      createdAt: now,
    }).run();

    const row = this.db.select().from(chatChannelMessages).where(eq(chatChannelMessages.id, id)).get();
    if (!row) {
      throw new Error(`Failed to add message: insert succeeded but message ${id} not found`);
    }
    return this.toMessage(row);
  }

  /**
   * Delete all messages in a channel. Used by AgentEditorChatService to clear
   * the editor-chat thread when the user resets the conversation.
   */
  deleteAllMessages(channelId: string): void {
    if (this.dataDir) {
      const rows = this.db
        .select()
        .from(chatChannelMessages)
        .where(eq(chatChannelMessages.channelId, channelId))
        .all();
      const excludeIds = new Set(rows.map((r) => r.id));
      for (const row of rows) this.deleteChatUploadFiles(row, excludeIds);
    }
    this.db.delete(chatChannelMessages).where(eq(chatChannelMessages.channelId, channelId)).run();
  }

  /**
   * Delete one user's messages, server-wide (a ban's purge). `mayPurge` decides each channel: a channel it refuses
   * (another member's private browser job, whose content is that member's alone) keeps its messages.
   */
  deleteMessagesByUser(userId: string, since?: Date, mayPurge: (channelId: string) => boolean = () => true): number {
    const conditions = [eq(chatChannelMessages.userId, userId)];
    if (since) {
      conditions.push(gte(chatChannelMessages.createdAt, since));
    }
    const rows = this.db.select().from(chatChannelMessages).where(and(...conditions)).all().filter((r) => mayPurge(r.channelId));
    if (rows.length === 0) return 0;
    // Delete uploaded files from disk before removing DB records. Pass the
    // full set of about-to-be-deleted IDs as the exclude set so refs that
    // only appear in messages also being purged are correctly considered
    // unreferenced (and thus unlinked).
    const excludeIds = new Set(rows.map((r) => r.id));
    if (this.dataDir) {
      for (const row of rows) this.deleteChatUploadFiles(row, excludeIds);
    }
    let changes = 0;
    const idList = [...excludeIds];
    // In chunks: SQLite caps the parameters of one statement.
    for (let i = 0; i < idList.length; i += 500) {
      changes += this.db.delete(chatChannelMessages).where(inArray(chatChannelMessages.id, idList.slice(i, i + 500))).run().changes;
    }
    return changes;
  }

  getMessages(
    channelId: string,
    opts?: { before?: Date; limit?: number },
  ): ChatChannelMessage[] {
    const limit = opts?.limit ?? 50;

    const conditions = [eq(chatChannelMessages.channelId, channelId)];
    if (opts?.before) {
      conditions.push(lt(chatChannelMessages.createdAt, opts.before));
    }

    const rows = this.db
      .select()
      .from(chatChannelMessages)
      .where(and(...conditions))
      .orderBy(desc(chatChannelMessages.createdAt))
      .limit(limit)
      .all();

    return rows.map(row => this.toMessage(row));
  }
}
