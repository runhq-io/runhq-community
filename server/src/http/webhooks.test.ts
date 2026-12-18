/**
 * `/webhook/*` sits on the root app, outside the API's authentication: anyone on the internet reaches it. Only the
 * inbound webhook itself belongs there (it authenticates each request with the agent's own HMAC secret,
 * validation/webhook.ts). An agent's external conversations, its channels' state and its webhook addresses are the
 * agent's, read through the authenticated `/api/agents/:id/channels*` routes with view_agent — never here.
 */
import { describe, it, expect } from 'vitest';
import type { ChannelOrchestrator } from '../services/channels/ChannelOrchestrator.js';
import { createWebhookRoutes } from './webhooks.js';

const SECRET_TEXT = 'my card number is 4111 1111 1111 1111';

function fakeOrchestrator(): ChannelOrchestrator {
  const status = { type: 'webhook', enabled: true, connected: true, webhookUrl: 'https://ws.example/webhook/webhook/agent_1', error: 'Telegram token rejected' };
  const messages = [{ id: 'm1', agentId: 'agent_1', conversationId: 'conv_1', content: SECRET_TEXT, direction: 'inbound' }];
  return {
    getHealthStatus: () => ({ channels: [status], totalMessages24h: 1, errorRate24h: 1 }),
    getChannel: () => ({ getWebhookUrl: () => status.webhookUrl, handleWebhook: async () => new Response(JSON.stringify({ error: 'Invalid signature' }), { status: 401 }) }),
    getAgentChannelStatuses: () => [status],
    getMessageStore: () => ({ getConversationMessages: () => messages, getAgentMessages: () => messages }),
  } as unknown as ChannelOrchestrator;
}

describe('/webhook/* (unauthenticated)', () => {
  const app = createWebhookRoutes(fakeOrchestrator());

  it('does not hand an agent’s external conversations to anyone who asks', async () => {
    for (const url of ['/messages/agent_1', '/messages/agent_1/conv_1']) {
      const res = await app.request(url);
      expect([url, res.status]).toEqual([url, 404]);
      expect(await res.text()).not.toContain(SECRET_TEXT);
    }
  });

  it('does not publish an agent’s channel state or webhook address', async () => {
    for (const url of ['/status/agent_1', '/urls/agent_1']) {
      const res = await app.request(url);
      expect([url, res.status]).toEqual([url, 404]);
    }
    const health = await app.request('/health');
    expect(health.status).toBe(200);
    const body = await health.text();
    expect(body).not.toContain('agent_1');
    expect(body).not.toContain('Telegram token rejected');
  });

  it('still takes inbound webhooks, which authenticate themselves', async () => {
    const res = await app.request('/webhook/agent_1', { method: 'POST', body: '{}' });
    expect(res.status).toBe(401);
    expect((await app.request('/custom/agent_1', { method: 'POST', body: '{}' })).status).toBe(401);
  });
});
