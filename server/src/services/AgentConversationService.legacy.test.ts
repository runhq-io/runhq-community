import { describe, it, expect } from 'vitest';
import { AgentConversationService } from './AgentConversationService.js';

describe('AgentConversationService', () => {
  it('exposes sendMessage / sendChatMessage / clearThread / getOrCreateChannel', () => {
    const svc = new AgentConversationService({} as any);
    expect(typeof svc.sendMessage).toBe('function');
    expect(typeof svc.sendChatMessage).toBe('function');
    expect(typeof svc.clearThread).toBe('function');
    expect(typeof svc.getOrCreateChannel).toBe('function');
  });
});
