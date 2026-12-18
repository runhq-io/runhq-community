import type { WebhookChannelConfig, ChannelStatus, IncomingChannelMessage } from '@runhq/server-protocol';
import { BaseChannel } from './IChannel.js';
import { RateLimiter } from './RateLimiter.js';
import { IdempotencyService } from './IdempotencyService.js';
import { validateWebhookRequest, sendWebhookResponse } from './validation/webhook.js';
import { getWebhookUrl, generateConversationId } from './utils.js';
import type { DrizzleDb } from '../../db/index.js';

const DEFAULT_RATE_LIMIT = { windowMs: 60000, maxRequests: 100 };

/**
 * Generic webhook channel for custom integrations.
 * Accepts JSON payloads with HMAC-SHA256 signature validation.
 */
export class WebhookChannel extends BaseChannel {
  readonly type = 'webhook' as const;

  private config: WebhookChannelConfig | null = null;
  private rateLimiter: RateLimiter;
  private idempotencyService: IdempotencyService;
  private processingQueue: Map<string, Promise<void>> = new Map();

  constructor(agentId: string, private db: DrizzleDb) {
    super(agentId);
    this.rateLimiter = new RateLimiter(db);
    this.idempotencyService = new IdempotencyService(db);
    this.status = {
      type: 'webhook',
      enabled: false,
      connected: false,
    };
  }

  async initialize(config: WebhookChannelConfig): Promise<void> {
    this.config = config;
    this.status.enabled = config.enabled;

    if (!config.enabled) {
      return;
    }

    if (!config.incomingSecret) {
      this.setError('Incoming secret not configured');
      throw new Error(this.status.error);
    }

    this.clearError();
  }

  async start(): Promise<void> {
    if (!this.config?.enabled) {
      return;
    }

    this.status.connected = true;
    this.status.webhookUrl = this.getWebhookUrl();
    this.clearError();

    console.log(`[WebhookChannel:${this.agentId}] Started. Webhook URL: ${this.status.webhookUrl}`);
  }

  async stop(): Promise<void> {
    // Wait for pending messages
    await Promise.allSettled(this.processingQueue.values());
    this.processingQueue.clear();

    this.status.connected = false;
    console.log(`[WebhookChannel:${this.agentId}] Stopped`);
  }

  getWebhookUrl(): string {
    return getWebhookUrl('webhook', this.agentId);
  }

  /**
   * Handle incoming webhook request.
   * Returns JSON response with the agent's reply.
   */
  async handleWebhook(req: Request): Promise<Response> {
    if (!this.config) {
      return this.jsonError('Not configured', 500);
    }

    // Clone request for validation
    const reqClone = req.clone();

    // 1. Validate request
    const validation = await validateWebhookRequest(reqClone, this.config);
    if (!validation.valid) {
      console.warn(`[WebhookChannel:${this.agentId}] Validation failed: ${validation.error}`);
      return this.jsonError(validation.error || 'Validation failed', 401);
    }

    // 2. Check idempotency
    const messageKey = validation.externalMessageId ||
      this.idempotencyService.generateMessageKey(
        'webhook',
        validation.senderId!,
        validation.content!,
        validation.timestamp || Date.now() / 1000
      );

    if (!this.idempotencyService.tryProcess(messageKey, 'webhook', this.agentId)) {
      console.log(`[WebhookChannel:${this.agentId}] Duplicate message ignored: ${messageKey}`);
      return this.jsonResponse({ duplicate: true, message: 'Message already processed' });
    }

    // 3. Check rate limit
    const rateLimit = this.rateLimiter.checkLimit(
      'webhook',
      validation.senderId!,
      this.config.rateLimits?.perUser || DEFAULT_RATE_LIMIT
    );

    if (!rateLimit.allowed) {
      console.warn(`[WebhookChannel:${this.agentId}] Rate limited: ${validation.senderId}`);
      return this.jsonError('Rate limited', 429, {
        retryAfter: Math.ceil((rateLimit.retryAfterMs || 0) / 1000),
      });
    }

    // 4. Process message
    if (!this.messageHandler) {
      return this.jsonError('No message handler configured', 500);
    }

    try {
      // Use provided conversationId or generate one
      const providedConversationId = validation.metadata?.conversationId as string | undefined;
      const conversationId = providedConversationId ||
        generateConversationId('webhook', validation.senderId!);

      const incoming: IncomingChannelMessage = {
        channelType: 'webhook',
        conversationId,
        senderId: validation.senderId!,
        senderName: validation.senderName,
        content: validation.content!,
        contentType: validation.contentType || 'text',
        metadata: validation.metadata,
        timestamp: new Date().toISOString(),
        externalMessageId: validation.externalMessageId,
      };

      // Call message handler
      const response = await this.messageHandler(incoming);

      this.updateLastActivity();

      // If outgoing URL is configured, also send there asynchronously
      if (this.config.outgoingUrl && this.config.outgoingSecret) {
        this.sendToOutgoingUrl(conversationId, response);
      }

      return this.jsonResponse({
        success: true,
        conversationId,
        response,
      });
    } catch (error) {
      console.error(`[WebhookChannel:${this.agentId}] Error processing message:`, error);
      return this.jsonError(
        error instanceof Error ? error.message : 'Internal error',
        500
      );
    }
  }

  /**
   * Send a message proactively to the outgoing URL
   */
  async sendMessage(conversationId: string, content: string): Promise<void> {
    if (!this.config?.outgoingUrl || !this.config.outgoingSecret) {
      throw new Error('Outgoing webhook not configured');
    }

    const result = await sendWebhookResponse(
      this.config.outgoingUrl,
      this.config.outgoingSecret,
      {
        conversationId,
        message: content,
        agentId: this.agentId,
        timestamp: Date.now() / 1000,
      }
    );

    if (!result.success) {
      throw new Error(`Failed to send webhook: ${result.error}`);
    }

    this.updateLastActivity();
  }

  /**
   * Send response to outgoing URL asynchronously
   */
  private sendToOutgoingUrl(conversationId: string, content: string): void {
    if (!this.config?.outgoingUrl || !this.config.outgoingSecret) {
      return;
    }

    const processingId = `${conversationId}_${Date.now()}`;
    const promise = sendWebhookResponse(
      this.config.outgoingUrl,
      this.config.outgoingSecret,
      {
        conversationId,
        message: content,
        agentId: this.agentId,
        timestamp: Date.now() / 1000,
      }
    ).then((result) => {
      if (!result.success) {
        console.error(`[WebhookChannel:${this.agentId}] Failed to send to outgoing URL: ${result.error}`);
      }
    }).finally(() => {
      this.processingQueue.delete(processingId);
    });

    this.processingQueue.set(processingId, promise);
  }

  /**
   * Create a JSON success response
   */
  private jsonResponse(data: Record<string, unknown>): Response {
    return new Response(JSON.stringify(data), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  /**
   * Create a JSON error response
   */
  private jsonError(message: string, status: number, extra?: Record<string, unknown>): Response {
    return new Response(
      JSON.stringify({ error: message, ...extra }),
      {
        status,
        headers: { 'Content-Type': 'application/json' },
      }
    );
  }
}
