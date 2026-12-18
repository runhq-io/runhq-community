/**
 * VapiService - Manages Vapi voice AI integration for outbound and inbound calls
 *
 * Features:
 * - Outbound call initiation
 * - Phone number management
 * - Call status tracking
 * - Assistant configuration
 */

import { retryWithBackoff, isRetryableError } from './utils.js';

export interface VapiConfig {
  apiKey: string;
  phoneNumberId?: string;  // Default outbound phone number
  assistantId?: string;    // Default assistant for calls
}

export interface OutboundCallRequest {
  phoneNumber: string;           // E.164 format: +1234567890
  assistantId?: string;          // Optional: override default assistant
  phoneNumberId?: string;        // Optional: override default caller ID
  firstName?: string;            // Customer info for personalization
  lastName?: string;
  metadata?: Record<string, unknown>;
  serverUrl?: string;            // Custom LLM endpoint URL
}

export interface VapiCall {
  id: string;
  orgId: string;
  type: 'outboundPhoneCall' | 'inboundPhoneCall' | 'webCall';
  status: 'queued' | 'ringing' | 'in-progress' | 'ended' | 'failed';
  phoneCallProvider?: string;
  phoneNumberId?: string;
  customer?: {
    number: string;
    name?: string;
  };
  assistant?: {
    id: string;
  };
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  endedAt?: string;
  endedReason?: string;
  transcript?: string;
  recordingUrl?: string;
  cost?: number;
}

export interface VapiPhoneNumber {
  id: string;
  number: string;
  name?: string;
  provider: string;
  status: 'active' | 'pending' | 'inactive';
  createdAt: string;
}

export interface VapiAssistant {
  id: string;
  name: string;
  model?: {
    provider: string;
    model: string;
    url?: string;  // Custom LLM endpoint
  };
  voice?: {
    provider: string;
    voiceId: string;
  };
  firstMessage?: string;
  systemPrompt?: string;
  createdAt: string;
}

const VAPI_API_BASE = 'https://api.vapi.ai';

export class VapiService {
  private config: VapiConfig;

  constructor(config: VapiConfig) {
    this.config = config;
  }

  /**
   * Make an outbound call
   */
  async makeOutboundCall(request: OutboundCallRequest): Promise<VapiCall> {
    const {
      phoneNumber,
      assistantId = this.config.assistantId,
      phoneNumberId = this.config.phoneNumberId,
      firstName,
      lastName,
      metadata,
      serverUrl,
    } = request;

    if (!phoneNumberId) {
      throw new Error('No phone number configured for outbound calls');
    }

    const body: Record<string, unknown> = {
      phoneNumberId,
      customer: {
        number: phoneNumber,
        name: [firstName, lastName].filter(Boolean).join(' ') || undefined,
      },
    };

    // Use assistantId if provided, otherwise use custom server URL
    if (assistantId) {
      body.assistantId = assistantId;
    } else if (serverUrl) {
      // Create inline assistant with custom LLM endpoint
      body.assistant = {
        model: {
          provider: 'custom-llm',
          url: serverUrl,
        },
        firstMessage: 'Hello! How can I help you today?',
      };
    }

    if (metadata) {
      body.metadata = metadata;
    }

    const response = await this.request<VapiCall>('POST', '/call', body);
    console.log(`[VapiService] Initiated outbound call ${response.id} to ${phoneNumber}`);
    return response;
  }

  /**
   * Get call status
   */
  async getCall(callId: string): Promise<VapiCall> {
    return this.request<VapiCall>('GET', `/call/${callId}`);
  }

  /**
   * End an active call
   */
  async endCall(callId: string): Promise<VapiCall> {
    return this.request<VapiCall>('PATCH', `/call/${callId}`, {
      status: 'ended',
    });
  }

  /**
   * List available phone numbers
   */
  async listPhoneNumbers(): Promise<VapiPhoneNumber[]> {
    return this.request<VapiPhoneNumber[]>('GET', '/phone-number');
  }

