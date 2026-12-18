import { Hono } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers, jobPrivateResponse } from './deps.js';
import type { AgentChannels } from '@runhq/server-protocol';
import { getVapiService } from '../../services/channels/index.js';
import { openAiLlmUrl } from '../../services/channels/openaiLlmToken.js';
import { resolveJobReadyTokenSecret } from '../../services/jobReadyToken.js';

export function createExternalChannelRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { channelOrchestrator, agentService, config, roleService } = deps;
  const { requireAgentPermission, requireServerPermission, requirePrivacy } = createPermissionHelpers(config, roleService);
  /** What an assistant's LLM URL token is signed with (services/channels/openaiLlmToken.ts). */
  const llmSecret = resolveJobReadyTokenSecret({ gitCredentialSecret: deps.gitCredentialSecret, serverToken: config.serverToken, staticToken: config.staticToken });
  /**
   * An agent's external channels (its messaging bridges, their history) are the agent's: reading needs view_agent,
   * starting/stopping manage_agent, and a private browser job's agent is its member's (shared: readable).
   */
  const guard = (c: any, agentId: string, need: 'read' | 'act'): Response | null => {
    const privateErr = requirePrivacy(c, agentId, need);
    if (privateErr) return jobPrivateResponse(c, privateErr);
    const denied = requireAgentPermission(c, agentId, need === 'read' ? 'view_agent' : 'manage_agent');
    return denied ? c.json({ success: false, error: denied }, 403) : null;
  };

  // Get channel configuration for an agent
  api.get('/agents/:id/channels', (c) => {
    const agentId = c.req.param('id');
    const refused = guard(c, agentId, 'read');
    if (refused) return refused;
    const statuses = channelOrchestrator.getAgentChannelStatuses(agentId);
    return c.json({ success: true, channels: statuses });
  });

  // Start channels for an agent
  api.post('/agents/:id/channels/start', async (c) => {
    const agentId = c.req.param('id');
    const refused = guard(c, agentId, 'act');
    if (refused) return refused;
    const body = await c.req.json();
    const channelConfig = body.channels as AgentChannels;

    const agent = agentService.get(agentId);
    if (!agent) {
      return c.json({ success: false, error: 'Agent not found' }, 404);
    }

    if (agent.runtime !== 'openclaw' || !agent.openclawPort) {
      return c.json({ success: false, error: 'Agent must be an OpenClaw agent with running Gateway' }, 400);
    }

    try {
      await channelOrchestrator.startAgent(
        agentId,
        channelConfig,
        agent.openclawPort
      );
      const statuses = channelOrchestrator.getAgentChannelStatuses(agentId);
      return c.json({ success: true, channels: statuses });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // Stop channels for an agent
  api.post('/agents/:id/channels/stop', async (c) => {
    const agentId = c.req.param('id');
    const refused = guard(c, agentId, 'act');
    if (refused) return refused;

    try {
      await channelOrchestrator.stopAgent(agentId);
      return c.json({ success: true });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // Get channel message history
  api.get('/agents/:id/channels/messages', (c) => {
    const agentId = c.req.param('id');
    const refused = guard(c, agentId, 'read');
    if (refused) return refused;
    const conversationId = c.req.query('conversationId');
    const limit = parseInt(c.req.query('limit') || '100', 10);

    const store = channelOrchestrator.getMessageStore();

    if (conversationId) {
      const messages = store.getConversationMessages(agentId, conversationId, limit);
      return c.json({ success: true, messages });
    } else {
      const messages = store.getAgentMessages(agentId, limit);
      return c.json({ success: true, messages });
    }
  });

  // Get channel health status
  api.get('/channels/health', (c) => {
    const health = channelOrchestrator.getHealthStatus();
    return c.json({ success: true, ...health });
  });

  // =========================================================================
  // Vapi Voice AI API (outbound calls, phone numbers, assistants)
  // =========================================================================

  const vapiService = getVapiService();

  /**
   * The workspace's telephony account (VAPI_API_KEY): calls billed to it, call records and transcripts, its
   * assistants. Manage Agents, server-wide, for all of it; `/vapi/status` says only whether it is configured.
   */
  const vapiRefused = (c: any): Response | null => {
    const denied = requireServerPermission(c, 'manage_agent');
    return denied ? c.json({ success: false, error: denied }, 403) : null;
  };

  // Make an outbound call
  api.post('/vapi/calls', async (c) => {
    const vapiNo = vapiRefused(c);
    if (vapiNo) return vapiNo;
    if (!vapiService) {
      return c.json({ success: false, error: 'Vapi not configured. Set VAPI_API_KEY.' }, 503);
    }

    try {
      const body = await c.req.json();
      const { phoneNumber, agentId, firstName, lastName, metadata } = body;

      if (!phoneNumber) {
        return c.json({ success: false, error: 'phoneNumber is required' }, 400);
      }
      if (typeof agentId === 'string' && agentId) {
        const refused = guard(c, agentId, 'act');
        if (refused) return refused;
      }

      // If agentId provided, use the agent's OpenClaw endpoint as custom LLM
      let serverUrl: string | undefined;
      if (agentId) {
        const agent = agentService.get(agentId);
        if (agent?.runtime === 'openclaw' && agent.openclawPort) {
          // Use the OpenAI-compatible endpoint for this agent
          const baseUrl = config.publicUrl || `http://localhost:${config.port}`;
          serverUrl = openAiLlmUrl(baseUrl, llmSecret, agentId) ?? undefined;
        }
      }

      const call = await vapiService.makeOutboundCall({
        phoneNumber,
        firstName,
        lastName,
        metadata: { ...metadata, agentId },
        serverUrl,
      });

      return c.json({ success: true, call });
    } catch (err) {
      console.error('[Vapi] Outbound call error:', err);
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // Get call status
  api.get('/vapi/calls/:callId', async (c) => {
    const vapiNo = vapiRefused(c);
    if (vapiNo) return vapiNo;
    if (!vapiService) {
      return c.json({ success: false, error: 'Vapi not configured' }, 503);
    }

    try {
      const callId = c.req.param('callId');
      const call = await vapiService.getCall(callId);
      return c.json({ success: true, call });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // End an active call
  api.post('/vapi/calls/:callId/end', async (c) => {
    const vapiNo = vapiRefused(c);
    if (vapiNo) return vapiNo;
    if (!vapiService) {
      return c.json({ success: false, error: 'Vapi not configured' }, 503);
    }

    try {
      const callId = c.req.param('callId');
      const call = await vapiService.endCall(callId);
      return c.json({ success: true, call });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // List phone numbers
  api.get('/vapi/phone-numbers', async (c) => {
    const vapiNo = vapiRefused(c);
    if (vapiNo) return vapiNo;
    if (!vapiService) {
      return c.json({ success: false, error: 'Vapi not configured' }, 503);
    }

    try {
      const phoneNumbers = await vapiService.listPhoneNumbers();
      return c.json({ success: true, phoneNumbers });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // List assistants
  api.get('/vapi/assistants', async (c) => {
    const vapiNo = vapiRefused(c);
    if (vapiNo) return vapiNo;
    if (!vapiService) {
      return c.json({ success: false, error: 'Vapi not configured' }, 503);
    }

    try {
      const assistants = await vapiService.listAssistants();
      return c.json({ success: true, assistants });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // Create an assistant for an agent
  api.post('/vapi/assistants', async (c) => {
    const vapiNo = vapiRefused(c);
    if (vapiNo) return vapiNo;
    if (!vapiService) {
      return c.json({ success: false, error: 'Vapi not configured' }, 503);
    }

    try {
      const body = await c.req.json();
      const { name, agentId, firstMessage, systemPrompt, voice } = body;

      if (!name || !agentId) {
        return c.json({ success: false, error: 'name and agentId are required' }, 400);
      }
      const refused = guard(c, String(agentId), 'act');
      if (refused) return refused;

      const agent = agentService.get(agentId);
      if (!agent || agent.runtime !== 'openclaw') {
        return c.json({ success: false, error: 'Agent not found or not an OpenClaw agent' }, 404);
      }

      // Build the custom LLM URL for this agent
      const serverUrl = config.publicUrl || `http://localhost:${config.port}`;
      const llmUrl = openAiLlmUrl(serverUrl, llmSecret, agentId);
      if (!llmUrl) return c.json({ success: false, error: 'This workspace has no secret to sign the assistant’s LLM URL with.' }, 503);

      const assistant = await vapiService.createAssistant({
        name,
        llmUrl,
        firstMessage,
        systemPrompt,
        voice,
      });

      return c.json({ success: true, assistant });
    } catch (err) {
      console.error('[Vapi] Create assistant error:', err);
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // Delete an assistant
  api.delete('/vapi/assistants/:assistantId', async (c) => {
    const vapiNo = vapiRefused(c);
    if (vapiNo) return vapiNo;
    if (!vapiService) {
      return c.json({ success: false, error: 'Vapi not configured' }, 503);
    }

    try {
      const assistantId = c.req.param('assistantId');
      await vapiService.deleteAssistant(assistantId);
      return c.json({ success: true });
    } catch (err) {
      return c.json({ success: false, error: String(err) }, 500);
    }
  });

  // Get Vapi configuration status
  api.get('/vapi/status', (c) => {
    return c.json({
      success: true,
      configured: !!vapiService,
      hasPhoneNumber: !!process.env.VAPI_PHONE_NUMBER_ID,
      hasDefaultAssistant: !!process.env.VAPI_ASSISTANT_ID,
    });
  });

  return api;
}
