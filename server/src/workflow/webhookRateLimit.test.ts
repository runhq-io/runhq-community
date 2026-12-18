/**
 * makeWebhookRateLimiter — unit tests
 *
 * Verifies the adapter correctly enforces per-key 60-request-per-minute caps
 * using the existing rate_limits table.
 *
 * The rate_limits table is part of the Drizzle schema but not included in the
 * raw SQL block in db/index.ts (it's created by the Drizzle migration path in
 * production). Tests that need it must create it inline — the same pattern
 * used by channels/RateLimiter.test.ts.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { sql } from 'drizzle-orm';
import type { DrizzleDb } from '../db/index.js';
import { makeWebhookRateLimiter } from './webhookRateLimit.js';
import { CAPS } from './resourceCaps.js';

let db: DrizzleDb;

beforeEach(() => {
  const sqlite = new Database(':memory:');
  db = drizzle(sqlite) as unknown as DrizzleDb;

  // Create rate_limits table — same DDL used by the Drizzle schema.
  db.run(sql`
    CREATE TABLE rate_limits (
      id TEXT PRIMARY KEY,
      channel_type TEXT NOT NULL,
      sender_id TEXT NOT NULL,
      request_count INTEGER NOT NULL DEFAULT 0,
      window_start INTEGER NOT NULL
    )
  `);
});

describe('makeWebhookRateLimiter', () => {
  it('allows exactly WEBHOOK_RATE_LIMIT_PER_MIN hits, then rejects the next', () => {
    const rl = makeWebhookRateLimiter(db);
    const key = 'webhook:agent-abc:trigger-1';

    for (let i = 0; i < CAPS.WEBHOOK_RATE_LIMIT_PER_MIN; i++) {
      expect(rl.hit(key), `hit ${i + 1} should be allowed`).toBe(true);
    }

    // The next hit (count = WEBHOOK_RATE_LIMIT_PER_MIN + 1) must be rejected.
    expect(rl.hit(key)).toBe(false);
  });

  it('different keys have independent counters', () => {
    const rl = makeWebhookRateLimiter(db);

    // Exhaust key A.
    for (let i = 0; i < CAPS.WEBHOOK_RATE_LIMIT_PER_MIN; i++) {
      rl.hit('webhook:a:trigger-1');
    }
    expect(rl.hit('webhook:a:trigger-1')).toBe(false);

    // Key B still has full quota.
    expect(rl.hit('webhook:b:trigger-1')).toBe(true);
  });

  it('same agent but different trigger nodes have independent counters', () => {
    const rl = makeWebhookRateLimiter(db);

    for (let i = 0; i < CAPS.WEBHOOK_RATE_LIMIT_PER_MIN; i++) {
      rl.hit('webhook:agent-x:trigger-1');
    }
    expect(rl.hit('webhook:agent-x:trigger-1')).toBe(false);

    // Different trigger node on same agent is a distinct key.
    expect(rl.hit('webhook:agent-x:trigger-2')).toBe(true);
  });

  it('returns true on first hit for a brand-new key', () => {
    const rl = makeWebhookRateLimiter(db);
    expect(rl.hit('webhook:fresh:trigger-1')).toBe(true);
  });

  // Window expiry is not exercised here because waiting 60s makes the test
  // flaky and slow. The underlying RateLimiter (channels/RateLimiter.ts) has
  // its own tests covering window reset behaviour. The adapter delegates to
  // that implementation without modification.
});
