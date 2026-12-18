/**
 * The Vapi routes drive the WORKSPACE's telephony account (VAPI_API_KEY): outbound calls billed to it, call records
 * with their transcripts, its assistants. That is Manage Agents, server-wide — not anything every signed-in member
 * may do (an outbound call with no agent named reached no check at all).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import type { RouteDeps, Variables } from './deps.js';

const vapi = {
  makeOutboundCall: vi.fn(async () => ({ id: 'call_1' })),
  getCall: vi.fn(async () => ({ id: 'call_1', transcript: 'private conversation' })),
  endCall: vi.fn(async () => ({ id: 'call_1' })),
  listPhoneNumbers: vi.fn(async () => []),
  listAssistants: vi.fn(async () => []),
  deleteAssistant: vi.fn(async () => undefined),
};

vi.mock('../../services/channels/index.js', () => ({ getVapiService: () => vapi }));

const { createExternalChannelRoutes } = await import('./external-channels.js');

function appFor(perms: Record<string, boolean>) {
  const deps = {
    config: { authMode: 'token', serverId: 'ws_t', port: 3001 },
    roleService: {
      resolveAgentPermissions: () => perms,
      hasAgentPermission: () => perms.manage_agent === true,
    },
    agentService: { get: () => null },
    channelOrchestrator: {},
  } as unknown as RouteDeps;
  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'u_member');
    c.set('isOwner', false);
    await next();
  });
  app.route('', createExternalChannelRoutes(deps));
  return app;
}

const json = (method: string, body?: unknown) => ({ method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

describe('/vapi/* (the workspace’s telephony account)', () => {
  beforeEach(() => Object.values(vapi).forEach((f) => f.mockClear()));

  it('refuses a member without Manage Agents, and touches nothing on the account', async () => {
    const app = appFor({ view_channel: true, send_messages: true });
    for (const [url, init] of [
      ['/vapi/calls', json('POST', { phoneNumber: '+15550100' })],
      ['/vapi/calls/call_1', json('GET')],
      ['/vapi/calls/call_1/end', json('POST')],
      ['/vapi/phone-numbers', json('GET')],
      ['/vapi/assistants', json('GET')],
      ['/vapi/assistants/asst_1', json('DELETE')],
    ] as const) {
      const res = await app.request(url, init);
      expect([url, res.status]).toEqual([url, 403]);
      expect(await res.text()).not.toContain('private conversation');
    }
    for (const f of Object.values(vapi)) expect(f).not.toHaveBeenCalled();
  });

  it('lets a member with Manage Agents use it', async () => {
    const app = appFor({ manage_agent: true });
    expect((await app.request('/vapi/calls', json('POST', { phoneNumber: '+15550100' }))).status).toBe(200);
    expect((await app.request('/vapi/calls/call_1', json('GET'))).status).toBe(200);
    expect((await app.request('/vapi/assistants/asst_1', json('DELETE'))).status).toBe(200);
    expect(vapi.makeOutboundCall).toHaveBeenCalledOnce();
  });
});
