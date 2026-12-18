import { createHmac, timingSafeEqual } from 'crypto';
import type { WebhookChannelConfig } from '@runhq/server-protocol';
import type { WebhookValidationResult } from '../IChannel.js';

/**
 * Standard webhook payload structure
 */
interface WebhookPayload {
  // Required fields
  message: string;
  senderId: string;

  // Optional fields
  senderName?: string;
  conversationId?: string;
  messageId?: string;
  timestamp?: number;
  metadata?: Record<string, unknown>;
}

/**
 * Validate a generic webhook request using HMAC-SHA256
 */
export async function validateWebhookRequest(
  req: Request,
  config: WebhookChannelConfig
): Promise<WebhookValidationResult> {
  // 1. Get signature header
  const signature = req.headers.get('X-Webhook-Signature') ||
                    req.headers.get('X-Signature') ||
                    req.headers.get('X-Hub-Signature-256');

  if (!signature) {
    return { valid: false, error: 'Missing signature header' };
  }

  // 2. Get raw body for signature verification
  let rawBody: string;
  let payload: WebhookPayload;
  try {
    rawBody = await req.text();
    payload = JSON.parse(rawBody);
  } catch {
    return { valid: false, error: 'Invalid JSON body' };
  }

  // 3. Validate signature
  const isValid = verifyWebhookSignature(rawBody, signature, config.incomingSecret);
  if (!isValid) {
    return { valid: false, error: 'Invalid signature' };
  }

  // 4. Validate required fields
  if (!payload.message || typeof payload.message !== 'string') {
    return { valid: false, error: 'Missing or invalid message field' };
  }
  if (!payload.senderId || typeof payload.senderId !== 'string') {
    return { valid: false, error: 'Missing or invalid senderId field' };
  }

  // 5. Validate timestamp if present (replay protection)
  if (payload.timestamp) {
    const maxAgeSeconds = 300; // 5 minutes
    const now = Date.now() / 1000;
    const age = Math.abs(now - payload.timestamp);
    if (age > maxAgeSeconds) {
      return { valid: false, error: 'Timestamp too old' };
    }
  }

  return {
    valid: true,
    senderId: payload.senderId,
    senderName: payload.senderName,
    content: payload.message,
    contentType: 'text',
    timestamp: payload.timestamp,
    externalMessageId: payload.messageId,
    metadata: {
      ...payload.metadata,
      conversationId: payload.conversationId,
    },
  };
}

/**
 * Verify HMAC-SHA256 signature
 */
function verifyWebhookSignature(
  body: string,
  signature: string,
  secret: string
): boolean {
  // Handle different signature formats
  let signatureHex = signature;

  // Remove common prefixes
  if (signature.startsWith('sha256=')) {
    signatureHex = signature.slice(7);
  } else if (signature.startsWith('v0=')) {
    signatureHex = signature.slice(3);
  }

  const expectedSignature = createHmac('sha256', secret)
    .update(body)
    .digest('hex');

  try {
    if (signatureHex.length !== expectedSignature.length) {
      return false;
    }
    return timingSafeEqual(
      Buffer.from(signatureHex),
      Buffer.from(expectedSignature)
    );
  } catch {
    return false;
  }
}

/**
 * Generate signature for outgoing webhook
 */
export function generateWebhookSignature(body: string, secret: string): string {
  return 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
}

/**
 * Send a webhook response to an outgoing URL
 */
export async function sendWebhookResponse(
  url: string,
  secret: string,
  payload: {
    conversationId: string;
    message: string;
    agentId: string;
    timestamp: number;
  }
): Promise<{ success: boolean; error?: string }> {
  try {
    const body = JSON.stringify(payload);
    const signature = generateWebhookSignature(body, secret);

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Signature': signature,
      },
      body,
      signal: AbortSignal.timeout(30000),
    });

    if (!response.ok) {
      return {
        success: false,
        error: `HTTP ${response.status}`,
      };
    }

    return { success: true };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}
