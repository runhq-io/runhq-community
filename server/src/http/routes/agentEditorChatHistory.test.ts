import { describe, it, expect, vi } from 'vitest';
import { createAgentMessageRoutes } from './agent-messages.js';
import {
  editorChatMessageToConversation,
  TEMPLATE_EDITOR_USER_ID,
} from '../../services/editorChatConversation.js';
import type { RouteDeps } from './deps.js';

/**
 * Regression: the agent template-editor chat reuses ToolAgentChat, which
 * loads history via GET /api/agents/:id/messages (agentStore). The editor
 * thread is persisted as an `agent-edit` chat channel — NOT in the agent
 * messages table — so the endpoint must resolve an editor channel by id and
 * return its messages mapped to the agent-conversation ChatMessage shape.
 * Before the fix this returned [] (agentService.getMessages on a channel id),
 * so the user's message "got lost" and nothing rendered in the chat log.
 */
function setup() {
  const editorRow = {
    id: 'ch_editor_1',
    type: 'agent-edit',
    agentEntityId: 'agentEntity_1',
  };

  const chatChannelService = {
    getAgentEditChannel: vi.fn((id: string) => (id === 'ch_editor_1' ? editorRow : null)),
    getMessages: vi.fn(() => [
      // getMessages returns newest-first (DESC)
      {
        id: 'm2',
        channelId: 'ch_editor_1',
        userId: '__template_editor__',
        userName: 'Template Editor',
        content: 'On it.',
        createdAt: '2026-05-16T10:00:01.000Z',
      },
      {
        id: 'm1',
        channelId: 'ch_editor_1',
        userId: 'user_42',
        userName: 'Ada',
        content: 'make it bold',
        createdAt: '2026-05-16T10:00:00.000Z',
      },
    ]),
  };

  const deps = {
    config: { authMode: 'none', serverId: 'srv', dataDir: '/tmp', databasePath: '/tmp/db' },
    agentService: { get: vi.fn(() => undefined), getMessages: vi.fn(() => []) },
    channelService: { get: vi.fn(() => null) },
    chatChannelService,
    roleService: {},
    eventBus: { emit: vi.fn() },
    openclawManager: null,
    agentRunner: {},
  } as unknown as RouteDeps;

  return { app: createAgentMessageRoutes(deps), chatChannelService };
}

describe('GET /agents/:id/messages — agent-edit channel history', () => {
  it('returns editor-channel messages mapped to ChatMessage, sorted oldest-first', async () => {
    const { app, chatChannelService } = setup();

    const res = await app.request('/agents/ch_editor_1/messages');
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.success).toBe(true);
    expect(chatChannelService.getMessages).toHaveBeenCalledWith('ch_editor_1', { limit: 500 });

    expect(body.data).toEqual([
      {
        id: 'm1',
        role: 'user',
        content: 'make it bold',
        createdAt: '2026-05-16T10:00:00.000Z',
        senderId: 'user_42',
        senderName: 'Ada',
      },
      {
        id: 'm2',
        role: 'assistant',
        content: 'On it.',
        createdAt: '2026-05-16T10:00:01.000Z',
        senderId: '__template_editor__',
        senderName: 'Template Editor',
      },
    ]);
  });
});

describe('editorChatMessageToConversation — role inference + metadata', () => {
  const base = {
    channelId: 'ch_editor_1',
    userName: 'X',
    createdAt: '2026-05-16T10:00:00.000Z',
  };

  it('maps the template-editor author to an assistant message', () => {
    const out = editorChatMessageToConversation({
      ...base,
      id: 'a',
      userId: TEMPLATE_EDITOR_USER_ID,
      content: 'done',
    });
    expect(out.role).toBe('assistant');
    expect(out.senderId).toBe(TEMPLATE_EDITOR_USER_ID);
  });

  it('maps a real account to a user message', () => {
    const out = editorChatMessageToConversation({
      ...base,
      id: 'b',
      userId: 'user_7',
      content: 'hi',
    });
    expect(out.role).toBe('user');
  });

  it('round-trips approval-prompt metadata (Approve/Reject buttons)', () => {
    const metadata = { choiceRequest: { id: 'c1' }, workflowApproval: { token: 't' } };
    const out = editorChatMessageToConversation({
      ...base,
      id: 'c',
      userId: TEMPLATE_EDITOR_USER_ID,
      content: 'confirm?',
      metadata,
    });
    expect(out.metadata).toEqual(metadata);
  });

  it('omits metadata when absent (no empty blob)', () => {
    const out = editorChatMessageToConversation({
      ...base,
      id: 'd',
      userId: 'user_7',
      content: 'hi',
    });
    expect('metadata' in out).toBe(false);
  });
});
