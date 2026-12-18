import { Hono } from 'hono';
import type { ChannelOrchestrator } from '../services/channels/ChannelOrchestrator.js';

/**
 * Create webhook routes for external messaging channels.
 *
 * Mounted on the root app, OUTSIDE the API's authentication: everything here is reachable by anyone. So only the
 * inbound webhooks live here (each request authenticated by the agent's own HMAC secret, validation/webhook.ts) and a
 * bare liveness probe. An agent's channel state, webhook address and external conversations are the agent's: read
 * them through `/api/agents/:id/channels`, `/api/agents/:id/channels/messages` and `/api/channels/health`
 * (http/routes/external-channels.ts, view_agent).
 */
export function createWebhookRoutes(orchestrator: ChannelOrchestrator): Hono {
  const app = new Hono();

  // Liveness only: the channels' statuses (agent ids, webhook URLs, errors) are the authenticated /api/channels/health.
  app.get('/health', (c) => c.json({ ok: true }));

  // Generic webhook
  app.post('/custom/:agentId/:machineId?', async (c) => {
    const agentId = c.req.param('agentId');
    const machineId = c.req.param('machineId');

    const expectedMachineId = process.env.FLY_MACHINE_ID;
    if (machineId && expectedMachineId && machineId !== expectedMachineId) {
      return c.json({ error: 'Wrong instance' }, 421);
    }

    const channel = orchestrator.getChannel(agentId, 'webhook');
    if (!channel) {
      return c.json({ error: 'Webhook channel not configured' }, 404);
    }

    return channel.handleWebhook(c.req.raw);
  });

  // Alternative path for webhook channel
  app.post('/webhook/:agentId/:machineId?', async (c) => {
    const agentId = c.req.param('agentId');
    const channel = orchestrator.getChannel(agentId, 'webhook');
    if (!channel) {
      return c.json({ error: 'Webhook channel not configured' }, 404);
    }
    return channel.handleWebhook(c.req.raw);
  });

  return app;
}
