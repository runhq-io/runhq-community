/**
 * Integration Tests - Full system integration tests
 *
 * Tests the complete flow:
 * 1. Server startup
 * 2. Client connection
 * 3. Authentication
 * 4. Real-time updates via WebSocket
 * 5. CRUD operations for unified Agent model
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer, Server } from 'http';
import { WebSocket } from 'ws';
import { createHttpServer } from './http/server.js';
import { createWsServer, WsServer } from './ws/server.js';
import { initDb, closeDb, getDb } from './db/index.js';
import { createAuthService } from './auth/index.js';
import { AgentService } from './services/AgentService.js';
import { ChannelService } from './services/ChannelService.js';
import { ServerSettingsService } from './services/ServerSettingsService.js';
import { ChatChannelService } from './services/ChatChannelService.js';
import { RoleService } from './services/RoleService.js';
import { ServerEventBus } from './events/ServerEventBus.js';
import type { Config } from './config.js';
import type { ServerMessage, ClientMessage, Agent, AgentGroup } from '@runhq/server-protocol';
import { unconfiguredTaskStore } from './edition/testing/testEdition.js';

// ============================================================================
// Test Utilities
// ============================================================================

function createTestConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 3001,
    host: '0.0.0.0',
    serverId: `ws_test_${Date.now()}`,
    serverName: 'Integration Test Server',
    authMode: 'none',
    staticToken: null,
    cloudApiUrl: null,
    serverToken: null,
    serverSessionPublicKey: null,
    databasePath: ':memory:',
    dataDir: './data',
    apiUrl: null,
    anthropicApiKey: null,
    version: '0.1.0',
    publicUrl: null,
    previewDomain: null,
    clientUrl: null,
    previewWidgetJsUrl: null,
    flags: { WORKFLOWS_V1: false },
    workflowsServiceAuthToken: null,
    workflowSecretsAllowlist: [],
    ...overrides,
  };
}

interface TestServer {
  httpServer: Server;
  wsServer: WsServer;
  honoApp: ReturnType<typeof createHttpServer>;
  port: number;
}

async function startTestServer(config: Config): Promise<TestServer> {
  const port = 3200 + Math.floor(Math.random() * 800);
  const startTime = new Date();
  const db = getDb();
  const channelService = new ChannelService(db);
  const agentService = new AgentService(db, channelService);

  const httpServer = createServer();

  // Create HTTP server with callbacks that broadcast to WebSocket
  const serverSettingsService = new ServerSettingsService(db);
  const chatChannelService = new ChatChannelService(db);
  const roleService = new RoleService(db);

  const eventBus = new ServerEventBus();

  // Wire up event bus subscribers for test broadcasts
  eventBus.on('agent:change', (agent, action) => {
    if (action === 'created') {
      wsServer.broadcast({ type: 'agent:created', agent }, 'agents');
    } else if (action === 'updated') {
      wsServer.broadcast({ type: 'agent:updated', agent }, 'agents');
    } else if (action === 'deleted') {
      wsServer.broadcast({ type: 'agent:deleted', agentId: agent.id }, 'agents');
    }
  });
  eventBus.on('group:change', (group, action) => {
    if (action === 'created') {
      wsServer.broadcast({ type: 'group:created', group }, 'agents');
    } else if (action === 'updated') {
      wsServer.broadcast({ type: 'group:updated', group }, 'agents');
    } else if (action === 'deleted') {
      wsServer.broadcast({ type: 'group:deleted', groupId: group.id }, 'agents');
    }
  });

  const honoApp = createHttpServer({
    canonicalTaskApi: unconfiguredTaskStore(),
    config,
    startTime,
    db,
    auth: createAuthService(config),
    channelService,
    agentService,
    serverSettingsService,
    chatChannelService,
    roleService,
    eventBus,
  });

  const wsServer = createWsServer({
    httpServer,
    agentService,
    eventBus,
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(port, () => resolve());
  });

  return { httpServer, wsServer, honoApp, port };
}

async function stopTestServer(httpServer: Server, wsServer: WsServer): Promise<void> {
  await wsServer.close();
  await new Promise<void>((resolve) => {
    httpServer.close(() => resolve());
  });
}

function createTestClient(port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${port}/ws`);
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

function waitForMessage(ws: WebSocket, timeout = 2000): Promise<ServerMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeAllListeners('message');
      reject(new Error('Timeout waiting for message'));
    }, timeout);
    const handler = (data: any) => {
      clearTimeout(timer);
      ws.off('message', handler);
      resolve(JSON.parse(data.toString()));
    };
    ws.on('message', handler);
  });
}

function waitForMessageOfType(ws: WebSocket, messageType: string, timeout = 2000): Promise<ServerMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeAllListeners('message');
      reject(new Error(`Timeout waiting for message of type ${messageType}`));
    }, timeout);
    const handler = (data: any) => {
      const message = JSON.parse(data.toString());
      if (message.type === messageType) {
        clearTimeout(timer);
        ws.off('message', handler);
        resolve(message);
      }
    };
    ws.on('message', handler);
  });
}

function sendMessage(ws: WebSocket, message: ClientMessage): void {
  ws.send(JSON.stringify(message));
}

async function authenticateClient(ws: WebSocket): Promise<void> {
  sendMessage(ws, { type: 'auth' });
  // Wait for auth result
  await new Promise(r => setTimeout(r, 100));
}

async function subscribeClient(ws: WebSocket, channels: string[]): Promise<void> {
  sendMessage(ws, { type: 'subscribe', channels: channels as any });
  // Wait for subscription to complete
  await new Promise(r => setTimeout(r, 50));
}

// ============================================================================
// Integration Tests
// ============================================================================

describe('Integration Tests', () => {
  let config: Config;
  let server: TestServer;

  beforeEach(async () => {
    config = createTestConfig();
    initDb({ path: ':memory:' });
    server = await startTestServer(config);
  });

  afterEach(async () => {
    await stopTestServer(server.httpServer, server.wsServer);
    closeDb();
  });

  describe('Full Connection Flow', () => {
    it('should connect, authenticate, and subscribe', async () => {
      // 1. Connect WebSocket
      const client = await createTestClient(server.port);
      expect(client.readyState).toBe(WebSocket.OPEN);

      // 2. Set up message collection first
      const messages: ServerMessage[] = [];
      client.on('message', (data) => {
        messages.push(JSON.parse(data.toString()));
      });

      // 3. Authenticate
      sendMessage(client, { type: 'auth' });

      // Wait for messages to arrive
      await new Promise(r => setTimeout(r, 100));

      // Check we received auth:result
      const authResult = messages.find(m => m.type === 'auth:result');
      expect(authResult).toBeDefined();
      expect((authResult as any).success).toBe(true);

      // Check we received presence update
      const presenceUpdate = messages.find(m => m.type === 'presence:update');
      expect(presenceUpdate).toBeDefined();

      // 4. Subscribe to channels
      messages.length = 0; // Clear previous messages
      sendMessage(client, { type: 'subscribe', channels: ['agents', 'messages'] });

      await new Promise(r => setTimeout(r, 100));

      const subscribed = messages.find(m => m.type === 'subscribed');
      expect(subscribed).toBeDefined();
      expect((subscribed as any).channels).toEqual(['agents', 'messages']);

      client.close();
    });
  });

  describe('Real-time Agent Updates', () => {
    it('should receive agent:created event when agent is created via HTTP', async () => {
      // Connect and subscribe client
      const client = await createTestClient(server.port);
      await authenticateClient(client);
      await subscribeClient(client, ['agents']);

      // Set up listener for agent:created BEFORE making the HTTP request
      const agentCreatedPromise = waitForMessageOfType(client, 'agent:created');

      // Create agent via Hono test client
      const res = await server.honoApp.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Integration Test Agent', serverId: config.serverId }),
      });
      expect(res.status).toBe(201);

      // Wait for WebSocket event
      const agentEvent = await agentCreatedPromise;
      expect(agentEvent.type).toBe('agent:created');
      expect((agentEvent as any).agent.name).toBe('Integration Test Agent');

      client.close();
    });

    it('should receive agent:updated event when agent is updated via HTTP', async () => {
      // Create agent first
      const createRes = await server.honoApp.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Agent to Update', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as Agent;

      // Connect and subscribe client
      const client = await createTestClient(server.port);
      await authenticateClient(client);
      await subscribeClient(client, ['agents']);

      // Set up listener for agent:updated
      const agentUpdatedPromise = waitForMessageOfType(client, 'agent:updated');

      // Update agent via HTTP
      await server.honoApp.request(`/api/agents/${created.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'working' }),
      });

      // Wait for WebSocket event
      const agentEvent = await agentUpdatedPromise;
      expect(agentEvent.type).toBe('agent:updated');
      expect((agentEvent as any).agent.status).toBe('working');

      client.close();
    });

    it('should receive agent:deleted event when agent is deleted via HTTP', async () => {
      // Create agent first
      const createRes = await server.honoApp.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Agent to Delete', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as Agent;

      // Connect and subscribe client
      const client = await createTestClient(server.port);
      await authenticateClient(client);
      await subscribeClient(client, ['agents']);

      // Set up listener for agent:deleted
      const agentDeletedPromise = waitForMessageOfType(client, 'agent:deleted');

      // Delete agent via HTTP
      await server.honoApp.request(`/api/agents/${created.id}`, {
        method: 'DELETE',
      });

      // Wait for WebSocket event
      const agentEvent = await agentDeletedPromise;
      expect(agentEvent.type).toBe('agent:deleted');
      expect((agentEvent as any).agentId).toBe(created.id);

      client.close();
    });
  });

  describe('Agent Lifecycle Operations', () => {
    it('should start an agent via HTTP and receive update', async () => {
      // Create agent first
      const createRes = await server.honoApp.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Agent to Start', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as Agent;
      expect(created.status).toBe('idle');

      // Connect and subscribe client
      const client = await createTestClient(server.port);
      await authenticateClient(client);
      await subscribeClient(client, ['agents']);

      // Set up listener for agent:updated
      const agentUpdatedPromise = waitForMessageOfType(client, 'agent:updated');

      // Start agent via HTTP
      const startRes = await server.honoApp.request(`/api/agents/${created.id}/start`, {
        method: 'POST',
      });
      expect(startRes.status).toBe(200);

      // Wait for WebSocket event
      const agentEvent = await agentUpdatedPromise;
      expect(agentEvent.type).toBe('agent:updated');
      expect((agentEvent as any).agent.status).toBe('idle');

      client.close();
    });

    it('should stop an agent via HTTP and receive update', async () => {
      // Create and start agent
      const createRes = await server.honoApp.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Agent to Stop', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as Agent;
      await server.honoApp.request(`/api/agents/${created.id}/start`, { method: 'POST' });

      // Connect and subscribe client
      const client = await createTestClient(server.port);
      await authenticateClient(client);
      await subscribeClient(client, ['agents']);

      // Set up listener for agent:updated
      const agentUpdatedPromise = waitForMessageOfType(client, 'agent:updated');

      // Stop agent via HTTP
      await server.honoApp.request(`/api/agents/${created.id}/stop`, { method: 'POST' });

      // Wait for WebSocket event
      const agentEvent = await agentUpdatedPromise;
      expect(agentEvent.type).toBe('agent:updated');
      expect((agentEvent as any).agent.status).toBe('idle');

      client.close();
    });

    it('should report unsupported pause endpoint and allow resume', async () => {
      // Create and start agent
      const createRes = await server.honoApp.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Agent to Pause', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as Agent;
      await server.honoApp.request(`/api/agents/${created.id}/start`, { method: 'POST' });

      // Pause
      const pauseRes = await server.honoApp.request(`/api/agents/${created.id}/pause`, { method: 'POST' });
      expect(pauseRes.status).toBe(404);

      // Resume
      const resumeRes = await server.honoApp.request(`/api/agents/${created.id}/resume`, { method: 'POST' });
      expect(resumeRes.status).toBe(200);
      const resumed = (await resumeRes.json()).data as Agent;
      expect(resumed.status).toBe('idle');
    });

    it('should heartbeat an agent via HTTP', async () => {
      // Create agent
      const createRes = await server.honoApp.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Agent to Heartbeat', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as Agent;
      expect(created.lastSeen).toBeNull();

      // Heartbeat
      const heartbeatRes = await server.honoApp.request(`/api/agents/${created.id}/heartbeat`, { method: 'POST' });
      expect(heartbeatRes.status).toBe(200);
      const updated = (await heartbeatRes.json()).data as Agent;
      expect(updated.lastSeen).not.toBeNull();
    });
  });

  describe('Agent Groups', () => {
    it('should create a group via HTTP and receive event', async () => {
      // Connect and subscribe client
      const client = await createTestClient(server.port);
      await authenticateClient(client);
      await subscribeClient(client, ['agents']);

      // Set up listener for group:created
      const groupCreatedPromise = waitForMessageOfType(client, 'group:created');

      // Create group via HTTP
      const res = await server.honoApp.request('/api/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test Group', serverId: config.serverId }),
      });
      expect(res.status).toBe(201);

      // Wait for WebSocket event
      const groupEvent = await groupCreatedPromise;
      expect(groupEvent.type).toBe('group:created');
      expect((groupEvent as any).group.name).toBe('Test Group');

      client.close();
    });

    it('should delete a group via HTTP and receive event', async () => {
      // Create group first
      const createRes = await server.honoApp.request('/api/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Group to Delete', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as AgentGroup;

      // Connect and subscribe client
      const client = await createTestClient(server.port);
      await authenticateClient(client);
      await subscribeClient(client, ['agents']);

      // Set up listener for group:deleted
      const groupDeletedPromise = waitForMessageOfType(client, 'group:deleted');

      // Delete group via HTTP
      await server.honoApp.request(`/api/groups/${created.id}`, { method: 'DELETE' });

      // Wait for WebSocket event
      const groupEvent = await groupDeletedPromise;
      expect(groupEvent.type).toBe('group:deleted');
      expect((groupEvent as any).groupId).toBe(created.id);

      client.close();
    });
  });

  describe('Multiple Clients', () => {
    it('should broadcast updates to all subscribed clients', async () => {
      // Connect two clients
      const client1 = await createTestClient(server.port);
      const client2 = await createTestClient(server.port);

      // Authenticate both
      await authenticateClient(client1);
      await authenticateClient(client2);

      // Subscribe both to agents
      await subscribeClient(client1, ['agents']);
      await subscribeClient(client2, ['agents']);

      // Set up listeners for both
      const client1Promise = waitForMessageOfType(client1, 'agent:created');
      const client2Promise = waitForMessageOfType(client2, 'agent:created');

      // Create agent via HTTP
      await server.honoApp.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Broadcast Test Agent', serverId: config.serverId }),
      });

      // Both clients should receive the event
      const [event1, event2] = await Promise.all([client1Promise, client2Promise]);

      expect(event1.type).toBe('agent:created');
      expect(event2.type).toBe('agent:created');
      expect((event1 as any).agent.name).toBe('Broadcast Test Agent');
      expect((event2 as any).agent.name).toBe('Broadcast Test Agent');

      client1.close();
      client2.close();
    });

    it('should only send updates to subscribed clients', async () => {
      // Connect two clients
      const client1 = await createTestClient(server.port);
      const client2 = await createTestClient(server.port);

      // Authenticate both
      await authenticateClient(client1);
      await authenticateClient(client2);

      // Only client1 subscribes to agents
      await subscribeClient(client1, ['agents']);
      // client2 subscribes to messages instead
      await subscribeClient(client2, ['messages']);

      // Set up listener for client1
      const client1Promise = waitForMessageOfType(client1, 'agent:created');

      // Create agent via HTTP
      await server.honoApp.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Targeted Agent', serverId: config.serverId }),
      });

      // client1 should receive the event
      const event1 = await client1Promise;
      expect(event1.type).toBe('agent:created');

      // client2 should NOT receive (check with short timeout)
      const client2Received = await Promise.race([
        waitForMessage(client2, 200).then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 200)),
      ]).catch(() => false);

      expect(client2Received).toBe(false);

      client1.close();
      client2.close();
    });
  });

  describe('Token Authentication Mode', () => {
    it('should reject HTTP requests without token', async () => {
      // Restart server with token auth
      await stopTestServer(server.httpServer, server.wsServer);
      closeDb();

      config = createTestConfig({ authMode: 'token', staticToken: 'test-secret-token' });
      initDb({ path: ':memory:' });
      server = await startTestServer(config);

      // Try to access without token
      const res = await server.honoApp.request('/api/agents');
      expect(res.status).toBe(401);
    });

    it('should accept HTTP requests with valid token', async () => {
      // Restart server with token auth
      await stopTestServer(server.httpServer, server.wsServer);
      closeDb();

      config = createTestConfig({ authMode: 'token', staticToken: 'test-secret-token' });
      initDb({ path: ':memory:' });
      server = await startTestServer(config);

      // Access with valid token
      const res = await server.honoApp.request('/api/agents', {
        headers: { Authorization: 'Bearer test-secret-token' },
      });
      expect(res.status).toBe(200);
    });
  });

  describe('Health Check', () => {
    it('should return health status via HTTP', async () => {
      const res = await server.honoApp.request('/health');
      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body.status).toBe('ok');
      expect(body.version).toBeDefined();
    });

    it('should return server info via HTTP', async () => {
      const res = await server.honoApp.request('/info');
      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body.serverId).toBe(config.serverId);
      expect(body.serverId).toBe(config.serverId);
    });
  });

  describe('Ping/Pong Keepalive', () => {
    it('should respond to ping messages', async () => {
      const client = await createTestClient(server.port);

      sendMessage(client, { type: 'ping' });
      const pong = await waitForMessage(client);

      expect(pong.type).toBe('pong');

      client.close();
    });
  });

  describe('Error Handling', () => {
    it('should handle agent creation in none auth mode', async () => {
      // Note: In 'none' auth mode, requests are allowed
      // This test verifies the API still works
      const res = await server.honoApp.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Unauthenticated Agent', serverId: config.serverId }),
      });
      expect(res.status).toBe(201);
    });

    it('should return 404 for non-existent agent', async () => {
      const res = await server.honoApp.request('/api/agents/nonexistent');
      expect(res.status).toBe(404);
    });

    it('should return 400 for invalid agent creation', async () => {
      const res = await server.honoApp.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}), // Missing required fields
      });
      expect(res.status).toBe(400);
    });
  });
});
