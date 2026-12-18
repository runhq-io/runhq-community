import type { DrizzleDb } from '../../db/index.js';
import type {
  AgentChannels,
  ChannelType,
  ChannelStatus,
  IncomingChannelMessage,
  ChannelHealthResponse,
} from '@runhq/server-protocol';
import type { IChannel, MessageHandler } from './IChannel.js';
import { WebhookChannel } from './WebhookChannel.js';
import { ChannelMessageStore } from './ChannelMessageStore.js';
import { CircuitBreaker, CircuitOpenError } from './CircuitBreaker.js';
import { retryWithBackoff, isRetryableError } from './utils.js';

interface ChannelOrchestratorConfig {
  db: DrizzleDb;
}

/**
 * Channel Orchestrator - manages all external messaging channels.
 *
 * Responsibilities:
 * - Initialize and manage channel instances per agent
 * - Route incoming messages to OpenClaw
 * - Store message history
 * - Handle graceful shutdown
 */
export class ChannelOrchestrator {
  private channels = new Map<string, Map<string, IChannel>>();
  private openclawUrls = new Map<string, string>();
  private circuitBreakers = new Map<string, CircuitBreaker>();
  private messageStore: ChannelMessageStore;
  private shuttingDown = false;
  private config: ChannelOrchestratorConfig;

  constructor(config: ChannelOrchestratorConfig) {
    this.config = config;
    this.messageStore = new ChannelMessageStore(config.db);
  }

  /**
   * Start channels for an agent
   */
  async startAgent(
    agentId: string,
    channelConfig: AgentChannels,
    openclawPort: number
  ): Promise<void> {
    if (this.shuttingDown) {
      throw new Error('Orchestrator is shutting down');
    }

    // Check if already running
    if (this.channels.has(agentId)) {
      console.log(`[Orchestrator] Agent ${agentId} already has channels running`);
      return;
    }

    const openclawUrl = `http://localhost:${openclawPort}`;
    this.openclawUrls.set(agentId, openclawUrl);

    // Create circuit breaker for this agent
    this.circuitBreakers.set(agentId, new CircuitBreaker({
      failureThreshold: 5,
      resetTimeout: 30000,
      successThreshold: 2,
      timeout: 30000,
      name: `OpenClaw:${agentId}`,
    }));

    const agentChannels = new Map<string, IChannel>();
    const errors: string[] = [];

    // Create message handler that routes to OpenClaw
    const messageHandler: MessageHandler = (msg) =>
      this.routeMessage(agentId, msg);

    // Initialize Webhook channel
    if (channelConfig.webhook?.enabled) {
      try {
        const channel = new WebhookChannel(agentId, this.config.db);
        await channel.initialize(channelConfig.webhook);
        channel.setMessageHandler(messageHandler);
        await channel.start();
        agentChannels.set('webhook', channel);
        console.log(`[Orchestrator] Started Webhook for ${agentId}`);
      } catch (error) {
        const msg = `Failed to start Webhook: ${error}`;
        console.error(`[Orchestrator] ${msg}`);
        errors.push(msg);
      }
    }

    this.channels.set(agentId, agentChannels);

    if (errors.length > 0 && agentChannels.size === 0) {
      throw new Error(`All channels failed to start: ${errors.join('; ')}`);
    }
  }

  /**
   * Stop all channels for an agent
   */
  async stopAgent(agentId: string): Promise<void> {
    const agentChannels = this.channels.get(agentId);
    if (!agentChannels) {
      return;
    }

    const stopPromises: Promise<void>[] = [];

    for (const [type, channel] of agentChannels) {
      stopPromises.push(
        channel.stop().catch((error) => {
          console.error(`[Orchestrator] Error stopping ${type} for ${agentId}:`, error);
        })
      );
    }

    await Promise.allSettled(stopPromises);

    this.channels.delete(agentId);
    this.openclawUrls.delete(agentId);
    this.circuitBreakers.delete(agentId);

    console.log(`[Orchestrator] Stopped all channels for ${agentId}`);
  }

