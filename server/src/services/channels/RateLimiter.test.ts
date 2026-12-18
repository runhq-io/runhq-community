import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { sql } from 'drizzle-orm';
import { RateLimiter } from './RateLimiter.js';
import type { DrizzleDb } from '../../db/index.js';

describe('RateLimiter', () => {
  let db: DrizzleDb;
  let rateLimiter: RateLimiter;

  beforeEach(() => {
    // Create in-memory SQLite database
    const sqlite = new Database(':memory:');
    db = drizzle(sqlite) as unknown as DrizzleDb;

    // Create rate_limits table
    db.run(sql`
      CREATE TABLE rate_limits (
        id TEXT PRIMARY KEY,
        channel_type TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        request_count INTEGER NOT NULL DEFAULT 0,
        window_start INTEGER NOT NULL
      )
    `);

    rateLimiter = new RateLimiter(db);
  });

  describe('checkLimit', () => {
    it('should allow requests within limit', () => {
      const config = { windowMs: 60000, maxRequests: 10 };

      const result = rateLimiter.checkLimit('webhook', 'user1', config);

      expect(result.allowed).toBe(true);
      expect(result.remaining).toBe(9);
    });

    it('should count requests correctly', () => {
      const config = { windowMs: 60000, maxRequests: 3 };

      // First 3 requests should be allowed
      expect(rateLimiter.checkLimit('webhook', 'user1', config).allowed).toBe(true);
      expect(rateLimiter.checkLimit('webhook', 'user1', config).allowed).toBe(true);
      const third = rateLimiter.checkLimit('webhook', 'user1', config);
      expect(third.allowed).toBe(true);
      expect(third.remaining).toBe(0);

      // 4th request should be denied
      const fourth = rateLimiter.checkLimit('webhook', 'user1', config);
      expect(fourth.allowed).toBe(false);
      expect(fourth.remaining).toBe(0);
      expect(fourth.retryAfterMs).toBeDefined();
    });

    it('should track different users separately', () => {
      const config = { windowMs: 60000, maxRequests: 1 };

      expect(rateLimiter.checkLimit('webhook', 'user1', config).allowed).toBe(true);
      expect(rateLimiter.checkLimit('webhook', 'user1', config).allowed).toBe(false);

      // Different user should have their own quota
      expect(rateLimiter.checkLimit('webhook', 'user2', config).allowed).toBe(true);
    });

    it('should track different channels separately', () => {
      const config = { windowMs: 60000, maxRequests: 1 };

      expect(rateLimiter.checkLimit('webhook', 'user1', config).allowed).toBe(true);
      expect(rateLimiter.checkLimit('webhook', 'user1', config).allowed).toBe(false);

      // Same user, different channel should have their own quota
      expect(rateLimiter.checkLimit('widget', 'user1', config).allowed).toBe(true);
    });
  });

  describe('getStatus', () => {
    it('should return current status without consuming quota', () => {
      const config = { windowMs: 60000, maxRequests: 5 };

      // Consume 3 requests
      rateLimiter.checkLimit('webhook', 'user1', config);
      rateLimiter.checkLimit('webhook', 'user1', config);
      rateLimiter.checkLimit('webhook', 'user1', config);

      // getStatus should not consume quota
      const status1 = rateLimiter.getStatus('webhook', 'user1', config);
      const status2 = rateLimiter.getStatus('webhook', 'user1', config);

      expect(status1.remaining).toBe(2);
      expect(status2.remaining).toBe(2);
    });
  });

  describe('reset', () => {
    it('should reset rate limit for a sender', () => {
      const config = { windowMs: 60000, maxRequests: 1 };

      expect(rateLimiter.checkLimit('webhook', 'user1', config).allowed).toBe(true);
      expect(rateLimiter.checkLimit('webhook', 'user1', config).allowed).toBe(false);

      rateLimiter.reset('webhook', 'user1');

      expect(rateLimiter.checkLimit('webhook', 'user1', config).allowed).toBe(true);
    });
  });
});
