// Channel types and interfaces
export type { IChannel, MessageHandler, WebhookValidationResult } from './IChannel.js';
export { BaseChannel } from './IChannel.js';

// Channel implementations
export { WebhookChannel } from './WebhookChannel.js';

// Core services
export { RateLimiter } from './RateLimiter.js';
export { IdempotencyService } from './IdempotencyService.js';
export { ChannelMessageStore } from './ChannelMessageStore.js';
export { CircuitBreaker, CircuitOpenError, type CircuitState, type CircuitBreakerStats } from './CircuitBreaker.js';

// Orchestrator
export {
  ChannelOrchestrator,
  getChannelOrchestrator,
  initChannelOrchestrator,
} from './ChannelOrchestrator.js';

// OpenAI adapter
export {
  createOpenAIAdapter,
  getOpenClawCircuitBreakerStats,
  resetOpenClawCircuitBreaker,
} from './OpenAIAdapter.js';

// Vapi voice AI service
export {
  VapiService,
  getVapiService,
  initVapiService,
  type VapiConfig,
  type VapiCall,
  type VapiPhoneNumber,
  type VapiAssistant,
  type OutboundCallRequest,
} from './VapiService.js';

// Validation utilities
export { validateWebhookRequest, generateWebhookSignature, sendWebhookResponse } from './validation/webhook.js';

// Utilities
export * from './utils.js';
