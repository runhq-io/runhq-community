import { eq, and, desc, sql, gte } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import type { DrizzleDb } from '../../db/index.js';
import { channelMessages, type NewChannelMessage } from '../../db/schema.js';
import type { ChannelMessage, ChannelType } from '@runhq/server-protocol';

/**
 * Service for storing and retrieving channel messages
 */
export class ChannelMessageStore {
  constructor(private db: DrizzleDb) {}

  /**
   * Store an incoming message
   */
  storeIncoming(params: {
    agentId: string;
    conversationId: string;
    channelType: ChannelType | 'vapi';
    senderId?: string;
    senderName?: string;
    content: string;
    contentType?: 'text' | 'voice';
    metadata?: Record<string, unknown>;
    externalMessageId?: string;
  }): ChannelMessage {
    const id = ids.msg();
    const now = new Date();

    this.db.insert(channelMessages).values({
      id,
      agentId: params.agentId,
      conversationId: params.conversationId,
      direction: 'incoming',
      channelType: params.channelType,
      senderId: params.senderId ?? null,
      senderName: params.senderName ?? null,
      content: params.content,
      contentType: params.contentType ?? 'text',
      metadata: params.metadata ? JSON.stringify(params.metadata) : null,
      externalMessageId: params.externalMessageId ?? null,
      createdAt: now,
    }).run();

    return {
      id,
      agentId: params.agentId,
      conversationId: params.conversationId,
      direction: 'incoming',
      channelType: params.channelType,
      senderId: params.senderId,
      senderName: params.senderName,
      content: params.content,
      contentType: params.contentType ?? 'text',
      metadata: params.metadata,
      createdAt: now.toISOString(),
    };
  }

  /**
   * Store an outgoing message
   */
  storeOutgoing(params: {
    agentId: string;
    conversationId: string;
    channelType: ChannelType | 'vapi';
    content: string;
    contentType?: 'text' | 'voice';
    metadata?: Record<string, unknown>;
  }): ChannelMessage {
    const id = ids.msg();
    const now = new Date();

    this.db.insert(channelMessages).values({
      id,
      agentId: params.agentId,
      conversationId: params.conversationId,
      direction: 'outgoing',
      channelType: params.channelType,
      senderId: null,
      senderName: null,
      content: params.content,
      contentType: params.contentType ?? 'text',
      metadata: params.metadata ? JSON.stringify(params.metadata) : null,
      externalMessageId: null,
      createdAt: now,
    }).run();

    return {
      id,
      agentId: params.agentId,
      conversationId: params.conversationId,
      direction: 'outgoing',
      channelType: params.channelType,
      content: params.content,
      contentType: params.contentType ?? 'text',
      metadata: params.metadata,
      createdAt: now.toISOString(),
    };
  }

  /**
   * Get messages for a conversation
   */
  getConversationMessages(
    agentId: string,
    conversationId: string,
    limit: number = 50
  ): ChannelMessage[] {
    const rows = this.db
      .select()
      .from(channelMessages)
      .where(
        and(
          eq(channelMessages.agentId, agentId),
          eq(channelMessages.conversationId, conversationId)
        )
      )
      .orderBy(desc(channelMessages.createdAt))
      .limit(limit)
      .all();

    return rows.reverse().map(this.toChannelMessage);
  }

  /**
   * Get recent messages for an agent
   */
  getAgentMessages(agentId: string, limit: number = 100): ChannelMessage[] {
    const rows = this.db
      .select()
      .from(channelMessages)
      .where(eq(channelMessages.agentId, agentId))
      .orderBy(desc(channelMessages.createdAt))
      .limit(limit)
      .all();

    return rows.reverse().map(this.toChannelMessage);
  }

  /**
   * Get message count for last 24 hours
   */
  getMessageCount24h(agentId?: string): number {
    const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;

    if (agentId) {
      const result = this.db.get<{ count: number }>(sql`
        SELECT COUNT(*) as count FROM channel_messages
        WHERE agent_id = ${agentId}
        AND created_at >= ${new Date(oneDayAgo)}
      `);
      return result?.count ?? 0;
    }

    const result = this.db.get<{ count: number }>(sql`
      SELECT COUNT(*) as count FROM channel_messages
      WHERE created_at >= ${new Date(oneDayAgo)}
    `);
    return result?.count ?? 0;
  }

  /**
   * Get unique conversation count
   */
  getConversationCount(agentId: string): number {
    const result = this.db.get<{ count: number }>(sql`
      SELECT COUNT(DISTINCT conversation_id) as count FROM channel_messages
      WHERE agent_id = ${agentId}
    `);
    return result?.count ?? 0;
  }

  /**
   * Delete messages for an agent
   */
  deleteAgentMessages(agentId: string): number {
    const result = this.db.run(sql`
      DELETE FROM channel_messages WHERE agent_id = ${agentId}
    `);
    return result.changes;
  }

  /**
   * Delete old messages (maintenance)
   */
  deleteOldMessages(maxAgeDays: number = 30): number {
    const cutoff = new Date(Date.now() - maxAgeDays * 24 * 60 * 60 * 1000);
    const result = this.db.run(sql`
      DELETE FROM channel_messages WHERE created_at < ${cutoff}
    `);
    return result.changes;
  }

  private toChannelMessage(row: typeof channelMessages.$inferSelect): ChannelMessage {
    return {
      id: row.id,
      agentId: row.agentId,
      conversationId: row.conversationId,
      direction: row.direction,
      channelType: row.channelType as ChannelType,
      senderId: row.senderId ?? undefined,
      senderName: row.senderName ?? undefined,
      content: row.content,
      contentType: row.contentType as 'text' | 'voice',
      metadata: row.metadata ? JSON.parse(row.metadata) : undefined,
      createdAt: row.createdAt.toISOString(),
    };
  }
}
