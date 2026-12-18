import { sql, eq, and, lt } from 'drizzle-orm';
import type { DrizzleDb } from '../../db/index.js';
import { processedMessages } from '../../db/schema.js';

/**
 * Idempotency service for replay attack protection.
 * Tracks processed message IDs to prevent duplicate processing.
 */
export class IdempotencyService {
  // Default TTL for processed message records (5 minutes)
  private readonly DEFAULT_TTL_MS = 5 * 60 * 1000;

  constructor(private db: DrizzleDb) {}

  /**
   * Check if a message has already been processed.
   * If not, mark it as processed atomically.
   *
   * @returns true if this is a new message (should process), false if duplicate
   */
  tryProcess(
    externalMessageId: string,
    channelType: string,
    agentId: string
  ): boolean {
    const now = Date.now();

    // Use INSERT OR IGNORE for atomic check-and-insert
    // SQLite will ignore the insert if the ID already exists
    const result = this.db.run(sql`
      INSERT OR IGNORE INTO processed_messages (id, channel_type, agent_id, processed_at)
      VALUES (${externalMessageId}, ${channelType}, ${agentId}, ${now})
    `);

    // If changes is 0, the message was already processed (duplicate)
    // If changes is 1, this is a new message
    return result.changes > 0;
  }

  /**
   * Check if a message has been processed (without marking it)
   */
  isProcessed(externalMessageId: string): boolean {
    const record = this.db.get<{ id: string }>(sql`
      SELECT id FROM processed_messages WHERE id = ${externalMessageId}
    `);
    return !!record;
  }

  /**
   * Check if a message is too old (for timestamp-based replay protection)
   */
  isMessageTooOld(messageTimestamp: number, maxAgeSeconds: number): boolean {
    const now = Date.now() / 1000;
    const age = now - messageTimestamp;
    return age > maxAgeSeconds;
  }

  /**
   * Generate a composite key for messages without external IDs
   * Uses channel + sender + content hash + timestamp window
   */
  generateMessageKey(
    channelType: string,
    senderId: string,
    content: string,
    timestamp: number
  ): string {
    // Round timestamp to 60-second windows to catch near-duplicates
    const timeWindow = Math.floor(timestamp / 60000);
    const contentHash = this.simpleHash(content);
    return `${channelType}:${senderId}:${contentHash}:${timeWindow}`;
  }

  /**
   * Simple string hash for content deduplication
   */
  private simpleHash(str: string): string {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash = hash & hash; // Convert to 32bit integer
    }
    return Math.abs(hash).toString(36);
  }

  /**
   * Clean up old processed message records
   */
  cleanup(ttlMs: number = this.DEFAULT_TTL_MS): number {
    const cutoff = Date.now() - ttlMs;
    const result = this.db.run(sql`
      DELETE FROM processed_messages WHERE processed_at < ${cutoff}
    `);
    return result.changes;
  }

  /**
   * Get statistics about processed messages
   */
  getStats(): { total: number; last24h: number } {
    const now = Date.now();
    const oneDayAgo = now - 24 * 60 * 60 * 1000;

    const total = this.db.get<{ count: number }>(sql`
      SELECT COUNT(*) as count FROM processed_messages
    `);

    const last24h = this.db.get<{ count: number }>(sql`
      SELECT COUNT(*) as count FROM processed_messages WHERE processed_at >= ${oneDayAgo}
    `);

    return {
      total: total?.count ?? 0,
      last24h: last24h?.count ?? 0,
    };
  }
}
