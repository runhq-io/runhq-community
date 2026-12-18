/**
 * ServerEventBus Tests
 *
 * Verifies that the typed EventBus correctly emits and receives events
 * with proper type safety. These tests validate the structural refactoring
 * from individual callbacks to a centralized event bus.
 */

import { describe, it, expect, vi } from 'vitest';
import { ServerEventBus } from './ServerEventBus.js';
import type { Agent, Category, AgentGroup, Channel, ChatChannel, ServerRole } from '@runhq/server-protocol';

describe('ServerEventBus', () => {
  it('should emit and receive agent:change events', () => {
    const bus = new ServerEventBus();
    const handler = vi.fn();
    bus.on('agent:change', handler);

    const mockAgent = { id: 'agent1', name: 'TestAgent' } as Agent;
    bus.emit('agent:change', mockAgent, 'created');

    expect(handler).toHaveBeenCalledWith(mockAgent, 'created');
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('should emit and receive category:change events', () => {
    const bus = new ServerEventBus();
    const handler = vi.fn();
    bus.on('category:change', handler);

    const mockCategory = { id: 'cat1', name: 'TestCat' } as Category;
    bus.emit('category:change', mockCategory, 'updated');

    expect(handler).toHaveBeenCalledWith(mockCategory, 'updated');
  });

  it('should emit and receive group:change events', () => {
    const bus = new ServerEventBus();
    const handler = vi.fn();
    bus.on('group:change', handler);

    const mockGroup = { id: 'group1', name: 'TestGroup' } as AgentGroup;
    bus.emit('group:change', mockGroup, 'deleted');

    expect(handler).toHaveBeenCalledWith(mockGroup, 'deleted');
  });

  it('should emit and receive channel:change events', () => {
    const bus = new ServerEventBus();
    const handler = vi.fn();
    bus.on('channel:change', handler);

    const mockChannel = { id: 'ch1', name: 'TestChannel' } as Channel;
    bus.emit('channel:change', mockChannel, 'created');

    expect(handler).toHaveBeenCalledWith(mockChannel, 'created');
  });

  it('should emit and receive chat-channel:change events', () => {
    const bus = new ServerEventBus();
    const handler = vi.fn();
    bus.on('chat-channel:change', handler);

    const mockChatChannel = { id: 'chat1', name: 'TestChat' } as ChatChannel;
    bus.emit('chat-channel:change', mockChatChannel, 'updated');

    expect(handler).toHaveBeenCalledWith(mockChatChannel, 'updated');
  });

  it('should emit and receive role:change events', () => {
    const bus = new ServerEventBus();
    const handler = vi.fn();
    bus.on('role:change', handler);

    const mockRole = { id: 'role1', name: 'Admin' } as ServerRole;
    bus.emit('role:change', mockRole, 'created');

    expect(handler).toHaveBeenCalledWith(mockRole, 'created');
  });

  it('should emit and receive role:assignment events', () => {
    const bus = new ServerEventBus();
    const handler = vi.fn();
    bus.on('role:assignment', handler);

    bus.emit('role:assignment', 'user123', 'role456', 'assigned');

    expect(handler).toHaveBeenCalledWith('user123', 'role456', 'assigned');
  });

  it('should emit and receive instance:created events', () => {
    const bus = new ServerEventBus();
    const handler = vi.fn();
    bus.on('instance:created', handler);

    const instance = { instanceId: 'inst1', modalityType: 'terminal', label: 'Terminal', state: { cwd: '~' } };
    bus.emit('instance:created', 'agent1', instance);

    expect(handler).toHaveBeenCalledWith('agent1', instance);
  });

  it('should emit and receive instance:closed events', () => {
    const bus = new ServerEventBus();
    const handler = vi.fn();
    bus.on('instance:closed', handler);

    bus.emit('instance:closed', 'agent1', 'inst1');

    expect(handler).toHaveBeenCalledWith('agent1', 'inst1');
  });

  it('should emit and receive agent:tool-start events', () => {
    const bus = new ServerEventBus();
    const handler = vi.fn();
    bus.on('agent:tool-start', handler);

    const tool = { name: 'terminal:write', input: { data: 'ls' } };
    bus.emit('agent:tool-start', 'agent1', tool);

    expect(handler).toHaveBeenCalledWith('agent1', tool);
  });

  it('should emit and receive agent:tool-end events', () => {
    const bus = new ServerEventBus();
    const handler = vi.fn();
    bus.on('agent:tool-end', handler);

    const tool = { name: 'terminal:write' };
    const result = { success: true, output: 'file.txt' };
    bus.emit('agent:tool-end', 'agent1', tool, result);

    expect(handler).toHaveBeenCalledWith('agent1', tool, result);
  });

  it('should emit and receive agent:server-tool events', () => {
    const bus = new ServerEventBus();
    const handler = vi.fn();
    bus.on('agent:server-tool', handler);

    bus.emit('agent:server-tool', 'agent1', 'web_search', { query: 'test' }, { results: [] });

    expect(handler).toHaveBeenCalledWith('agent1', 'web_search', { query: 'test' }, { results: [] });
  });

  it('should emit and receive agent:thinking events', () => {
    const bus = new ServerEventBus();
    const handler = vi.fn();
    bus.on('agent:thinking', handler);

    bus.emit('agent:thinking', 'agent1', 'Let me think about this...');

    expect(handler).toHaveBeenCalledWith('agent1', 'Let me think about this...');
  });

  it('should emit and receive agent:response events', () => {
    const bus = new ServerEventBus();
    const handler = vi.fn();
    bus.on('agent:response', handler);

    bus.emit('agent:response', 'agent1', 'Here is the answer');

    expect(handler).toHaveBeenCalledWith('agent1', 'Here is the answer');
  });

  it('should emit and receive agent:chunk events', () => {
    const bus = new ServerEventBus();
    const handler = vi.fn();
    bus.on('agent:chunk', handler);

    bus.emit('agent:chunk', 'agent1', 'partial text');

    expect(handler).toHaveBeenCalledWith('agent1', 'partial text');
  });

  it('should emit and receive agent:message events with excludeSenderId', () => {
    const bus = new ServerEventBus();
    const handler = vi.fn();
    bus.on('agent:message', handler);

    const message = { role: 'user' as const, content: 'Hello', senderId: 'user1', senderName: 'Alice' };
    bus.emit('agent:message', 'agent1', message, 'user1');

    expect(handler).toHaveBeenCalledWith('agent1', message, 'user1');
  });

  it('should emit and receive agent:state-change events', () => {
    const bus = new ServerEventBus();
    const handler = vi.fn();
    bus.on('agent:state-change', handler);

    bus.emit('agent:state-change', 'agent1', 'waiting_for_user', { question: 'What next?' });

    expect(handler).toHaveBeenCalledWith('agent1', 'waiting_for_user', { question: 'What next?' });
  });

  it('should emit and receive agent:done events', () => {
    const bus = new ServerEventBus();
    const handler = vi.fn();
    bus.on('agent:done', handler);

    bus.emit('agent:done', 'agent1');

    expect(handler).toHaveBeenCalledWith('agent1');
  });

  it('should emit and receive agent:error events', () => {
    const bus = new ServerEventBus();
    const handler = vi.fn();
    bus.on('agent:error', handler);

    bus.emit('agent:error', 'agent1', 'Something went wrong');

    expect(handler).toHaveBeenCalledWith('agent1', 'Something went wrong');
  });

  it('should support multiple listeners on the same event', () => {
    const bus = new ServerEventBus();
    const handler1 = vi.fn();
    const handler2 = vi.fn();
    bus.on('agent:change', handler1);
    bus.on('agent:change', handler2);

    const mockAgent = { id: 'agent1' } as Agent;
    bus.emit('agent:change', mockAgent, 'updated');

    expect(handler1).toHaveBeenCalledTimes(1);
    expect(handler2).toHaveBeenCalledTimes(1);
  });

  it('should not call listeners for different events', () => {
    const bus = new ServerEventBus();
    const handler = vi.fn();
    bus.on('agent:done', handler);

    bus.emit('agent:error', 'agent1', 'error');

    expect(handler).not.toHaveBeenCalled();
  });

  it('should have maxListeners set to 50', () => {
    const bus = new ServerEventBus();
    expect(bus.getMaxListeners()).toBe(50);
  });
});
