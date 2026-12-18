import { sql } from 'drizzle-orm';
import type { DrizzleDb } from '../../db/index.js';
import { rateLimits } from '../../db/schema.js';
import type { RateLimitConfig, RateLimitResult } from '@runhq/server-protocol';

/**
 * Rate limiter with atomic operations to prevent race conditions.
 * Uses SQLite's INSERT ... ON CONFLICT for atomic increment.
 */
export class RateLimiter {
  constructor(private db: DrizzleDb) {}

  /**
   * Check and consume a rate limit slot atomically.
   * Returns whether the request is allowed and remaining quota.
   */
  checkLimit(
    channelType: string,
    senderId: string,
    config: RateLimitConfig
  ): RateLimitResult {
    const key = `${channelType}:${senderId}`;
    const now = Date.now();
    const windowStart = now - config.windowMs;

    // Atomic upsert with conditional reset
    // This handles the race condition by doing everything in a single SQL statement
    const result = this.db.run(sql`
      INSERT INTO rate_limits (id, channel_type, sender_id, request_count, window_start)
      VALUES (${key}, ${channelType}, ${senderId}, 1, ${now})
      ON CONFLICT(id) DO UPDATE SET
        request_count = CASE
          WHEN window_start < ${windowStart} THEN 1
          ELSE request_count + 1
        END,
        window_start = CASE
          WHEN window_start < ${windowStart} THEN ${now}
          ELSE window_start
        END
    `);

    // Read the current state after atomic update
    const record = this.db.get<{ request_count: number; window_start: number }>(sql`
      SELECT request_count, window_start FROM rate_limits WHERE id = ${key}
    `);

    if (!record) {
      // Should not happen, but handle gracefully
      return {
        allowed: true,
        remaining: config.maxRequests - 1,
        resetAt: new Date(now + config.windowMs).toISOString(),
      };
    }

    const isAllowed = record.request_count <= config.maxRequests;
    const remaining = Math.max(0, config.maxRequests - record.request_count);
    const resetAt = new Date(record.window_start + config.windowMs);

    if (!isAllowed) {
      // We already incremented, so decrement back since request is denied
      this.db.run(sql`
        UPDATE rate_limits SET request_count = request_count - 1 WHERE id = ${key}
      `);
    }

    return {
      allowed: isAllowed,
      remaining: isAllowed ? remaining : 0,
      resetAt: resetAt.toISOString(),
      retryAfterMs: isAllowed ? undefined : Math.max(0, resetAt.getTime() - now),
    };
  }

  /**
   * Check rate limit without consuming a slot (for status checks)
   */
  getStatus(
    channelType: string,
    senderId: string,
    config: RateLimitConfig
  ): RateLimitResult {
    const key = `${channelType}:${senderId}`;
    const now = Date.now();
    const windowStart = now - config.windowMs;

    const record = this.db.get<{ request_count: number; window_start: number }>(sql`
      SELECT request_count, window_start FROM rate_limits WHERE id = ${key}
    `);

    if (!record || record.window_start < windowStart) {
      // No record or expired window = full quota available
      return {
        allowed: true,
        remaining: config.maxRequests,
        resetAt: new Date(now + config.windowMs).toISOString(),
      };
    }

    const remaining = Math.max(0, config.maxRequests - record.request_count);
    const resetAt = new Date(record.window_start + config.windowMs);

    return {
      allowed: remaining > 0,
      remaining,
      resetAt: resetAt.toISOString(),
      retryAfterMs: remaining > 0 ? undefined : Math.max(0, resetAt.getTime() - now),
    };
  }

  /**
   * Reset rate limit for a specific sender (admin operation)
   */
  reset(channelType: string, senderId: string): void {
    const key = `${channelType}:${senderId}`;
    this.db.run(sql`DELETE FROM rate_limits WHERE id = ${key}`);
  }

  /**
   * Clean up expired rate limit entries (maintenance)
   */
  cleanup(maxAgeMs: number = 24 * 60 * 60 * 1000): number {
    const cutoff = Date.now() - maxAgeMs;
    const result = this.db.run(sql`
      DELETE FROM rate_limits WHERE window_start < ${cutoff}
    `);
    return result.changes;
  }
}
