import { createHmac, timingSafeEqual } from 'crypto';
import { getConfig } from '../../config.js';

/**
 * Get the base URL for webhooks: where external services reach this server
 * back. WEBHOOK_BASE_URL (e.g. a dev tunnel) wins, then the server's public
 * URL (PUBLIC_URL), then localhost.
 */
export function getWebhookBaseUrl(): string {
  const config = getConfig();
  return (process.env.WEBHOOK_BASE_URL || config.publicUrl || `http://localhost:${config.port}`).replace(/\/+$/, '');
}

/**
 * Get the full webhook URL for a specific channel and agent
 */
export function getWebhookUrl(channel: string, agentId: string): string {
  const baseUrl = getWebhookBaseUrl();
  const machineId = process.env.FLY_MACHINE_ID;

  // Include machine ID in path for Fly.io routing
  if (machineId) {
    return `${baseUrl}/webhook/${channel}/${agentId}/${machineId}`;
  }

  return `${baseUrl}/webhook/${channel}/${agentId}`;
}

/**
 * Generate HMAC-SHA256 signature for webhook validation
 */
export function generateHmacSignature(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

/**
 * Verify HMAC-SHA256 signature using timing-safe comparison
 */
export function verifyHmacSignature(
  payload: string,
  signature: string,
  secret: string
): boolean {
  const expected = generateHmacSignature(payload, secret);

  // Ensure both are the same length for timing-safe comparison
  if (signature.length !== expected.length) {
    return false;
  }

  try {
    return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  } catch {
    return false;
  }
}

/**
 * Generate a secure random token for webhook secrets
 */
export function generateWebhookSecret(): string {
  const { randomBytes } = require('crypto');
  return randomBytes(32).toString('hex');
}

/**
 * Parse webhook timestamp and check if it's within acceptable range
 */
export function isTimestampValid(
  timestamp: number,
  maxAgeSeconds: number = 300 // 5 minutes default
): boolean {
  const now = Date.now() / 1000;
  const age = Math.abs(now - timestamp);
  return age <= maxAgeSeconds;
}

/**
 * Escape XML/TwiML special characters
 */
export function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Create a TwiML response
 */
export function createTwimlResponse(message: string): string {
  const escaped = escapeXml(message);
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response><Message>${escaped}</Message></Response>`;
}

/**
 * Retry with exponential backoff
 */
export async function retryWithBackoff<T>(
  fn: () => Promise<T>,
  options: {
    maxRetries?: number;
    baseDelayMs?: number;
    maxDelayMs?: number;
    backoffMultiplier?: number;
    shouldRetry?: (error: unknown) => boolean;
  } = {}
): Promise<T> {
  const {
    maxRetries = 3,
    baseDelayMs = 1000,
    maxDelayMs = 10000,
    backoffMultiplier = 2,
    shouldRetry = () => true,
  } = options;

  let lastError: unknown;

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;

      if (!shouldRetry(error) || attempt === maxRetries - 1) {
        throw error;
      }

      // Calculate delay with exponential backoff
      const delay = Math.min(
        baseDelayMs * Math.pow(backoffMultiplier, attempt),
        maxDelayMs
      );

      // Add jitter (±10%)
      const jitter = delay * 0.1 * (Math.random() * 2 - 1);
      const finalDelay = Math.round(delay + jitter);

      await new Promise((resolve) => setTimeout(resolve, finalDelay));
    }
  }

  throw lastError;
}

/**
 * Check if an HTTP error is retryable
 */
export function isRetryableError(error: unknown): boolean {
  if (error instanceof Error) {
    // Network errors
    if (error.message.includes('ECONNREFUSED') ||
        error.message.includes('ECONNRESET') ||
        error.message.includes('ETIMEDOUT') ||
        error.message.includes('fetch failed')) {
      return true;
    }
  }

  // HTTP status codes that are retryable
  if (typeof error === 'object' && error !== null && 'status' in error) {
    const status = (error as { status: number }).status;
    return status >= 500 || status === 429;
  }

  return false;
}

/**
 * Truncate a string to a maximum length with ellipsis
 */
export function truncate(str: string, maxLength: number): string {
  if (str.length <= maxLength) {
    return str;
  }
  return str.slice(0, maxLength - 3) + '...';
}

/**
 * Generate a unique conversation ID for a channel
 */
export function generateConversationId(
  channelType: string,
  senderId: string
): string {
  return `${channelType}_${senderId}`;
}