  /**
   * Route a message to OpenClaw and return the response
   */
  private async routeMessage(
    agentId: string,
    msg: IncomingChannelMessage
  ): Promise<string> {
    const openclawUrl = this.openclawUrls.get(agentId);
    if (!openclawUrl) {
      throw new Error(`No OpenClaw URL for agent ${agentId}`);
    }

    const circuitBreaker = this.circuitBreakers.get(agentId);
    if (!circuitBreaker) {
      throw new Error(`No circuit breaker for agent ${agentId}`);
    }

    // Store incoming message
    this.messageStore.storeIncoming({
      agentId,
      conversationId: msg.conversationId,
      channelType: msg.channelType,
      senderId: msg.senderId,
      senderName: msg.senderName,
      content: msg.content,
      contentType: msg.contentType,
      metadata: msg.metadata,
      externalMessageId: msg.externalMessageId,
    });

    try {
      // Call OpenClaw with circuit breaker and retry
      const response = await circuitBreaker.execute(() =>
        retryWithBackoff(
          async () => {
            const res = await fetch(`${openclawUrl}/api/chat`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                message: msg.content,
                conversationId: msg.conversationId,
              }),
              signal: AbortSignal.timeout(30000),
            });

            if (!res.ok) {
              const text = await res.text().catch(() => '');
              const err = new Error(`OpenClaw error: ${res.status} - ${text}`) as Error & { status: number };
              err.status = res.status;
              throw err;
            }

            const data = await res.json();
            return data.response || data.content || data.text || '';
          },
          {
            maxRetries: 2,
            shouldRetry: isRetryableError,
          }
        )
      );

      // Store outgoing message
      this.messageStore.storeOutgoing({
        agentId,
        conversationId: msg.conversationId,
        channelType: msg.channelType,
        content: response,
        contentType: 'text',
      });

      return response;
    } catch (error) {
      console.error(`[Orchestrator] Error routing message for ${agentId}:`, error);

      if (error instanceof CircuitOpenError) {
        return 'I\'m temporarily unavailable. Please try again in a moment.';
      }

      throw error;
    }
  }

  /**
   * Get a specific channel for an agent
   */
  getChannel(agentId: string, channelType: string): IChannel | undefined {
    return this.channels.get(agentId)?.get(channelType);
  }

  /**
   * Get OpenClaw URL for an agent
   */
  getOpenClawUrl(agentId: string): string | null {
    return this.openclawUrls.get(agentId) || null;
  }

  /**
   * Get status of all channels for an agent
   */
  getAgentChannelStatuses(agentId: string): ChannelStatus[] {
    const agentChannels = this.channels.get(agentId);
    if (!agentChannels) {
      return [];
    }

    const statuses: ChannelStatus[] = [];
    for (const channel of agentChannels.values()) {
      const status = channel.getStatus();
      status.messageCount = this.messageStore.getMessageCount24h(agentId);
      statuses.push(status);
    }

    return statuses;
  }

  /**
   * Get health status for all channels
   */
  getHealthStatus(): ChannelHealthResponse {
    const allStatuses: ChannelStatus[] = [];
    let totalMessages = 0;
    let totalErrors = 0;
    let totalRequests = 0;

    for (const [agentId, agentChannels] of this.channels) {
      for (const channel of agentChannels.values()) {
        const status = channel.getStatus();
        allStatuses.push(status);

        if (status.error) {
          totalErrors++;
        }
        totalRequests++;
      }

      totalMessages += this.messageStore.getMessageCount24h(agentId);
    }

    return {
      channels: allStatuses,
      totalMessages24h: totalMessages,
      errorRate24h: totalRequests > 0 ? totalErrors / totalRequests : 0,
    };
  }

  /**
   * Get message store for direct access
   */
  getMessageStore(): ChannelMessageStore {
    return this.messageStore;
  }

  /**
   * Graceful shutdown
   */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    console.log('[Orchestrator] Graceful shutdown starting...');

    const stopPromises: Promise<void>[] = [];
    for (const agentId of this.channels.keys()) {
      stopPromises.push(this.stopAgent(agentId));
    }

    await Promise.allSettled(stopPromises);
    console.log('[Orchestrator] Graceful shutdown complete');
  }

  /**
   * Check if orchestrator is running
   */
  isRunning(): boolean {
    return !this.shuttingDown;
  }

  /**
   * Get list of active agent IDs
   */
  getActiveAgents(): string[] {
    return Array.from(this.channels.keys());
  }
}

// Singleton instance
let orchestratorInstance: ChannelOrchestrator | null = null;

export function getChannelOrchestrator(config?: ChannelOrchestratorConfig): ChannelOrchestrator {
  if (!orchestratorInstance && config) {
    orchestratorInstance = new ChannelOrchestrator(config);
  }
  if (!orchestratorInstance) {
    throw new Error('Channel orchestrator not initialized');
  }
  return orchestratorInstance;
}

export function initChannelOrchestrator(config: ChannelOrchestratorConfig): ChannelOrchestrator {
  orchestratorInstance = new ChannelOrchestrator(config);
  return orchestratorInstance;
}
