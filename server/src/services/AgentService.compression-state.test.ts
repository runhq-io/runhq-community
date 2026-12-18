import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { AgentService } from './AgentService.js';
import { ChannelService } from './ChannelService.js';

describe('AgentService - Compression State', () => {
  let service: AgentService;
  const serverId = 'ws_test123';

  beforeEach(() => {
    initDb({ path: ':memory:' });
    const channelService = new ChannelService(getDb());
    service = new AgentService(getDb(), channelService);
  });

  afterEach(() => {
    closeDb();
  });

  // =========================================================================
  // getCompressionState
  // =========================================================================

  describe('getCompressionState', () => {
    it('should return null for non-existent agent', () => {
      expect(service.getCompressionState('agent_nonexistent')).toBeNull();
    });
  });

  // =========================================================================
  // upsertCompressionState
  // =========================================================================

  describe('upsertCompressionState', () => {
    it('should create initial state', () => {
      const agent = service.create({ name: 'Test Agent', serverId });

      service.upsertCompressionState(agent.id, {
        lastSummarizedIndex: 5,
        totalCompressions: 1,
      });

      const state = service.getCompressionState(agent.id);
      expect(state).not.toBeNull();
      expect(state!.agentId).toBe(agent.id);
      expect(state!.lastSummarizedIndex).toBe(5);
      expect(state!.lastMaskingMessageCount).toBe(0);
      expect(state!.totalCompressions).toBe(1);
      expect(state!.lastCompressionAt).toBeNull();
      expect(state!.updatedAt).toBeGreaterThan(0);
    });

    it('should update existing state', () => {
      const agent = service.create({ name: 'Test Agent', serverId });

      service.upsertCompressionState(agent.id, {
        lastSummarizedIndex: 5,
        totalCompressions: 1,
      });

      service.upsertCompressionState(agent.id, {
        lastSummarizedIndex: 12,
        totalCompressions: 2,
        lastCompressionAt: 1700000000000,
      });

      const state = service.getCompressionState(agent.id);
      expect(state).not.toBeNull();
      expect(state!.lastSummarizedIndex).toBe(12);
      expect(state!.totalCompressions).toBe(2);
      expect(state!.lastCompressionAt).toBe(1700000000000);
    });

    it('should preserve other fields on partial update', () => {
      const agent = service.create({ name: 'Test Agent', serverId });

      service.upsertCompressionState(agent.id, {
        lastSummarizedIndex: 5,
        lastMaskingMessageCount: 10,
        totalCompressions: 3,
        lastCompressionAt: 1700000000000,
      });

      // Update only lastSummarizedIndex
      service.upsertCompressionState(agent.id, {
        lastSummarizedIndex: 8,
      });

      const state = service.getCompressionState(agent.id);
      expect(state).not.toBeNull();
      expect(state!.lastSummarizedIndex).toBe(8);
      expect(state!.lastMaskingMessageCount).toBe(10);
      expect(state!.totalCompressions).toBe(3);
      expect(state!.lastCompressionAt).toBe(1700000000000);
    });

    it('should roundtrip all fields including lastCompressionAt', () => {
      const agent = service.create({ name: 'Test Agent', serverId });
      const compressionTime = 1700000000000;

      service.upsertCompressionState(agent.id, {
        lastSummarizedIndex: 20,
        lastMaskingMessageCount: 15,
        totalCompressions: 7,
        lastCompressionAt: compressionTime,
      });

      const state = service.getCompressionState(agent.id);
      expect(state).not.toBeNull();
      expect(state!.agentId).toBe(agent.id);
      expect(state!.lastSummarizedIndex).toBe(20);
      expect(state!.lastMaskingMessageCount).toBe(15);
      expect(state!.totalCompressions).toBe(7);
      expect(state!.lastCompressionAt).toBe(compressionTime);
      expect(typeof state!.updatedAt).toBe('number');
    });
  });

  // =========================================================================
  // CASCADE delete
  // =========================================================================

  describe('CASCADE delete', () => {
    it('should delete compression state when agent is deleted', () => {
      const agent = service.create({ name: 'Test Agent', serverId });

      service.upsertCompressionState(agent.id, {
        lastSummarizedIndex: 5,
        totalCompressions: 1,
      });

      // Verify state exists
      expect(service.getCompressionState(agent.id)).not.toBeNull();

      // Delete the agent
      service.delete(agent.id);

      // Compression state should be gone due to CASCADE
      expect(service.getCompressionState(agent.id)).toBeNull();
    });
  });

  // =========================================================================
  // deleteMessage
  // =========================================================================

  describe('deleteMessage', () => {
    it('should return false for non-existent message', () => {
      expect(service.deleteMessage('msg_nonexistent')).toBe(false);
    });

    it('should delete a message and return true', () => {
      const agent = service.create({ name: 'Test Agent', serverId });
      service.getOrCreateConversation(agent.id);

      const message = service.addMessage(agent.id, 'user', 'Hello world');

      // Verify message exists
      const messagesBefore = service.getMessages(agent.id);
      expect(messagesBefore).toHaveLength(1);
      expect(messagesBefore[0].id).toBe(message.id);

      // Delete the message
      const result = service.deleteMessage(message.id);
      expect(result).toBe(true);

      // Verify message is gone
      const messagesAfter = service.getMessages(agent.id);
      expect(messagesAfter).toHaveLength(0);
    });
  });
});