  /**
   * Get a specific phone number
   */
  async getPhoneNumber(phoneNumberId: string): Promise<VapiPhoneNumber> {
    return this.request<VapiPhoneNumber>('GET', `/phone-number/${phoneNumberId}`);
  }

  /**
   * List assistants
   */
  async listAssistants(): Promise<VapiAssistant[]> {
    return this.request<VapiAssistant[]>('GET', '/assistant');
  }

  /**
   * Get an assistant
   */
  async getAssistant(assistantId: string): Promise<VapiAssistant> {
    return this.request<VapiAssistant>('GET', `/assistant/${assistantId}`);
  }

  /**
   * Create an assistant with custom LLM endpoint
   */
  async createAssistant(options: {
    name: string;
    llmUrl: string;
    firstMessage?: string;
    systemPrompt?: string;
    voice?: { provider: string; voiceId: string };
  }): Promise<VapiAssistant> {
    const body = {
      name: options.name,
      model: {
        provider: 'custom-llm',
        url: options.llmUrl,
      },
      voice: options.voice || {
        provider: 'playht',
        voiceId: 'melissa',
      },
      firstMessage: options.firstMessage || 'Hello! How can I assist you today?',
      ...(options.systemPrompt && { systemPrompt: options.systemPrompt }),
    };

    const assistant = await this.request<VapiAssistant>('POST', '/assistant', body);
    console.log(`[VapiService] Created assistant ${assistant.id}: ${options.name}`);
    return assistant;
  }

  /**
   * Update an assistant
   */
  async updateAssistant(
    assistantId: string,
    updates: Partial<{
      name: string;
      llmUrl: string;
      firstMessage: string;
      systemPrompt: string;
    }>
  ): Promise<VapiAssistant> {
    const body: Record<string, unknown> = {};

    if (updates.name) body.name = updates.name;
    if (updates.firstMessage) body.firstMessage = updates.firstMessage;
    if (updates.systemPrompt) body.systemPrompt = updates.systemPrompt;
    if (updates.llmUrl) {
      body.model = {
        provider: 'custom-llm',
        url: updates.llmUrl,
      };
    }

    return this.request<VapiAssistant>('PATCH', `/assistant/${assistantId}`, body);
  }

  /**
   * Delete an assistant
   */
  async deleteAssistant(assistantId: string): Promise<void> {
    await this.request<void>('DELETE', `/assistant/${assistantId}`);
    console.log(`[VapiService] Deleted assistant ${assistantId}`);
  }

  /**
   * Make a request to the Vapi API
   */
  private async request<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: Record<string, unknown>
  ): Promise<T> {
    return retryWithBackoff(
      async () => {
        const response = await fetch(`${VAPI_API_BASE}${path}`, {
          method,
          headers: {
            'Authorization': `Bearer ${this.config.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(30000),
        });

        if (!response.ok) {
          const errorText = await response.text().catch(() => 'Unknown error');
          const error = new Error(`Vapi API error: ${response.status} - ${errorText}`) as Error & { status: number };
          error.status = response.status;
          throw error;
        }

        if (response.status === 204) {
          return undefined as T;
        }

        return response.json() as Promise<T>;
      },
      {
        maxRetries: 2,
        shouldRetry: isRetryableError,
      }
    );
  }
}

// Singleton instance
let vapiService: VapiService | null = null;

/**
 * Get or create the Vapi service instance
 */
export function getVapiService(): VapiService | null {
  if (vapiService) {
    return vapiService;
  }

  const apiKey = process.env.VAPI_API_KEY;
  if (!apiKey) {
    console.warn('[VapiService] VAPI_API_KEY not set, voice features disabled');
    return null;
  }

  vapiService = new VapiService({
    apiKey,
    phoneNumberId: process.env.VAPI_PHONE_NUMBER_ID,
    assistantId: process.env.VAPI_ASSISTANT_ID,
  });

  return vapiService;
}

/**
 * Initialize Vapi service with explicit config
 */
export function initVapiService(config: VapiConfig): VapiService {
  vapiService = new VapiService(config);
  return vapiService;
}
