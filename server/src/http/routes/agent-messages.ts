/**
 * Agent messages (get/add/clear), conversation compression,
 * and monitoring configuration.
 */
import { Hono } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import { resolveSenderInfo, createAgentResolver, createPermissionHelpers, jobPrivateResponse } from './deps.js';
import { editorChatMessageToConversation } from '../../services/editorChatConversation.js';
import type {
  ApiResponse,
  ChatMessage,
} from '@runhq/server-protocol';

export function createAgentMessageRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const {
    agentService,
    channelService,
    chatChannelService,
    agentRunner,
    openclawManager,
    eventBus,
    config,
    roleService,
  } = deps;

  const { requireAgentPermission, requirePrivacy } = createPermissionHelpers(config, roleService);

  const api = new Hono<{ Variables: Variables }>();

  const resolveAgentCompat = createAgentResolver(agentService, channelService);

  // =========================================================================
  // Agent Messages (Conversation Persistence)
  // =========================================================================

  // Get messages for an agent
  api.get('/agents/:id/messages', async (c) => {
    const agentId = c.req.param('id');
    const agent = resolveAgentCompat(agentId);

    if (agent) {
      const denied = requireAgentPermission(c, agent.id, 'view_agent', agent.categoryId);
      if (denied) return c.json({ success: false, error: denied }, 403);
    } else {
      // Template-editor chat: the thread is persisted as an `agent-edit`
      // chat channel (not the agent-messages table), but the client reuses
      // ToolAgentChat keyed by the channel id. Resolve it here so history
      // loads — the live path is bridged in server.ts (chat:message →
      // agent:message). Without this the editor chat shows nothing.
      const editorChannel = chatChannelService.getAgentEditChannel(agentId);
      if (editorChannel) {
        const denied = requireAgentPermission(
          c,
          editorChannel.agentEntityId ?? agentId,
          'view_agent',
        );
        if (denied) return c.json({ success: false, error: denied }, 403);

        // getMessages returns newest-first; the conversation store orders by
        // createdAt — return oldest-first for a stable, paging-safe load.
        const data = chatChannelService
          .getMessages(agentId, { limit: 500 })
          .map(editorChatMessageToConversation)
          .sort(
            (a, b) =>
              new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
          );
        const response: ApiResponse<ChatMessage[]> = { success: true, data };
        return c.json(response);
      }
    }

    // For OpenClaw agents, fetch messages from the OpenClaw gateway
    if (agent?.runtime === 'openclaw' && agent.openclawPort && openclawManager) {
      try {
        // Fetch conversations from OpenClaw gateway
        const gatewayUrl = `http://localhost:${agent.openclawPort}`;
        const conversationsRes = await fetch(`${gatewayUrl}/api/conversations`, {
          signal: AbortSignal.timeout(5000),
        });

        if (conversationsRes.ok) {
          const conversationsData = await conversationsRes.json();
          const conversations = conversationsData.conversations || [];

          // Fetch messages from all conversations (typically just one)
          const allMessages: ChatMessage[] = [];
          for (const conv of conversations) {
            const convRes = await fetch(`${gatewayUrl}/api/conversations/${conv.id}`, {
              signal: AbortSignal.timeout(5000),
            });
            if (convRes.ok) {
              const convData = await convRes.json();
              const messages = convData.messages || [];
              // Convert to ChatMessage format
              for (const msg of messages) {
                allMessages.push({
                  id: `${conv.id}_${allMessages.length}`,
                  role: msg.role === 'user' ? 'user' : 'assistant',
                  content: msg.content || '',
                  createdAt: new Date().toISOString(), // OpenClaw doesn't provide timestamps
                });
              }
            }
          }

          console.log(`[API] GET /agents/${agentId}/messages: returning ${allMessages.length} messages from OpenClaw gateway`);
          const response: ApiResponse<ChatMessage[]> = { success: true, data: allMessages };
          return c.json(response);
        }
      } catch (err) {
        console.error(`[API] Failed to fetch messages from OpenClaw gateway:`, err);
        // Fall through to local messages
      }
    }

    // For PeonBot agents or if OpenClaw fetch failed, use local database
    const messages = agentService.getMessages(agentId);
    console.log(`[API] GET /agents/${agentId}/messages: returning ${messages.length} messages`);
    const response: ApiResponse<ChatMessage[]> = { success: true, data: messages };
    return c.json(response);
  });

  // Add a message to an agent's conversation
  api.post('/agents/:id/messages', async (c) => {
    const agentId = c.req.param('id');
    const body = await c.req.json();
    const agent = resolveAgentCompat(agentId);

    if (!agent) {
      return c.json({ success: false, error: 'Agent not found' }, 404);
    }

    const denied = requireAgentPermission(c, agent.id, 'interact_agent', agent.categoryId);
    if (denied) return c.json({ success: false, error: denied }, 403);

    if (!body.role || !body.content) {
      return c.json({ success: false, error: 'Role and content are required' }, 400);
    }

    if (!['user', 'assistant', 'system'].includes(body.role)) {
      return c.json({ success: false, error: 'Invalid role' }, 400);
    }

    try {
      // For user messages, prefer authenticated user identity.
      // In authMode=none (local dev), fall back to client-provided sender identity.
      let metadata = body.metadata || {};
      if (body.role === 'user') {
        const senderInfo = resolveSenderInfo(c, body);
        if (senderInfo) {
          metadata = {
            ...metadata,
            senderId: senderInfo.senderId,
            senderName: senderInfo.senderName,
            ...(senderInfo.senderEmail ? { senderEmail: senderInfo.senderEmail } : {}),
          };
        }
      }

      const message = agentService.addMessage(agentId, body.role, body.content, metadata);
      const response: ApiResponse<ChatMessage> = { success: true, data: message };
      return c.json(response, 201);
    } catch (err) {
      if (err instanceof Error && err.message.includes('Agent not found')) {
        return c.json({ success: false, error: err.message }, 404);
      }
      throw err;
    }
  });

  // Clear an agent's conversation
  api.delete('/agents/:id/messages', (c) => {
    const agentId = c.req.param('id');
    const agent = resolveAgentCompat(agentId);
    if (!agent) {
      return c.json({ success: false, error: 'Agent not found' }, 404);
    }
    const denied = requireAgentPermission(c, agent.id, 'manage_agent', agent.categoryId);
    if (denied) return c.json({ success: false, error: denied }, 403);
    agentService.clearConversation(agentId);
    return c.json({ success: true });
  });

  // Compress an agent's conversation into context.md
  api.post('/agents/:id/compress', async (c) => {
    const agentId = c.req.param('id');
    // Rewrites the agent's memory (context.md) from its conversation: acting on it.
    const privateErr = requirePrivacy(c, agentId, 'act');
    if (privateErr) return jobPrivateResponse(c, privateErr);
    const denied = requireAgentPermission(c, agentId, 'interact_agent');
    if (denied) return c.json({ success: false, error: denied }, 403);
    const authHeader = c.req.header('Authorization');
    const authToken = authHeader?.replace('Bearer ', '');

    if (!agentRunner) {
      return c.json({ success: false, error: 'Agent runner not available' }, 500);
    }

    // If no auth token, fall back to simple clear (no AI summarization)
    if (!authToken) {
      agentRunner.clear(agentId);
      return c.json({ success: true, message: 'Conversation cleared (no AI summary - auth required for that)' });
    }

    const result = await agentRunner.compressConversation(agentId, authToken);
    if (!result.success) {
      return c.json({ success: false, error: result.error }, 400);
    }

    return c.json({ success: true });
  });

  // =========================================================================
  // Agent Monitoring Configuration
  // =========================================================================

  // Get monitoring config
  api.get('/agents/:id/monitoring', (c) => {
    const agentId = c.req.param('id');
    const agent = agentService.get(agentId);
    if (!agent) {
      return c.json({ success: false, error: 'Agent not found' }, 404);
    }
    const denied = requireAgentPermission(c, agent.id, 'view_agent', agent.categoryId);
    if (denied) return c.json({ success: false, error: denied }, 403);
    return c.json({
      success: true,
      data: {
        intervalMs: agent.monitoringIntervalMs ?? null,
        nextCheckAt: agent.nextCheckAt ?? null,
      },
    });
  });

  // Set monitoring config
  api.put('/agents/:id/monitoring', async (c) => {
    const agentId = c.req.param('id');
    const body = await c.req.json();
    const { intervalMs } = body;

    const agent = agentService.get(agentId);
    if (!agent) {
      return c.json({ success: false, error: 'Agent not found' }, 404);
    }
    const denied = requireAgentPermission(c, agent.id, 'manage_agent', agent.categoryId);
    if (denied) return c.json({ success: false, error: denied }, 403);

    const updated = agentService.update(agentId, {
      monitoringIntervalMs: intervalMs,
    });

    if (updated) {
      eventBus?.emit('agent:change',updated, 'updated');
    }

    return c.json({ success: true, data: { intervalMs } });
  });

  // Trigger monitoring now (manual trigger)
  api.post('/agents/:id/monitoring/trigger', async (c) => {
    const agentId = c.req.param('id');
    const agent = agentService.get(agentId);
    if (!agent) {
      return c.json({ success: false, error: 'Agent not found' }, 404);
    }
    const denied = requireAgentPermission(c, agent.id, 'manage_agent', agent.categoryId);
    if (denied) return c.json({ success: false, error: denied }, 403);

    // TODO: Implement manual monitoring trigger via agentRunner
    // For now, just return success
    return c.json({ success: true });
  });

  return api;
}
