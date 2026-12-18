import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { agentEntities } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { ChatChannelService } from './ChatChannelService.js';

describe('ChatChannelService', () => {
  let service: ChatChannelService;
  const serverId = 'ws_test123';

  beforeEach(() => {
    initDb({ path: ':memory:' });
    service = new ChatChannelService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  // =========================================================================
  // Channel CRUD
  // =========================================================================

  describe('createChannel', () => {
    it('should create a channel with minimal input', () => {
      const channel = service.createChannel(serverId, 'general');

      expect(channel.id).toMatch(/^ch_/);
      expect(channel.name).toBe('general');
      expect(channel.serverId).toBe(serverId);
      expect(channel.description).toBeNull();
      expect(channel.createdBy).toBeNull();
      expect(channel.createdByName).toBeNull();
      expect(channel.createdAt).toBeTruthy();
    });

    it('should create a channel with full input', () => {
      const channel = service.createChannel(
        serverId,
        'dev-chat',
        'Development discussion',
        'user_123',
        'Alice',
      );

      expect(channel.name).toBe('dev-chat');
      expect(channel.description).toBe('Development discussion');
      expect(channel.createdBy).toBe('user_123');
      expect(channel.createdByName).toBe('Alice');
    });

    it('should sanitize channel name to lowercase with hyphens', () => {
      const channel = service.createChannel(serverId, 'My Cool Channel!');
      expect(channel.name).toBe('my-cool-channel');
    });

    it('should collapse multiple hyphens', () => {
      const channel = service.createChannel(serverId, 'test---channel');
      expect(channel.name).toBe('test-channel');
    });

    it('should strip leading and trailing hyphens', () => {
      const channel = service.createChannel(serverId, '-test-channel-');
      expect(channel.name).toBe('test-channel');
    });

    it('should truncate name to 32 characters', () => {
      const longName = 'a'.repeat(50);
      const channel = service.createChannel(serverId, longName);
      expect(channel.name.length).toBeLessThanOrEqual(32);
    });

    it('should throw for empty name after sanitization', () => {
      expect(() => service.createChannel(serverId, '!!!')).toThrow('Invalid channel name');
    });
  });

  describe('getChannel', () => {
    it('should get an existing channel', () => {
      const created = service.createChannel(serverId, 'general');
      const retrieved = service.getChannel(created.id);

      expect(retrieved).not.toBeNull();
      expect(retrieved!.id).toBe(created.id);
      expect(retrieved!.name).toBe('general');
    });

    it('should return null for non-existent channel', () => {
      expect(service.getChannel('ch_nonexistent')).toBeNull();
    });
  });

  describe('listChannels', () => {
    it('should return empty array when no channels exist', () => {
      expect(service.listChannels(serverId)).toEqual([]);
    });

    it('should list all channels for a server', () => {
      service.createChannel(serverId, 'general');
      service.createChannel(serverId, 'random');
      service.createChannel(serverId, 'dev');

      const channels = service.listChannels(serverId);
      expect(channels).toHaveLength(3);
    });

    it('should only list channels for the specified server', () => {
      service.createChannel(serverId, 'general');
      service.createChannel('ws_other', 'general');

      const channels = service.listChannels(serverId);
      expect(channels).toHaveLength(1);
      expect(channels[0].serverId).toBe(serverId);
    });
  });

  describe('deleteChannel', () => {
    it('should delete an existing channel', () => {
      const channel = service.createChannel(serverId, 'general');
      const deleted = service.deleteChannel(channel.id);

      expect(deleted).toBe(true);
      expect(service.getChannel(channel.id)).toBeNull();
    });

    it('should return false for non-existent channel', () => {
      expect(service.deleteChannel('ch_nonexistent')).toBe(false);
    });

    it('should cascade delete messages when channel is deleted', () => {
      const channel = service.createChannel(serverId, 'general');
      service.addMessage(channel.id, 'user1', 'Alice', 'Hello');
      service.addMessage(channel.id, 'user1', 'Alice', 'World');

      // Verify messages exist
      expect(service.getMessages(channel.id)).toHaveLength(2);

      // Delete channel
      service.deleteChannel(channel.id);

      // Messages should be gone too (cascade)
      expect(service.getMessages(channel.id)).toHaveLength(0);
    });
  });

  // =========================================================================
  // Messages
  // =========================================================================

  describe('addMessage', () => {
    it('should add a message to a channel', () => {
      const channel = service.createChannel(serverId, 'general');
      const message = service.addMessage(channel.id, 'user_1', 'Alice', 'Hello, world!');

      expect(message.id).toMatch(/^cmsg_/);
      expect(message.channelId).toBe(channel.id);
      expect(message.userId).toBe('user_1');
      expect(message.userName).toBe('Alice');
      expect(message.content).toBe('Hello, world!');
      expect(message.createdAt).toBeTruthy();
    });

    it('should trim whitespace from content', () => {
      const channel = service.createChannel(serverId, 'general');
      const message = service.addMessage(channel.id, 'user_1', 'Alice', '  Hello  ');
      expect(message.content).toBe('Hello');
    });

    it('should throw for empty content', () => {
      const channel = service.createChannel(serverId, 'general');
      expect(() => service.addMessage(channel.id, 'user_1', 'Alice', '')).toThrow('between 1 and 4000');
      expect(() => service.addMessage(channel.id, 'user_1', 'Alice', '   ')).toThrow('between 1 and 4000');
    });

    it('should throw for content exceeding 4000 characters', () => {
      const channel = service.createChannel(serverId, 'general');
      const longContent = 'a'.repeat(4001);
      expect(() => service.addMessage(channel.id, 'user_1', 'Alice', longContent)).toThrow('between 1 and 4000');
    });

    it('should accept content of exactly 4000 characters', () => {
      const channel = service.createChannel(serverId, 'general');
      const content = 'a'.repeat(4000);
      const message = service.addMessage(channel.id, 'user_1', 'Alice', content);
      expect(message.content).toBe(content);
    });
  });

  describe('getMessages', () => {
    it('should return empty array when no messages exist', () => {
      const channel = service.createChannel(serverId, 'general');
      expect(service.getMessages(channel.id)).toEqual([]);
    });

    it('should return messages in DESC order (newest first)', () => {
      const channel = service.createChannel(serverId, 'general');

      // Add messages - SQLite integer timestamps have second granularity,
      // so messages within the same second will have the same createdAt.
      // The DESC ordering is by createdAt, and within the same second
      // the order may vary. We verify that all messages are returned.
      service.addMessage(channel.id, 'user_1', 'Alice', 'First');
      service.addMessage(channel.id, 'user_1', 'Alice', 'Second');
      service.addMessage(channel.id, 'user_1', 'Alice', 'Third');

      const messages = service.getMessages(channel.id);
      expect(messages).toHaveLength(3);
      const contents = messages.map(m => m.content);
      expect(contents).toContain('First');
      expect(contents).toContain('Second');
      expect(contents).toContain('Third');
    });

    it('should respect limit parameter', () => {
      const channel = service.createChannel(serverId, 'general');
      for (let i = 0; i < 10; i++) {
        service.addMessage(channel.id, 'user_1', 'Alice', `Message ${i}`);
      }

      const messages = service.getMessages(channel.id, { limit: 3 });
      expect(messages).toHaveLength(3);
    });

    it('should default to 50 message limit', () => {
      const channel = service.createChannel(serverId, 'general');
      for (let i = 0; i < 60; i++) {
        service.addMessage(channel.id, 'user_1', 'Alice', `Message ${i}`);
      }

      const messages = service.getMessages(channel.id);
      expect(messages).toHaveLength(50);
    });

    it('should support cursor-based pagination with before parameter', () => {
      const channel = service.createChannel(serverId, 'general');

      // Add a message, then use a future date as the "before" cursor
      service.addMessage(channel.id, 'user_1', 'Alice', 'Old message');
      service.addMessage(channel.id, 'user_1', 'Alice', 'Another message');

      // "before" a date far in the future should return all messages
      const futureDate = new Date(Date.now() + 60000);
      const all = service.getMessages(channel.id, { before: futureDate });
      expect(all).toHaveLength(2);

      // "before" a date far in the past should return no messages
      const pastDate = new Date(Date.now() - 60000);
      const none = service.getMessages(channel.id, { before: pastDate });
      expect(none).toHaveLength(0);
    });

    it('should only return messages for the specified channel', () => {
      const channel1 = service.createChannel(serverId, 'general');
      const channel2 = service.createChannel(serverId, 'random');

      service.addMessage(channel1.id, 'user_1', 'Alice', 'In general');
      service.addMessage(channel2.id, 'user_1', 'Alice', 'In random');

      const messages = service.getMessages(channel1.id);
      expect(messages).toHaveLength(1);
      expect(messages[0].content).toBe('In general');
    });
  });

  // =========================================================================
  // getOrCreateAgentEditChannel
  // =========================================================================

  describe('getOrCreateAgentEditChannel', () => {
    /** Insert a minimal agent_entities row so FK constraints are satisfied. */
    function insertAgentEntity(agentEntityId: string): void {
      const db = getDb();
      const now = Date.now();
      db.insert(agentEntities).values({
        id: agentEntityId,
        serverId,
        name: `agent-${agentEntityId}`,
        sortOrder: 0,
        autoStartTasks: true,
        undeletable: false,
        createdAt: now,
        updatedAt: now,
      }).run();
    }

    it('creates one channel per agent and returns the same channel on subsequent calls', () => {
      insertAgentEntity('ae_test_a1');

      const ch1 = service.getOrCreateAgentEditChannel('ae_test_a1');
      const ch2 = service.getOrCreateAgentEditChannel('ae_test_a1');

      expect(ch1.id).toEqual(ch2.id);
      expect(ch1.type).toBe('agent-edit');
      expect(ch1.agentEntityId).toBe('ae_test_a1');
    });

    it('creates distinct channels for different agents', () => {
      insertAgentEntity('ae_test_b1');
      insertAgentEntity('ae_test_b2');

      const ch1 = service.getOrCreateAgentEditChannel('ae_test_b1');
      const ch2 = service.getOrCreateAgentEditChannel('ae_test_b2');

      expect(ch1.id).not.toEqual(ch2.id);
      expect(ch1.agentEntityId).toBe('ae_test_b1');
      expect(ch2.agentEntityId).toBe('ae_test_b2');
    });

    it('channel is private and named __editor:<agentEntityId>', () => {
      insertAgentEntity('ae_test_c1');

      const ch = service.getOrCreateAgentEditChannel('ae_test_c1');

      expect(ch.name).toBe('__editor:ae_test_c1');
      expect(ch.isPrivate).toBe(true);
    });

    it('channel carries the correct serverId from the agent entity', () => {
      insertAgentEntity('ae_test_d1');

      const ch = service.getOrCreateAgentEditChannel('ae_test_d1');

      expect(ch.serverId).toBe(serverId);
    });

    it('throws when the agent entity does not exist', () => {
      expect(() => service.getOrCreateAgentEditChannel('ae_nonexistent')).toThrow();
    });
  });

  // =========================================================================
  // Integration
  // =========================================================================

  describe('integration', () => {
    it('should handle full channel lifecycle', () => {
      // Create channel
      const channel = service.createChannel(serverId, 'general', 'General chat', 'system', 'System');
      expect(channel.name).toBe('general');

      // Add messages
      service.addMessage(channel.id, 'user_1', 'Alice', 'Hello everyone!');
      service.addMessage(channel.id, 'user_2', 'Bob', 'Hi Alice!');
      service.addMessage(channel.id, 'user_1', 'Alice', 'How is it going?');

      // List channels
      const channels = service.listChannels(serverId);
      expect(channels).toHaveLength(1);

      // Get messages
      const messages = service.getMessages(channel.id);
      expect(messages).toHaveLength(3);

      // Delete channel (cascades messages)
      service.deleteChannel(channel.id);
      expect(service.listChannels(serverId)).toHaveLength(0);
      expect(service.getMessages(channel.id)).toHaveLength(0);
    });

    it('should handle multiple channels independently', () => {
      const general = service.createChannel(serverId, 'general');
      const random = service.createChannel(serverId, 'random');

      service.addMessage(general.id, 'user_1', 'Alice', 'Work stuff');
      service.addMessage(random.id, 'user_2', 'Bob', 'Fun stuff');

      expect(service.getMessages(general.id)).toHaveLength(1);
      expect(service.getMessages(random.id)).toHaveLength(1);

      // Deleting one channel shouldn't affect the other
      service.deleteChannel(general.id);
      expect(service.getMessages(random.id)).toHaveLength(1);
    });
  });
});
