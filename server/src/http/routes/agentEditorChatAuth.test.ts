import { describe, it, expect, vi } from 'vitest';
import { createAgentEditorChatRoutes } from './agentEditorChat.js';
import type { AgentConversationService } from '../../services/AgentConversationService.js';
import type { RoleService } from '../../services/RoleService.js';
import type { Config } from '../../config.js';

/**
 * Regression: the editor agent turn calls the Claude proxy, which 401s
 * ("Missing or invalid Authorization header") on an unauthenticated request,
 * terminating the run ("Run terminated: Missing or invalid Authorization
 * header"). The POST handler must forward the requesting user's bearer token
 * down to AgentConversationService.sendMessage so the run authenticates.
 */
function setup() {
  const sendMessage = vi
    .fn()
    .mockResolvedValue({ channelId: 'ch_1', messageId: 'm_1' });

  const deps = {
    agentEditorChatService: { sendMessage } as unknown as AgentConversationService,
    roleService: {} as RoleService,
    config: { authMode: 'none', serverId: 'srv' } as unknown as Config,
  };

  return { app: createAgentEditorChatRoutes(deps), sendMessage };
}

describe('POST /agent-entities/:id/editor-chat/messages — auth forwarding', () => {
  it('forwards the request bearer token as sendMessage.authToken', async () => {
    const { app, sendMessage } = setup();

    const res = await app.request('/agent-entities/ae_1/editor-chat/messages', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: 'Bearer user-jwt-abc123',
      },
      body: JSON.stringify({ message: 'hi there' }),
    });

    expect(res.status).toBe(200);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0][0]).toMatchObject({
      agentEntityId: 'ae_1',
      message: 'hi there',
      authToken: 'user-jwt-abc123',
    });
  });

  it('omits authToken when no bearer header is present', async () => {
    const { app, sendMessage } = setup();

    const res = await app.request('/agent-entities/ae_1/editor-chat/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    });

    expect(res.status).toBe(200);
    expect('authToken' in sendMessage.mock.calls[0][0]).toBe(false);
  });
});
