/**
 * makeWebhookRateLimiter
 *
 * Adapts the shared RateLimiter (channels/RateLimiter.ts) to the webhook
 * route's RateLimiter interface: hit(key) → boolean.
 *
 * The key arriving from the webhook route is already namespaced:
 *   `webhook:<agentId>:<triggerNodeId>`
 *
 * We map this directly to channelType='workflow_webhook' and senderId=key,
 * keeping the rate_limits row id in the canonical `channelType:senderId`
 * format used by the existing table.
 *
 * Cap: CAPS.WEBHOOK_RATE_LIMIT_PER_MIN requests per 60-second sliding window.
 */

import type { DrizzleDb } from '../db/index.js';
import { RateLimiter } from '../services/channels/RateLimiter.js';
import type { RateLimiter as WebhookRateLimiter } from '../http/routes/webhook.js';
import { CAPS } from './resourceCaps.js';

const CHANNEL_TYPE = 'workflow_webhook';
const WINDOW_MS = 60 * 1000;

/**
 * Returns a RateLimiter compatible with the webhook route.
 *
 * Uses the shared rate_limits table with atomic SQLite upserts to avoid
 * race conditions. Each key (webhook:<agentId>:<triggerNodeId>) has an
 * independent 60-request-per-minute window.
 */
export function makeWebhookRateLimiter(db: DrizzleDb): WebhookRateLimiter {
  const limiter = new RateLimiter(db);
  return {
    hit(key: string): boolean {
      const result = limiter.checkLimit(CHANNEL_TYPE, key, {
        maxRequests: CAPS.WEBHOOK_RATE_LIMIT_PER_MIN,
        windowMs: WINDOW_MS,
      });
      return result.allowed;
    },
  };
}
