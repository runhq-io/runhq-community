import { describe, expect, it } from 'vitest';
import {
  findOptimisticUserMessageEchoIndex,
  type AgentChatMessage,
} from './agentStore';

function userMessage(overrides: Partial<AgentChatMessage>): AgentChatMessage {
  return {
    role: 'user',
    content: 'draft. 9 am. any topic. local file.',
    createdAt: '2026-05-19T01:22:00.000Z',
    senderId: 'local',
    senderName: 'You',
    ...overrides,
  };
}

describe('optimistic user message websocket echo reconciliation', () => {
  it('matches the legacy local optimistic sender id', () => {
    const optimistic = userMessage({
      senderId: 'local',
      senderName: 'You',
      optimistic: true,
    });
    const serverEcho = userMessage({
      senderId: 'user_123',
      senderName: 'Pat',
      createdAt: '2026-05-19T01:22:01.000Z',
    });

    expect(findOptimisticUserMessageEchoIndex([optimistic], serverEcho)).toBe(0);
  });

  it('matches an optimistic row that already has the authenticated sender id', () => {
    const optimistic = userMessage({
      senderId: 'user_123',
      senderName: 'Pat',
      optimistic: true,
    });
    const serverEcho = userMessage({
      senderId: 'user_123',
      senderName: 'Pat',
      createdAt: '2026-05-19T01:22:01.000Z',
    });

    expect(findOptimisticUserMessageEchoIndex([optimistic], serverEcho)).toBe(0);
  });

  it('does not match older persisted messages from the same user with the same text', () => {
    const persisted = userMessage({
      senderId: 'user_123',
      senderName: 'Pat',
      optimistic: false,
    });
    const serverMessage = userMessage({
      senderId: 'user_123',
      senderName: 'Pat',
      createdAt: '2026-05-19T01:22:01.000Z',
    });

    expect(findOptimisticUserMessageEchoIndex([persisted], serverMessage)).toBe(-1);
  });

  it('does not match stale optimistic messages with the same text', () => {
    const staleOptimistic = userMessage({
      senderId: 'user_123',
      senderName: 'Pat',
      optimistic: true,
      createdAt: '2026-05-19T01:00:00.000Z',
    });
    const serverMessage = userMessage({
      senderId: 'user_123',
      senderName: 'Pat',
      createdAt: '2026-05-19T01:22:01.000Z',
    });

    expect(findOptimisticUserMessageEchoIndex([staleOptimistic], serverMessage)).toBe(-1);
  });
});
