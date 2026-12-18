import type {
  ChannelType,
  ChannelStatus,
  BaseChannelConfig,
  IncomingChannelMessage,
} from '@runhq/server-protocol';

/**
 * Interface for channel implementations.
 * Each channel (Webhook) implements this interface.
 */
export interface IChannel {
  /**
   * The channel type
   */
  readonly type: ChannelType;

  /**
   * The agent ID this channel is configured for
   */
  readonly agentId: string;

  /**
   * Initialize the channel with configuration
   */
  initialize(config: BaseChannelConfig): Promise<void>;

  /**
   * Start the channel (register webhooks, connect, etc.)
   */
  start(): Promise<void>;

  /**
   * Stop the channel gracefully
   */
  stop(): Promise<void>;

  /**
   * Get current channel status
   */
  getStatus(): ChannelStatus;

  /**
   * Get the webhook URL for this channel
   */
  getWebhookUrl(): string;

  /**
   * Register webhook with external service (if supported)
   */
  registerWebhook?(): Promise<void>;

  /**
   * Handle an incoming webhook request
   * Returns a Response to send back to the caller
   */
  handleWebhook(req: Request): Promise<Response>;

  /**
   * Send a message proactively (for async responses)
   */
  sendMessage(conversationId: string, content: string): Promise<void>;

  /**
   * Set the message handler callback
   */
  setMessageHandler(handler: MessageHandler): void;
}

/**
 * Handler for incoming messages
 * Returns the response text to send back
 */
export type MessageHandler = (message: IncomingChannelMessage) => Promise<string>;

/**
 * Result of webhook validation
 */
export interface WebhookValidationResult {
  valid: boolean;
  senderId?: string;
  senderName?: string;
  content?: string;
  contentType?: 'text' | 'voice';
  metadata?: Record<string, unknown>;
  timestamp?: number;
  externalMessageId?: string;
  error?: string;
}

/**
 * Base class for channel implementations
 */
export abstract class BaseChannel implements IChannel {
  abstract readonly type: ChannelType;
  readonly agentId: string;

  protected messageHandler: MessageHandler | null = null;
  protected status: ChannelStatus;

  constructor(agentId: string) {
    this.agentId = agentId;
    this.status = {
      type: 'webhook', // Will be overridden
      enabled: false,
      connected: false,
    };
  }

  setMessageHandler(handler: MessageHandler): void {
    this.messageHandler = handler;
  }

  getStatus(): ChannelStatus {
    return { ...this.status };
  }

  abstract initialize(config: BaseChannelConfig): Promise<void>;
  abstract start(): Promise<void>;
  abstract stop(): Promise<void>;
  abstract getWebhookUrl(): string;
  abstract handleWebhook(req: Request): Promise<Response>;
  abstract sendMessage(conversationId: string, content: string): Promise<void>;

  /**
   * Update last activity timestamp
   */
  protected updateLastActivity(): void {
    this.status.lastActivity = new Date().toISOString();
  }

  /**
   * Set error status
   */
  protected setError(error: string): void {
    this.status.error = error;
    this.status.connected = false;
  }

  /**
   * Clear error status
   */
  protected clearError(): void {
    this.status.error = undefined;
  }
}
