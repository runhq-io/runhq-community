/**
 * AssistantStore — a user's private conversation with the assistant.
 *
 * One row per message in `assistant_messages`, scoped to (server, user).
 * This is the transcript behind the chat dock's default view; `/agent`
 * commands issued in a chat room are chat messages and never land here.
 */

import { and, desc, eq, sql } from 'drizzle-orm';
import type { AssistantAction, AssistantMessage } from '@runhq/server-protocol';
import { ids } from '@runhq/server-shared';
import type { DrizzleDb } from '../db/index.js';
import { assistantMessages, type AssistantMessageRow } from '../db/schema.js';

export class AssistantStore {
  constructor(private db: DrizzleDb, private serverId: string) {}

  /** The most recent `limit` messages for a user, oldest first. */
  list(userId: string, limit = 50): AssistantMessage[] {
    const rows = this.db
      .select()
      .from(assistantMessages)
      .where(and(eq(assistantMessages.serverId, this.serverId), eq(assistantMessages.userId, userId)))
      // Two messages of one turn share a millisecond; rowid keeps insertion order.
      .orderBy(desc(assistantMessages.createdAt), desc(sql`rowid`))
      .limit(limit)
      .all();
    return rows.reverse().map(toMessage);
  }

  append(userId: string, role: 'user' | 'assistant', content: string, actions?: AssistantAction[]): AssistantMessage {
    const id = ids.chatMsg();
    const row = {
      id,
      serverId: this.serverId,
      userId,
      role,
      content,
      metadata: actions && actions.length > 0 ? JSON.stringify({ actions }) : null,
      createdAt: new Date(),
    };
    this.db.insert(assistantMessages).values(row).run();
    return toMessage(row);
  }

  /** Forget a user's whole conversation. Returns the number of rows removed. */
  clear(userId: string): number {
    const result = this.db
      .delete(assistantMessages)
      .where(and(eq(assistantMessages.serverId, this.serverId), eq(assistantMessages.userId, userId)))
      .run();
    return result.changes;
  }
}

function toMessage(row: AssistantMessageRow): AssistantMessage {
  let actions: AssistantAction[] | undefined;
  if (row.metadata) {
    try {
      const parsed = JSON.parse(row.metadata) as { actions?: AssistantAction[] };
      if (Array.isArray(parsed.actions)) actions = parsed.actions;
    } catch { /* a corrupt row loses its chips, not the message */ }
  }
  return {
    id: row.id,
    role: row.role,
    content: row.content,
    ...(actions ? { actions } : {}),
    createdAt: row.createdAt.toISOString(),
  };
}
