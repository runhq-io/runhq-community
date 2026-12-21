import { jobClaudeSessionId } from '../services/claudeSessions/jobSession.js';
import { JobActivityMonitor } from '../services/JobActivityMonitor.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createServer, Server } from 'http';
import { WebSocket } from 'ws';
import { EventEmitter } from 'node:events';
import { createWsServer, WsServer } from './server.js';
import { AgentService } from '../services/AgentService.js';
import { ChannelService } from '../services/ChannelService.js';
import { initDb, closeDb, getDb } from '../db/index.js';
import type { ServerMessage, ClientMessage } from '@runhq/server-protocol';

function createTestHttpServer(): Server {
  return createServer();
}

async function startServer(server: Server, port: number): Promise<void> {
  return new Promise((resolve) => {
    server.listen(port, () => resolve());
  });
}

async function stopServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

function createTestClient(port: number, host?: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://localhost:${port}/ws`, {
      headers: host ? { host } : undefined,
      handshakeTimeout: 1000,
    });
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

function waitForMessage(ws: WebSocket, timeout = 1000): Promise<ServerMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Timeout waiting for message')), timeout);
    ws.once('message', (data) => {
      clearTimeout(timer);
      resolve(JSON.parse(data.toString()));
    });
  });
}

function collectMessages(ws: WebSocket, count: number, timeout = 1000): Promise<ServerMessage[]> {
  return new Promise((resolve, reject) => {
    const messages: ServerMessage[] = [];
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${count} messages, got ${messages.length}`)), timeout);

    const handler = (data: any) => {
      messages.push(JSON.parse(data.toString()));
      if (messages.length >= count) {
        clearTimeout(timer);
        ws.off('message', handler);
        resolve(messages);
      }
    };

    ws.on('message', handler);
  });
}

function sendMessage(ws: WebSocket, message: ClientMessage): void {
  ws.send(JSON.stringify(message));
}

describe('WebSocket Server', () => {
  let httpServer: Server;
  let wsServer: WsServer;
  let port: number;
  let agentService: AgentService;

  beforeEach(async () => {
    port = 3100 + Math.floor(Math.random() * 900);
    httpServer = createTestHttpServer();
    await startServer(httpServer, port);

    // Initialize in-memory database for tests
    initDb({ path: ':memory:' });
    const channelService = new ChannelService(getDb());
    agentService = new AgentService(getDb(), channelService);
  });

  afterEach(async () => {
    if (wsServer) {
      await wsServer.close();
    }
    await stopServer(httpServer);
    closeDb();
  });

  describe('Connection handling', () => {
    it('should accept client connections', async () => {
      wsServer = createWsServer({ httpServer, agentService });

      const client = await createTestClient(port);
      expect(client.readyState).toBe(WebSocket.OPEN);
      expect(wsServer.clients.size).toBe(1);

      client.close();
    });

    it('accepts the BYOD workspace socket on the preview domain', async () => {
      wsServer = createWsServer({ httpServer, agentService, previewDomain: 'preview.example.com' });

      const client = await createTestClient(port, 'srv-0123456789abcd.preview.example.com');
      try {
        sendMessage(client, { type: 'auth' });
        expect(await waitForMessage(client)).toMatchObject({ type: 'auth:result', success: true });
      } finally {
        client.close();
      }
    });

    it('leaves port preview sockets to the preview proxy', async () => {
      httpServer.on('upgrade', (_req, socket) => {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      });
      wsServer = createWsServer({ httpServer, agentService, previewDomain: 'preview.example.com' });

      await expect(createTestClient(port, '3000-0123456789abcd.preview.example.com'))
        .rejects.toThrow('Unexpected server response: 403');
      expect(wsServer.clients.size).toBe(0);
    });

    it('should track multiple clients', async () => {
      wsServer = createWsServer({ httpServer, agentService });

      const client1 = await createTestClient(port);
      const client2 = await createTestClient(port);

      expect(wsServer.clients.size).toBe(2);

      client1.close();
      client2.close();
    });

    it('should remove client on disconnect', async () => {
      wsServer = createWsServer({ httpServer, agentService });

      const client = await createTestClient(port);
      expect(wsServer.clients.size).toBe(1);

      client.close();

      await new Promise((r) => setTimeout(r, 50));
      expect(wsServer.clients.size).toBe(0);
    });
  });

  describe('Authentication', () => {
    it('should auto-authenticate when no auth handler', async () => {
      wsServer = createWsServer({ httpServer, agentService });

      const client = await createTestClient(port);
      sendMessage(client, { type: 'auth' });

      const response = await waitForMessage(client);

      expect(response.type).toBe('auth:result');
      expect((response as any).success).toBe(true);
      expect((response as any).userId).toBe('anonymous');

      client.close();
    });

    it('should use custom auth handler when provided', async () => {
      wsServer = createWsServer({
        httpServer,
        agentService,
        onAuthenticate: async (token) => {
          if (token === 'valid-token') {
            return { success: true, userId: 'user_123' };
          }
          return { success: false, error: 'Invalid token' };
        },
      });

      const client = await createTestClient(port);
      sendMessage(client, { type: 'auth', token: 'valid-token' });

      const response = await waitForMessage(client);

      expect(response.type).toBe('auth:result');
      expect((response as any).success).toBe(true);
      expect((response as any).userId).toBe('user_123');

      client.close();
    });

    it('should reject invalid token', async () => {
      wsServer = createWsServer({
        httpServer,
        agentService,
        onAuthenticate: async (token) => {
          if (token === 'valid-token') {
            return { success: true, userId: 'user_123' };
          }
          return { success: false, error: 'Invalid token' };
        },
      });

      const client = await createTestClient(port);
      sendMessage(client, { type: 'auth', token: 'bad-token' });

      const response = await waitForMessage(client);

      expect(response.type).toBe('auth:result');
      expect((response as any).success).toBe(false);
      expect((response as any).error).toBe('Invalid token');

      client.close();
    });
  });

  describe('Subscriptions', () => {
    it('should subscribe to channels after auth', async () => {
      wsServer = createWsServer({ httpServer, agentService });

      const client = await createTestClient(port);

      // Authenticate first
      sendMessage(client, { type: 'auth' });
      // Collect auth result and presence update
      const authMsgs = await collectMessages(client, 2);
      expect(authMsgs.some(m => m.type === 'auth:result')).toBe(true);

      // Subscribe
      sendMessage(client, { type: 'subscribe', channels: ['agents', 'messages'] });
      const response = await waitForMessage(client);

      expect(response.type).toBe('subscribed');
      expect((response as any).channels).toEqual(['agents', 'messages']);

      client.close();
    });

    it('should reject subscription without auth', async () => {
      wsServer = createWsServer({ httpServer, agentService });

      const client = await createTestClient(port);
      sendMessage(client, { type: 'subscribe', channels: ['agents'] });

      const response = await waitForMessage(client);

      expect(response.type).toBe('error');
      expect((response as any).code).toBe('NOT_AUTHENTICATED');

      client.close();
    });

    it('should unsubscribe from channels', async () => {
      wsServer = createWsServer({ httpServer, agentService });

      const client = await createTestClient(port);

      // Authenticate
      sendMessage(client, { type: 'auth' });
      await collectMessages(client, 2);

      // Subscribe
      sendMessage(client, { type: 'subscribe', channels: ['agents', 'messages'] });
      await waitForMessage(client);

      // Unsubscribe
      sendMessage(client, { type: 'unsubscribe', channels: ['agents'] });
      const response = await waitForMessage(client);

      expect(response.type).toBe('unsubscribed');
      expect((response as any).channels).toEqual(['agents']);

      client.close();
    });
  });

  describe('Ping/Pong', () => {
    it('should respond to ping with pong', async () => {
      wsServer = createWsServer({ httpServer, agentService });

      const client = await createTestClient(port);
      sendMessage(client, { type: 'ping' });

      const response = await waitForMessage(client);

      expect(response.type).toBe('pong');

      client.close();
    });
  });

  describe('Broadcasting', () => {
    it('should broadcast to authenticated clients', async () => {
      wsServer = createWsServer({ httpServer, agentService });

      const client1 = await createTestClient(port);
      const client2 = await createTestClient(port);

      // Authenticate both and drain initial messages
      sendMessage(client1, { type: 'auth' });
      sendMessage(client2, { type: 'auth' });

      // Wait for all clients to be authenticated
      await new Promise(r => setTimeout(r, 100));

      // Set up listeners before broadcast
      const msg1Promise = waitForMessage(client1);
      const msg2Promise = waitForMessage(client2);

      // Broadcast a message
      wsServer.broadcast({ type: 'agent:created', agent: { id: 'test' } as any });

      const [msg1, msg2] = await Promise.all([msg1Promise, msg2Promise]);

      expect(msg1.type).toBe('agent:created');
      expect(msg2.type).toBe('agent:created');

      client1.close();
      client2.close();
    });

    it('should not broadcast to unauthenticated clients', async () => {
      wsServer = createWsServer({ httpServer, agentService });

      const client = await createTestClient(port);
      // Don't authenticate

      // Broadcast a message
      wsServer.broadcast({ type: 'agent:created', agent: { id: 'test' } as any });

      // Client should not receive the message
      const received = await Promise.race([
        waitForMessage(client, 200).then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 200)),
      ]).catch(() => false);

      expect(received).toBe(false);

      client.close();
    });

    it('should broadcast to channel subscribers only', async () => {
      wsServer = createWsServer({ httpServer, agentService });

      const client1 = await createTestClient(port);
      const client2 = await createTestClient(port);

      // Authenticate both
      sendMessage(client1, { type: 'auth' });
      sendMessage(client2, { type: 'auth' });
      await new Promise(r => setTimeout(r, 100));

      // Only client1 subscribes to agents
      sendMessage(client1, { type: 'subscribe', channels: ['agents'] });
      await waitForMessage(client1);

      // Set up listener for client1
      const msg1Promise = waitForMessage(client1);

      // Broadcast to agents channel
      wsServer.broadcast({ type: 'agent:created', agent: { id: 'test' } as any }, 'agents');

      // client1 should receive
      const msg1 = await msg1Promise;
      expect(msg1.type).toBe('agent:created');

      // client2 should not receive (not subscribed)
      const client2Received = await Promise.race([
        waitForMessage(client2, 100).then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), 100)),
      ]).catch(() => false);

      expect(client2Received).toBe(false);

      client1.close();
      client2.close();
    });
  });

  describe('Error handling', () => {
    it('should handle invalid JSON', async () => {
      wsServer = createWsServer({ httpServer, agentService });

      const client = await createTestClient(port);
      client.send('not valid json');

      const response = await waitForMessage(client);

      expect(response.type).toBe('error');
      expect((response as any).code).toBe('INVALID_JSON');

      client.close();
    });

    it('should handle unknown message types', async () => {
      wsServer = createWsServer({ httpServer, agentService });

      const client = await createTestClient(port);
      client.send(JSON.stringify({ type: 'unknown_type' }));

      const response = await waitForMessage(client);

      expect(response.type).toBe('error');
      expect((response as any).code).toBe('UNKNOWN_TYPE');

      client.close();
    });
  });

  describe('Double auth:result bug', () => {
    // Bug: When a client connects with a token in the URL (auto-auth) AND also sends
    // an auth message, the server sends TWO auth:result messages. This causes the client
    // to process authentication twice, with the second one potentially having a different
    // serverId (null), leading to duplicate agent fetches and duplicate response listeners.
    //
    // User evidence from console logs:
    //   [WebSocket] Authenticated, serverId: ws_xxx  -- first auth (correct)
    //   [Layout] Connected - fetching agents...          -- Layout fires
    //   [WebSocket] Authenticated, serverId: null     -- SECOND auth (null!)
    //   [Layout] Connected - fetching agents...          -- Layout fires AGAIN (duplicate!)

    function createTestClientWithToken(port: number, token: string): Promise<WebSocket> {
      return new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://localhost:${port}/ws?token=${encodeURIComponent(token)}`);
        ws.on('open', () => resolve(ws));
        ws.on('error', reject);
      });
    }

    it('should send only ONE auth:result when token is in URL and client also sends auth message', async () => {
      const TEST_SERVER_ID = 'ws_test_123';

      wsServer = createWsServer({
        httpServer,
        agentService,
        onAuthenticate: async (token) => {
          if (token === 'valid-token') {
            return { success: true, userId: 'user_123', serverId: TEST_SERVER_ID };
          }
          return { success: false, error: 'Invalid token' };
        },
      });

      // IMPORTANT: Attach message listener BEFORE connection completes so we capture
      // the auto-auth auth:result that arrives immediately on connection.
      // The previous version of this test attached the listener AFTER createTestClientWithToken
      // resolved, which missed the first auth:result and only saw the second one.
      const messages: ServerMessage[] = [];
      const client = await new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`ws://localhost:${port}/ws?token=${encodeURIComponent('valid-token')}`);
        // Attach message listener immediately, before 'open' fires
        ws.on('message', (data: any) => {
          messages.push(JSON.parse(data.toString()));
        });
        ws.on('open', () => {
          // Client also sends auth message (this is what serverApi.ts does in ws.onopen)
          ws.send(JSON.stringify({ type: 'auth', token: 'valid-token' }));
          resolve(ws);
        });
        ws.on('error', reject);
      });

      // Wait for all messages to arrive
      await new Promise<void>((resolve) => setTimeout(resolve, 500));

      const authResults = messages.filter(m => m.type === 'auth:result');

      // BUG: This should be 1 but is currently 2 because both auto-auth (URL token)
      // and manual auth (message) each send their own auth:result.
      // The client processes each auth:result in handleMessage, causing:
      //   1st: sets _serverId correctly
      //   2nd: sets _serverId again (redundant or with null if auth mode differs)
      // Each auth:result also triggers the connectionStore's onAuthResult listener,
      // which can cause duplicate Layout re-renders and duplicate agent fetches.
      expect(authResults).toHaveLength(1);

      // The single auth:result should have the correct serverId
      expect((authResults[0] as any).success).toBe(true);
      expect((authResults[0] as any).serverId).toBe(TEST_SERVER_ID);

      client.close();
    });

    it('should not overwrite serverId with null on second auth:result', async () => {
      // This test simulates the exact client-side effect of the double auth bug.
      // The client's handleMessage sets _serverId from each auth:result message.
      // If two auth:results arrive and the second lacks serverId, it overwrites
      // the correct value with null.

      const TEST_SERVER_ID = 'ws_test_456';

      wsServer = createWsServer({
        httpServer,
        agentService,
        onAuthenticate: async (token) => {
          if (token === 'valid-token') {
            return { success: true, userId: 'user_123', serverId: TEST_SERVER_ID };
          }
          return { success: false, error: 'Invalid token' };
        },
      });

      // IMPORTANT: Attach message listener BEFORE connection to capture ALL messages.
      const messages: ServerMessage[] = [];
      const client = await new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`ws://localhost:${port}/ws?token=${encodeURIComponent('valid-token')}`);
        ws.on('message', (data: any) => {
          messages.push(JSON.parse(data.toString()));
        });
        ws.on('open', () => {
          // Mimic serverApi.ts: send auth message in onopen
          ws.send(JSON.stringify({ type: 'auth', token: 'valid-token' }));
          resolve(ws);
        });
        ws.on('error', reject);
      });

      // Wait for all messages
      await new Promise<void>((resolve) => setTimeout(resolve, 500));

      const authResults = messages.filter(m => m.type === 'auth:result');

      // Every auth:result message MUST have the correct serverId.
      // Even if there are multiple (which is the bug), none should have null serverId.
      for (const result of authResults) {
        const r = result as any;
        if (r.success) {
          expect(r.serverId).toBe(TEST_SERVER_ID);
        }
      }

      client.close();
    });

    it('should send one auth:result when client mimics serverApi.ts after URL-token auth', async () => {
      // When a client connects with ?token=xxx AND sends { type: 'auth', token: 'xxx' }
      // in onopen (which is what serverApi.ts does), the server must not emit a
      // second auth result for the already-authenticated socket.

      const TEST_SERVER_ID = 'ws_test_789';

      wsServer = createWsServer({
        httpServer,
        agentService,
        onAuthenticate: async (token) => {
          if (token === 'valid-token') {
            return { success: true, userId: 'user_123', serverId: TEST_SERVER_ID };
          }
          return { success: false, error: 'Invalid token' };
        },
      });

      const messages: ServerMessage[] = [];
      const client = await new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`ws://localhost:${port}/ws?token=${encodeURIComponent('valid-token')}`);
        ws.on('message', (data: any) => {
          messages.push(JSON.parse(data.toString()));
        });
        ws.on('open', () => {
          // This is exactly what serverApi.ts line 158 does:
          //   this.ws?.send(JSON.stringify({ type: 'auth', token: token || undefined }));
          ws.send(JSON.stringify({ type: 'auth', token: 'valid-token' }));
          resolve(ws);
        });
        ws.on('error', reject);
      });

      await new Promise<void>((resolve) => setTimeout(resolve, 500));

      const authResults = messages.filter(m => m.type === 'auth:result');
      const presenceUpdates = messages.filter(m => m.type === 'presence:update');

      expect(authResults).toHaveLength(1);
      expect(presenceUpdates).toHaveLength(1);

      expect((authResults[0] as any).success).toBe(true);

      expect(messages).toHaveLength(2);

      client.close();
    });

    it('should demonstrate serverId null on second auth:result in NoAuth mode', async () => {
      // In NoAuth mode (local dev), the auto-auth from URL token does NOT include
      // serverId. When the client's handleMessage processes this, it sets
      // _serverId = message.serverId || null = null, overwriting any
      // previously set serverId.
      //
      // This matches the user's logs:
      //   [WebSocket] Authenticated, serverId: ws_xxx  -- set by connect() after auth
      //   [WebSocket] Authenticated, serverId: null     -- overwritten by NoAuth result

      wsServer = createWsServer({
        httpServer,
        agentService,
        // No onAuthenticate = NoAuth mode (like local dev)
      });

      const messages: ServerMessage[] = [];
      const client = await new Promise<WebSocket>((resolve, reject) => {
        // In NoAuth mode, the server still checks for token in URL.
        // But since onAuthenticate is not set, auto-auth from URL does NOT happen.
        // Instead, the client sends auth in onopen.
        const ws = new WebSocket(`ws://localhost:${port}/ws`);
        ws.on('message', (data: any) => {
          messages.push(JSON.parse(data.toString()));
        });
        ws.on('open', () => {
          ws.send(JSON.stringify({ type: 'auth' }));
          resolve(ws);
        });
        ws.on('error', reject);
      });

      await new Promise<void>((resolve) => setTimeout(resolve, 500));

      const authResults = messages.filter(m => m.type === 'auth:result');

      // In NoAuth mode without a token in URL, only 1 auth:result is sent
      // (because auto-auth only triggers when token is present AND onAuthenticate is set)
      expect(authResults).toHaveLength(1);
      expect((authResults[0] as any).success).toBe(true);
      // NoAuth returns userId 'anonymous' but NO serverId
      expect((authResults[0] as any).userId).toBe('anonymous');
      expect((authResults[0] as any).serverId).toBeUndefined();

      client.close();
    });
  });

  describe('deploy:update delivery', () => {
    async function connectAuthedClient(): Promise<WebSocket> {
      const client = await createTestClient(port);
      sendMessage(client, { type: 'auth' });
      await collectMessages(client, 2); // auth:result + presence:update
      return client;
    }

    it('does NOT deliver deploy:update to a client subscribed only to the legacy set', async () => {
      wsServer = createWsServer({ httpServer, agentService });

      const client = await connectAuthedClient();
      sendMessage(client, { type: 'subscribe', channels: ['agents', 'chat', 'todos', 'jobs'] });
      await waitForMessage(client); // 'subscribed'

      const received: ServerMessage[] = [];
      client.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'deploy:update') received.push(msg);
      });

      wsServer.broadcast({ type: 'deploy:update', projectId: 'p1', record: { id: 'd1' } } as any, 'projects');
      await new Promise((r) => setTimeout(r, 50));

      expect(received).toHaveLength(0); // proves the drop

      client.close();
    });

    it('delivers deploy:update once the client also subscribes to "projects"', async () => {
      wsServer = createWsServer({ httpServer, agentService });

      const client = await connectAuthedClient();
      sendMessage(client, { type: 'subscribe', channels: ['agents', 'chat', 'todos', 'jobs', 'projects'] });
      await waitForMessage(client); // 'subscribed'

      const received: ServerMessage[] = [];
      client.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'deploy:update') received.push(msg);
      });

      wsServer.broadcast({ type: 'deploy:update', projectId: 'p1', record: { id: 'd1' } } as any, 'projects');
      await new Promise((r) => setTimeout(r, 50));

      expect(received).toHaveLength(1);

      client.close();
    });

    it('gates deploy:update on manage_project — only permitted clients receive it even when both are subscribed to "projects"', async () => {
      // Deploy records carry commands/logs/branches, gated on manage_project by
      // the HTTP /deploy/history route. Everyone now auto-subscribes to
      // 'projects', so the channel filter alone (exercised above under
      // authMode 'none', where checkServerPermission short-circuits to true)
      // is not sufficient — we need a real permission check. Build a server
      // with authMode 'token' + a roleService stub so resolveAgentPermissions
      // actually gets consulted.
      const roleService = {
        resolveAgentPermissions: (
          _serverId: string,
          userId: string,
          _agentId: string,
          _categoryId?: string | null,
          isOwner?: boolean,
        ) => {
          if (isOwner) return { manage_project: true };
          return { manage_project: userId === 'permitted_user' };
        },
      } as unknown as import('../services/RoleService.js').RoleService;

      wsServer = createWsServer({
        httpServer,
        agentService,
        authMode: 'token',
        serverId: 'srv_1',
        roleService,
        onAuthenticate: async (token) => {
          if (token === 'permitted') return { success: true, userId: 'permitted_user' };
          if (token === 'blocked') return { success: true, userId: 'blocked_user' };
          return { success: false, error: 'Invalid token' };
        },
      });

      async function connectAndSubscribe(token: string): Promise<WebSocket> {
        const client = await createTestClient(port);
        sendMessage(client, { type: 'auth', token });
        await collectMessages(client, 2); // auth:result + presence:update
        sendMessage(client, { type: 'subscribe', channels: ['projects'] });
        await waitForMessage(client); // 'subscribed'
        return client;
      }

      const permittedClient = await connectAndSubscribe('permitted');
      const blockedClient = await connectAndSubscribe('blocked');

      const permittedReceived: ServerMessage[] = [];
      const blockedReceived: ServerMessage[] = [];
      permittedClient.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'deploy:update') permittedReceived.push(msg);
      });
      blockedClient.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'deploy:update') blockedReceived.push(msg);
      });

      wsServer.broadcastToPermitted(
        { type: 'deploy:update', projectId: 'p1', record: { id: 'd1', logTail: 'secret log output' } } as any,
        'manage_project',
        'projects',
      );
      await new Promise((r) => setTimeout(r, 50));

      expect(permittedReceived).toHaveLength(1);
      expect(blockedReceived).toHaveLength(0); // proves the permission gate blocks the leak

      permittedClient.close();
      blockedClient.close();
    });

    it('gates claude:event on view_agent — a conversation is not delivered to clients who cannot view its channel', async () => {
      // `subscribe` hands out the broad 'agents' channel to any authenticated
      // client with no per-agent check, and a claude:event payload IS the
      // conversation: prompts, file contents, command output. A plain
      // broadcast(..., 'agents') would put every channel's chat on every socket.
      const roleService = {
        hasAgentPermission: (
          _serverId: string,
          userId: string,
          agentId: string,
          _permission: string,
          isOwner?: boolean,
        ) => isOwner || (userId === 'member_user' && agentId === 'chan-1'),
      } as unknown as import('../services/RoleService.js').RoleService;

      wsServer = createWsServer({
        httpServer,
        agentService,
        authMode: 'token',
        serverId: 'srv_1',
        roleService,
        onAuthenticate: async (token) => {
          if (token === 'member') return { success: true, userId: 'member_user' };
          if (token === 'outsider') return { success: true, userId: 'outsider_user' };
          return { success: false, error: 'Invalid token' };
        },
      });

      async function connectAndSubscribe(token: string): Promise<WebSocket> {
        const client = await createTestClient(port);
        sendMessage(client, { type: 'auth', token });
        await collectMessages(client, 2); // auth:result + presence:update
        sendMessage(client, { type: 'subscribe', channels: ['agents'] });
        await waitForMessage(client); // 'subscribed'
        return client;
      }

      const member = await connectAndSubscribe('member');
      const outsider = await connectAndSubscribe('outsider');

      const memberReceived: ServerMessage[] = [];
      const outsiderReceived: ServerMessage[] = [];
      member.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'claude:event') memberReceived.push(msg);
      });
      outsider.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'claude:event') outsiderReceived.push(msg);
      });

      wsServer.broadcastToAgentViewers(
        'chan-1',
        {
          type: 'claude:event',
          agentId: 'chan-1',
          instanceId: 'claude-1',
          event: { type: 'assistant', message: { content: [{ type: 'text', text: 'the secret plan' }] } },
        } as never,
        'agents',
      );
      await new Promise((r) => setTimeout(r, 50));

      expect(memberReceived).toHaveLength(1);
      expect(outsiderReceived).toHaveLength(0);

      member.close();
      outsider.close();
    });

    it('gates every agent-scoped broadcast on the agents channel — terminal output and agent streams reach only its viewers', async () => {
      // Terminal output (the owner's shells, `env`, `gh auth token`), stream
      // chunks and tool results all go out through plain broadcast(..., 'agents').
      // Any signed-in member may subscribe to 'agents', so the gate has to be
      // the broadcast itself, not each call site remembering to use a helper.
      const roleService = {
        hasAgentPermission: (
          _serverId: string,
          userId: string,
          agentId: string,
          _permission: string,
          isOwner?: boolean,
        ) => isOwner || (userId === 'member_user' && agentId === 'chan-1'),
      } as unknown as import('../services/RoleService.js').RoleService;

      wsServer = createWsServer({
        httpServer,
        agentService,
        authMode: 'token',
        serverId: 'srv_1',
        roleService,
        onAuthenticate: async (token) => {
          if (token === 'member') return { success: true, userId: 'member_user' };
          if (token === 'outsider') return { success: true, userId: 'outsider_user' };
          return { success: false, error: 'Invalid token' };
        },
      });

      async function connectAndSubscribe(token: string): Promise<WebSocket> {
        const client = await createTestClient(port);
        sendMessage(client, { type: 'auth', token });
        await collectMessages(client, 2); // auth:result + presence:update
        sendMessage(client, { type: 'subscribe', channels: ['agents'] });
        await waitForMessage(client); // 'subscribed'
        return client;
      }

      const member = await connectAndSubscribe('member');
      const outsider = await connectAndSubscribe('outsider');
      const contentTypes = new Set(['terminal:output', 'stream:chunk', 'agent:created']);
      const memberReceived: string[] = [];
      const outsiderReceived: string[] = [];
      member.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        if (contentTypes.has(msg.type)) memberReceived.push(msg.type);
      });
      outsider.on('message', (data) => {
        const msg = JSON.parse(data.toString());
        if (contentTypes.has(msg.type)) outsiderReceived.push(msg.type);
      });

      wsServer.broadcast({ type: 'terminal:output', agentId: 'chan-1', instanceId: 't1', data: 'GH_TOKEN=ghp_secret' } as never, 'agents');
      wsServer.broadcast({ type: 'stream:chunk', agentId: 'chan-1', chunk: 'the secret plan' } as never, 'agents');
      // Not agent-scoped (no agentId): still reaches every subscriber.
      wsServer.broadcast({ type: 'agent:created', agent: { id: 'chan-2' } } as never, 'agents');
      await new Promise((r) => setTimeout(r, 50));

      expect(memberReceived.sort()).toEqual(['agent:created', 'stream:chunk', 'terminal:output']);
      expect(outsiderReceived).toEqual(['agent:created']);

      member.close();
      outsider.close();
    });
  });

  describe('Presence', () => {
    it('should return connected users after auth', async () => {
      wsServer = createWsServer({
        httpServer,
        agentService,
        onAuthenticate: async () => ({ success: true, userId: 'user_abc' }),
      });

      const client = await createTestClient(port);
      sendMessage(client, { type: 'auth' });
      await collectMessages(client, 2); // auth result + presence

      const users = wsServer.getConnectedUsers();

      expect(users).toHaveLength(1);
      expect(users[0].userId).toBe('user_abc');

      client.close();
    });

    it('should broadcast presence update on auth', async () => {
      wsServer = createWsServer({ httpServer, agentService });

      const client = await createTestClient(port);
      sendMessage(client, { type: 'auth' });

      const messages = await collectMessages(client, 2);
      const presenceMsg = messages.find(m => m.type === 'presence:update');

      expect(presenceMsg).toBeDefined();
      expect(presenceMsg!.type).toBe('presence:update');

      client.close();
    });
  });

  // ===========================================================================
  // Terminal user-input attribution
  //
  // Bug repro: clicking a job in the sidebar mounted TerminalViewport, which
  // replayed the buffered PTY output through xterm. Any PTY queries in that
  // buffer (cursor-position requests, DA, focus reports, …) were processed
  // by xterm, which auto-responded via terminal.onData. Those responses went
  // out as `terminal:write`, and the WS server unconditionally treated every
  // `terminal:write` as user keystroke input — flipping a `needs_help` job to
  // `working/terminal` purely because the user viewed it.
  //
  // The architectural fix: only an explicit, client-side-distinguished signal
  // (`terminal:user_input`) counts as user input. `terminal:write` is just a
  // byte-pipe to the PTY and must not imply engagement.
  // ===========================================================================
  // A (re)connecting viewer is sent the session's current SCREEN (a serialized
  // snapshot), not the raw byte history, and its own size is applied to the
  // PTY before that snapshot is taken — one round trip, already reflowed.
  describe('channel:create → channel:agent_added', () => {
    // Creating an agent on the dogfood workspace auto-links it into ~1,000 chat
    // channels; that used to be ~1,000 `channel:agent_added` frames (each with
    // the full agent object) to every connected client. The link set is one
    // frame of ids now; the client already holds every channel object.
    it('announces the whole auto-link set in ONE id-only frame', async () => {
      const channelService = new ChannelService(getDb());
      for (let i = 0; i < 40; i++) channelService.create({ serverId: 'srv', name: `chat-${i}`, enabledFeatures: ['chat'] });
      wsServer = createWsServer({ httpServer, agentService, channelService });
      const client = await createTestClient(port);
      sendMessage(client, { type: 'auth' });
      await collectMessages(client, 2);
      sendMessage(client, { type: 'subscribe', channels: ['agents'] } as any);
      await waitForMessage(client);

      sendMessage(client, { type: 'channel:create', data: { serverId: 'srv', name: 'agent-new', enabledFeatures: ['agent'] } } as any);
      const [created, added] = await collectMessages(client, 2);
      expect(created.type).toBe('channel:created');
      const agentId = (created as any).channel.id;
      expect(added).toEqual({ type: 'channel:agent_added', channelIds: channelService.getChannelsForAgent(agentId), agentChannelIds: [agentId] });
      expect((added as any).channelIds).toHaveLength(40);

      // The mirror image: a new chat channel linked to every agent.
      sendMessage(client, { type: 'channel:create', data: { serverId: 'srv', name: 'chat-new', enabledFeatures: ['chat'] } } as any);
      const [chatCreated, chatAdded] = await collectMessages(client, 2);
      expect(chatAdded).toEqual({ type: 'channel:agent_added', channelIds: [(chatCreated as any).channel.id], agentChannelIds: [agentId] });

      // No third frame follows either creation.
      await expect(waitForMessage(client, 150)).rejects.toThrow('Timeout');
      client.close();
    });
  });

  describe('terminal:connect', () => {
    function makeTerminalManager() {
      const session = { id: 'sess-1', agentId: 'agent-1', jobId: 'job-1', cols: 192, rows: 36 };
      const calls: Array<[string, number, number]> = [];
      const snapshots: Array<{ cols: number; rows: number }> = [];
      // Like TerminalSessionManager: a size change is announced as 'resized'.
      const manager = Object.assign(new EventEmitter(), {
        getSession: (id: string) => (id === session.id ? session : undefined),
        getSessionCount: () => 1,
        getState: () => ({ cwd: '/w', isRunning: true, currentCommand: null }),
        resize: (id: string, cols: number, rows: number) => {
          calls.push([id, cols, rows]);
          if (session.cols !== cols || session.rows !== rows) {
            session.cols = cols;
            session.rows = rows;
            manager.emit('resized', id, cols, rows);
          }
          return true;
        },
        getScreenSnapshot: async (id: string, deliver?: (s: { data: string; cols: number; rows: number }) => void) => {
          if (id !== session.id) return null;
          const snap = { data: `screen@${session.cols}x${session.rows}`, cols: session.cols, rows: session.rows };
          snapshots.push({ cols: snap.cols, rows: snap.rows });
          deliver?.(snap);
          return snap;
        },
      }) as any;
      return { manager, calls, snapshots, session };
    }

    async function connectedClient() {
      const client = await createTestClient(port);
      sendMessage(client, { type: 'auth' });
      await collectMessages(client, 2); // auth:result + presence
      return client;
    }

    it('sends the screen at the PTY\'s current size, then sizes the PTY for the viewer and says so', async () => {
      const { manager, calls, snapshots } = makeTerminalManager();
      wsServer = createWsServer({ httpServer, agentService, terminalManager: manager });
      const client = await connectedClient();
      sendMessage(client, { type: 'subscribe', channels: ['agents'] } as any);
      await waitForMessage(client);

      sendMessage(client, { type: 'terminal:connect', sessionId: 'sess-1', cols: 109, rows: 28, requestId: 'c1' } as any);
      const [result, resized] = await collectMessages(client, 2);

      // Snapshot first (exact at the size the bytes were drawn at), resize after.
      expect(snapshots).toEqual([{ cols: 192, rows: 36 }]);
      expect(calls).toEqual([['sess-1', 109, 28]]);
      expect(result).toMatchObject({
        type: 'terminal:connect:result',
        requestId: 'c1',
        data: { success: true, outputBuffer: 'screen@192x36', cols: 192, rows: 36, announcesResize: true },
      });
      // The requester follows the resize like any other viewer would.
      expect(resized).toMatchObject({ type: 'terminal:resized', instanceId: 'sess-1', cols: 109, rows: 28 });
      client.close();
    });

    it('keeps the PTY size when the viewer sends no dimensions', async () => {
      const { manager, calls } = makeTerminalManager();
      wsServer = createWsServer({ httpServer, agentService, terminalManager: manager });
      const client = await connectedClient();

      sendMessage(client, { type: 'terminal:connect', sessionId: 'sess-1', requestId: 'c2' } as any);
      const result = await waitForMessage(client);

      expect(calls).toEqual([]);
      expect(result).toMatchObject({ data: { success: true, outputBuffer: 'screen@192x36', cols: 192, rows: 36 } });
      client.close();
    });

    it('sizes the PTY to the smallest viewer when several are connected, and tells the others', async () => {
      const { manager, calls } = makeTerminalManager();
      wsServer = createWsServer({ httpServer, agentService, terminalManager: manager });
      const big = await connectedClient();
      sendMessage(big, { type: 'subscribe', channels: ['agents'] } as any);
      await waitForMessage(big);
      sendMessage(big, { type: 'terminal:connect', sessionId: 'sess-1', cols: 200, rows: 50, requestId: 'b' } as any);
      await waitForMessage(big);

      const small = await connectedClient();
      // The second client's auth already fanned a presence:update out to `big`.
      const bigMessages = collectMessages(big, 2);
      sendMessage(small, { type: 'terminal:connect', sessionId: 'sess-1', cols: 100, rows: 30, requestId: 's' } as any);
      const [bigSeen, result] = await Promise.all([bigMessages, waitForMessage(small)]);
      const resized = bigSeen.find((m) => (m as { type: string }).type === 'terminal:resized');

      expect(calls).toEqual([['sess-1', 200, 50], ['sess-1', 100, 30]]);
      expect(resized).toMatchObject({ type: 'terminal:resized', instanceId: 'sess-1', cols: 100, rows: 30 });
      // The small viewer gets the screen at the size it had (200x50) and then
      // its own terminal:resized to 100x30, in that order.
      expect(result).toMatchObject({ data: { success: true, cols: 200, rows: 50 } });
      big.close();
      small.close();
    });

    it('tells a lone viewer the PTY\'s new size when it resizes', async () => {
      const { manager, calls } = makeTerminalManager();
      wsServer = createWsServer({ httpServer, agentService, terminalManager: manager });
      const client = await connectedClient();
      sendMessage(client, { type: 'subscribe', channels: ['agents'] } as any);
      await waitForMessage(client);
      sendMessage(client, { type: 'terminal:connect', sessionId: 'sess-1', cols: 109, rows: 28, requestId: 'c' } as any);
      await collectMessages(client, 2); // connect:result + resized

      sendMessage(client, { type: 'terminal:resize', sessionId: 'sess-1', cols: 100, rows: 30, requestId: 'r' } as any);
      const [resized, result] = await collectMessages(client, 2);
      expect(calls).toEqual([['sess-1', 109, 28], ['sess-1', 100, 30]]);
      // The PTY's size is the one the viewer's xterm takes — even with no one else watching.
      expect(resized).toMatchObject({ type: 'terminal:resized', instanceId: 'sess-1', cols: 100, rows: 30 });
      expect(result).toMatchObject({ type: 'terminal:resize:result', requestId: 'r', data: { success: true } });
      client.close();
    });

    it('announces no size when a resize leaves the PTY as it was', async () => {
      const { manager } = makeTerminalManager();
      wsServer = createWsServer({ httpServer, agentService, terminalManager: manager });
      const small = await connectedClient();
      sendMessage(small, { type: 'terminal:connect', sessionId: 'sess-1', cols: 100, rows: 30, requestId: 's' } as any);
      await waitForMessage(small);
      const big = await connectedClient();
      sendMessage(big, { type: 'subscribe', channels: ['agents'] } as any);
      await waitForMessage(big);
      sendMessage(big, { type: 'terminal:connect', sessionId: 'sess-1', cols: 200, rows: 50, requestId: 'b' } as any);
      await waitForMessage(big);

      // The bigger viewer grows: the smaller one still bounds the PTY.
      sendMessage(big, { type: 'terminal:resize', sessionId: 'sess-1', cols: 220, rows: 60, requestId: 'g' } as any);
      const result = await waitForMessage(big);
      expect(result).toMatchObject({ type: 'terminal:resize:result', data: { success: true } });
      await expect(waitForMessage(big, 150)).rejects.toThrow('Timeout');
      small.close();
      big.close();
    });

    it('announces a PTY size change whoever made it', async () => {
      const { manager } = makeTerminalManager();
      wsServer = createWsServer({ httpServer, agentService, terminalManager: manager });
      const client = await connectedClient();
      sendMessage(client, { type: 'subscribe', channels: ['agents'] } as any);
      await waitForMessage(client);
      // E.g. the HTTP terminal route, not a viewer.
      manager.resize('sess-1', 90, 20);
      expect(await waitForMessage(client)).toMatchObject({ type: 'terminal:resized', instanceId: 'sess-1', cols: 90, rows: 20 });
      client.close();
    });

    it('reports an unknown session', async () => {
      const { manager } = makeTerminalManager();
      wsServer = createWsServer({ httpServer, agentService, terminalManager: manager });
      const client = await connectedClient();
      sendMessage(client, { type: 'terminal:connect', sessionId: 'nope', requestId: 'x' } as any);
      const result = await waitForMessage(client);
      expect(result).toMatchObject({ type: 'terminal:connect:result', data: { success: false, error: 'Session not found' } });
      client.close();
    });
  });

  describe('Terminal user-input attribution', () => {
    function makeTerminalManagerStub() {
      return Object.assign(new EventEmitter(), {
        getSession: (_id: string) => ({
          id: 'sess-1',
          agentId: 'agent-1',
          jobId: 'job-1',
        }),
        write: (_id: string, _data: string) => true,
      }) as any;
    }

    it('does NOT call jobActivityMonitor.onUserInput on terminal:write (xterm auto-responses must not count as user input)', async () => {
      const onUserInputSpy = vi.fn();
      wsServer = createWsServer({
        httpServer,
        agentService,
        terminalManager: makeTerminalManagerStub(),
        jobActivityMonitor: { onUserInput: onUserInputSpy },
      });

      const client = await createTestClient(port);
      sendMessage(client, { type: 'auth' });
      await collectMessages(client, 2); // auth:result + presence

      // Simulate xterm auto-responding to a PTY cursor-position query (\x1b[6n).
      // The response is `\x1b[<row>;<col>R` — a pure machine-to-machine sequence.
      // It must reach the PTY as bytes (terminal:write) but must NOT be classed
      // as user keystroke input.
      sendMessage(client, {
        type: 'terminal:write',
        sessionId: 'sess-1',
        data: '\x1b[24;1R',
      } as any);

      // Give the server a moment to dispatch.
      await new Promise((r) => setTimeout(r, 50));

      expect(onUserInputSpy).not.toHaveBeenCalled();

      client.close();
    });

    it('does call jobActivityMonitor.onUserInput on terminal:user_input (explicit keystroke signal)', async () => {
      const onUserInputSpy = vi.fn();
      wsServer = createWsServer({
        httpServer,
        agentService,
        terminalManager: makeTerminalManagerStub(),
        jobActivityMonitor: { onUserInput: onUserInputSpy },
      });

      const client = await createTestClient(port);
      sendMessage(client, { type: 'auth' });
      await collectMessages(client, 2);

      sendMessage(client, {
        type: 'terminal:user_input',
        sessionId: 'sess-1',
      } as any);

      await new Promise((r) => setTimeout(r, 50));

      expect(onUserInputSpy).toHaveBeenCalledTimes(1);
      expect(onUserInputSpy).toHaveBeenCalledWith('job-1', 'terminal');

      client.close();
    });

    it('counts a claude:send into a job\'s chat-mode coder as user input on the chat', async () => {
      // The chat-mode counterpart of terminal:user_input: a message typed into
      // the coder's own conversation re-engages a needs_help/completed job the
      // same way a keystroke into its terminal does.
      const onUserInputSpy = vi.fn();
      const write = vi.fn().mockReturnValue(true);
      const conversation = jobClaudeSessionId('task-1');
      wsServer = createWsServer({
        httpServer,
        agentService,
        claudeCodeManager: {
          getSession: (id: string) => (id === 'claude-1' ? { id, agentId: 'agent-1', kind: 'process', claudeSessionId: conversation, exited: false } : undefined),
          write,
        } as any,
        // Codex review: a channel can hold several jobs; the one this chat
        // belongs to is the one whose conversation it is, not the first row.
        jobService: { listByChannel: (agentId: string) => (agentId === 'agent-1' ? [{ id: 'job-0', todoId: 'task-0', channelId: 'agent-1', coderLaunchMode: 'chat' }, { id: 'job-1', todoId: 'task-1', channelId: 'agent-1', coderLaunchMode: 'chat' }] : []) } as any,
        jobActivityMonitor: { onUserInput: onUserInputSpy },
      });

      const client = await createTestClient(port);
      sendMessage(client, { type: 'auth' });
      await collectMessages(client, 2);

      sendMessage(client, { type: 'claude:send', sessionId: 'claude-1', text: 'also check the tests' } as any);
      await new Promise((r) => setTimeout(r, 50));

      expect(write).toHaveBeenCalledWith('claude-1', 'also check the tests', { messageId: undefined });
      expect(onUserInputSpy).toHaveBeenCalledWith('job-1', 'chat');

      client.close();
    });

    // Ticket e0100011: a send whose answer was lost (socket dropped, request
    // timed out mid-upload) read as "not sent"; the composer gave the words
    // back and the same message landed twice. A named send is delivered once,
    // and the client's retry — a content-free probe, or the message again —
    // hears the first delivery's answer.
    it('delivers a named claude:send once; a retry or a probe hears the first answer', async () => {
      const messageId = '0e00000e-0000-4000-8000-000000000000';
      const write = vi.fn().mockReturnValue(true);
      let live = true;
      wsServer = createWsServer({
        httpServer,
        agentService,
        claudeCodeManager: {
          getSession: (id: string) => (live && id === 'claude-1' ? { id, agentId: 'agent-1', kind: 'process', claudeSessionId: 'conv-1', exited: false } : undefined),
          write,
        } as any,
      });

      const client = await createTestClient(port);
      sendMessage(client, { type: 'auth' });
      await collectMessages(client, 2);

      const answers = collectMessages(client, 4);
      sendMessage(client, { type: 'claude:send', requestId: 1, sessionId: 'claude-1', text: 'why is it showing that?', messageId } as any);
      await new Promise((r) => setTimeout(r, 50));
      sendMessage(client, { type: 'claude:send', requestId: 2, sessionId: 'claude-1', text: 'why is it showing that?', messageId } as any);
      await new Promise((r) => setTimeout(r, 50));
      // A probe after the session it was addressed to is gone (a mirror the
      // chat took over is retired by the delivery itself).
      live = false;
      sendMessage(client, { type: 'claude:send', requestId: 3, sessionId: 'claude-1', messageId, recall: true } as any);
      // Nothing was sent under this name.
      sendMessage(client, { type: 'claude:send', requestId: 4, sessionId: 'claude-1', messageId: '0e000014-0000-4000-8000-000000000000', recall: true } as any);

      const byRequest = new Map((await answers).map((m: any) => [m.requestId, m]));
      expect(write).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledWith('claude-1', 'why is it showing that?', { messageId });
      expect(byRequest.get(1)?.data).toEqual({ success: true });
      expect(byRequest.get(2)?.data).toEqual({ success: true });
      expect(byRequest.get(3)?.data).toEqual({ success: true });
      expect(byRequest.get(4)?.data).toEqual({ success: false, unrecorded: true });

      client.close();
    });

    it('does not count a claude:send into an ad-hoc chat tab as job input', async () => {
      const onUserInputSpy = vi.fn();
      wsServer = createWsServer({
        httpServer,
        agentService,
        claudeCodeManager: {
          getSession: (id: string) => (id === 'claude-2' ? { id, agentId: 'agent-1', kind: 'process', claudeSessionId: 'some-other-conversation', exited: false } : undefined),
          write: vi.fn().mockReturnValue(true),
        } as any,
        jobService: { listByChannel: () => [{ id: 'job-1', todoId: 'task-1', channelId: 'agent-1', coderLaunchMode: 'chat' }] } as any,
        jobActivityMonitor: { onUserInput: onUserInputSpy },
      });

      const client = await createTestClient(port);
      sendMessage(client, { type: 'auth' });
      await collectMessages(client, 2);

      sendMessage(client, { type: 'claude:send', sessionId: 'claude-2', text: 'hello' } as any);
      await new Promise((r) => setTimeout(r, 50));

      expect(onUserInputSpy).not.toHaveBeenCalled();
      client.close();
    });

    // Typing INTO the chat composer — the keystroke, not the send. A terminal
    // coder shows "working" from the first key (`terminal:user_input`, sent from
    // xterm.onKey); the chat composer's keystrokes had no signal at all, so a
    // chat-mode job sat on the needs_help icon until the message was sent.
    it('counts claude:user_input into a job\'s chat-mode coder as user input on the chat', async () => {
      const onUserInputSpy = vi.fn();
      const conversation = jobClaudeSessionId('task-1');
      wsServer = createWsServer({
        httpServer,
        agentService,
        claudeCodeManager: {
          getSession: (id: string) => (id === 'claude-1' ? { id, agentId: 'agent-1', kind: 'process', claudeSessionId: conversation, terminalId: null, exited: false } : undefined),
        } as any,
        jobService: { listByChannel: (agentId: string) => (agentId === 'agent-1' ? [{ id: 'job-0', todoId: 'task-0', channelId: 'agent-1', coderLaunchMode: 'chat' }, { id: 'job-1', todoId: 'task-1', channelId: 'agent-1', coderLaunchMode: 'chat' }] : []) } as any,
        jobActivityMonitor: { onUserInput: onUserInputSpy },
      });

      const client = await createTestClient(port);
      sendMessage(client, { type: 'auth' });
      await collectMessages(client, 2);

      sendMessage(client, { type: 'claude:user_input', sessionId: 'claude-1' } as any);
      await new Promise((r) => setTimeout(r, 50));

      expect(onUserInputSpy).toHaveBeenCalledTimes(1);
      expect(onUserInputSpy).toHaveBeenCalledWith('job-1', 'chat');
      client.close();
    });

    it('counts claude:user_input into a chat bound to a job\'s terminal pane (a terminal-launched job mirrored in chat)', async () => {
      // The conversation is the terminal's, not a chat-mode coder's, so the
      // conversation rule cannot name the job — the pane binding does: the
      // chat was opened from the job's terminal, exactly as a keystroke into
      // that terminal would be attributed.
      const onUserInputSpy = vi.fn();
      wsServer = createWsServer({
        httpServer,
        agentService,
        claudeCodeManager: {
          getSession: (id: string) => (id === 'claude-m' ? { id, agentId: 'agent-1', kind: 'mirror', claudeSessionId: 'the-terminals-conversation', terminalId: 'sess-1', exited: false } : undefined),
        } as any,
        terminalManager: makeTerminalManagerStub(),
        jobService: { listByChannel: () => [{ id: 'job-1', todoId: 'task-1', channelId: 'agent-1', coderLaunchMode: 'terminal' }] } as any,
        jobActivityMonitor: { onUserInput: onUserInputSpy },
      });

      const client = await createTestClient(port);
      sendMessage(client, { type: 'auth' });
      await collectMessages(client, 2);

      sendMessage(client, { type: 'claude:user_input', sessionId: 'claude-m' } as any);
      await new Promise((r) => setTimeout(r, 50));

      expect(onUserInputSpy).toHaveBeenCalledWith('job-1', 'chat');
      client.close();
    });

    it('typing into a chat-mode coder lifts its job out of a monitor-inferred needs_help, and the next poll keeps it working on the chat', async () => {
      // The reported case, end to end with the REAL monitor: a chat-launched
      // job whose stall assessment degraded it to needs_help (the amber "?"),
      // its person starts typing in the composer. The keystroke alone — no
      // send yet — must show the job working on the chat, and the monitor's
      // very next poll must not put the "?" straight back.
      const conversation = jobClaudeSessionId('task-1');
      const coderChat = { lastOutputAt: Date.now() - 60_000, inFlight: false, backgroundAgents: 0, lastToolCallAt: 0, openQuestions: [], recentTurns: [] };
      const monitor = new JobActivityMonitor({
        terminalManager: { getSessionsByJob: () => [], getVisibleScreen: () => '' } as any,
        jobService: {} as any,
        coderChats: { forJob: (jobId: string) => (jobId === 'job-1' ? coderChat : null) },
        onStatusChange: vi.fn(),
        assessStall: vi.fn().mockRejectedValue(new Error('haiku unreachable')),
      });
      try {
        monitor.track('job-1', 'agent-1');
        monitor.syncStatus('job-1', 'working');
        const state = (monitor as any).state.get('job-1');
        for (let i = 0; i < 3; i++) {
          await (monitor as any).triggerAssessment('job-1', state);
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(monitor.getStatus('job-1')).toMatchObject({ status: 'needs_help' });
        expect(state.statusSummary).toBe('monitoring degraded — agent may need attention');

        wsServer = createWsServer({
          httpServer,
          agentService,
          claudeCodeManager: {
            getSession: (id: string) => (id === 'claude-1' ? { id, agentId: 'agent-1', kind: 'process', claudeSessionId: conversation, terminalId: null, exited: false } : undefined),
          } as any,
          jobService: { listByChannel: () => [{ id: 'job-1', todoId: 'task-1', channelId: 'agent-1', coderLaunchMode: 'chat' }] } as any,
          jobActivityMonitor: monitor,
        });

        const client = await createTestClient(port);
        sendMessage(client, { type: 'auth' });
        await collectMessages(client, 2);

        sendMessage(client, { type: 'claude:user_input', sessionId: 'claude-1' } as any);
        await new Promise((r) => setTimeout(r, 50));

        expect(monitor.getStatus('job-1')).toMatchObject({ status: 'working', modality: 'chat' });

        // The poll that follows sees the keystroke as this job's freshest
        // activity: still working, still the chat.
        (monitor as any).evaluateJob('job-1', state, Date.now());
        expect(monitor.getStatus('job-1')).toMatchObject({ status: 'working', modality: 'chat' });
        client.close();
      } finally {
        monitor.stop();
      }
    });

    it('claude:user_input for an unknown session is a silent no-op — no crash, no error frame, no attribution', async () => {
      // Fire-and-forget like claude:disconnect: the composer keeps signalling
      // while a stale instance (its process exited and was retired) is still
      // on screen, and nothing to attribute to is not an error to report.
      const onUserInputSpy = vi.fn();
      wsServer = createWsServer({
        httpServer,
        agentService,
        claudeCodeManager: { getSession: () => undefined } as any,
        jobService: { listByChannel: () => [] } as any,
        jobActivityMonitor: { onUserInput: onUserInputSpy },
      });

      const client = await createTestClient(port);
      sendMessage(client, { type: 'auth' });
      await collectMessages(client, 2);

      const frames: ServerMessage[] = [];
      client.on('message', (raw) => frames.push(JSON.parse(raw.toString())));
      sendMessage(client, { type: 'claude:user_input', sessionId: 'ghost' } as any);
      await new Promise((r) => setTimeout(r, 50));

      expect(onUserInputSpy).not.toHaveBeenCalled();
      expect(frames.filter((f) => f.type === 'error')).toEqual([]);
      // The socket is still alive and serving.
      sendMessage(client, { type: 'ping' } as any);
      const [pong] = await collectMessages(client, 1);
      expect(pong.type).toBe('pong');
      client.close();
    });

    it('does not count claude:user_input into an ad-hoc chat tab as job input', async () => {
      const onUserInputSpy = vi.fn();
      wsServer = createWsServer({
        httpServer,
        agentService,
        claudeCodeManager: {
          getSession: (id: string) => (id === 'claude-2' ? { id, agentId: 'agent-1', kind: 'process', claudeSessionId: 'some-other-conversation', terminalId: null, exited: false } : undefined),
        } as any,
        jobService: { listByChannel: () => [{ id: 'job-1', todoId: 'task-1', channelId: 'agent-1', coderLaunchMode: 'chat' }] } as any,
        jobActivityMonitor: { onUserInput: onUserInputSpy },
      });

      const client = await createTestClient(port);
      sendMessage(client, { type: 'auth' });
      await collectMessages(client, 2);

      sendMessage(client, { type: 'claude:user_input', sessionId: 'claude-2' } as any);
      await new Promise((r) => setTimeout(r, 50));

      expect(onUserInputSpy).not.toHaveBeenCalled();
      client.close();
    });

    it('terminal:user_input is a no-op for unknown sessions (no spurious calls)', async () => {
      const onUserInputSpy = vi.fn();
      wsServer = createWsServer({
        httpServer,
        agentService,
        terminalManager: Object.assign(new EventEmitter(), {
          getSession: (_id: string) => undefined,
          write: () => true,
        }) as any,
        jobActivityMonitor: { onUserInput: onUserInputSpy },
      });

      const client = await createTestClient(port);
      sendMessage(client, { type: 'auth' });
      await collectMessages(client, 2);

      sendMessage(client, {
        type: 'terminal:user_input',
        sessionId: 'ghost',
      } as any);

      await new Promise((r) => setTimeout(r, 50));

      expect(onUserInputSpy).not.toHaveBeenCalled();

      client.close();
    });
  });

  describe('claude:agent_transcript', () => {
    // A subagent's own conversation (the background-work row an agent opens).
    // Reading it is the conversation's readers': a teammate who may only view
    // the job reads it, as they read the conversation; stopping the agent
    // stays the team's who may act on it.
    const AGENT = 'af18dfb12f95e0102';
    const roleService = {
      hasAgentPermission: (_serverId: string, userId: string, agentId: string, permission: string, isOwner?: boolean) =>
        isOwner || (agentId === 'chan-1' && (userId === 'member_user' || (userId === 'viewer_user' && permission === 'view_agent'))),
      hasAgentPermissionToStop: (_serverId: string, userId: string, agentId: string) => agentId === 'chan-1' && userId === 'member_user',
    } as unknown as import('../services/RoleService.js').RoleService;

    function serve(kind: 'process' | 'mirror') {
      const getAgentTranscript = vi.fn().mockReturnValue({ kind: 'read', read: { events: [{ type: 'user', message: { role: 'user', content: 'go' } }], next: 120, reset: true, trimmed: false, found: true } });
      const stopTask = vi.fn().mockResolvedValue(undefined);
      wsServer = createWsServer({
        httpServer,
        agentService,
        authMode: 'token',
        serverId: 'srv_1',
        roleService,
        onAuthenticate: async (token) => ({ success: true, userId: `${token}_user` }),
        claudeCodeManager: {
          getSession: (id: string) => (id === 'claude-1' ? { id, agentId: 'chan-1', kind, claudeSessionId: 'conv-1', exited: false } : undefined),
          getAgentTranscript,
          stopTask,
        } as any,
      });
      return { getAgentTranscript, stopTask };
    }

    async function ask(token: string, message: Record<string, unknown>): Promise<any> {
      const client = await createTestClient(port);
      sendMessage(client, { type: 'auth', token } as any);
      await collectMessages(client, 2);
      const answer = waitForMessage(client);
      sendMessage(client, { requestId: 1, sessionId: 'claude-1', ...message } as any);
      const result = await answer;
      client.close();
      return result;
    }

    it('reads the agent\'s conversation for a reader of the job, from an offset or its newest page', async () => {
      const { getAgentTranscript } = serve('process');

      const first = await ask('viewer', { type: 'claude:agent_transcript', agentId: AGENT });
      expect(first).toMatchObject({ type: 'claude:agent_transcript:result', requestId: 1, data: { success: true, next: 120, reset: true, events: [{ type: 'user' }] } });
      expect(getAgentTranscript).toHaveBeenLastCalledWith('claude-1', AGENT, null);

      await ask('viewer', { type: 'claude:agent_transcript', agentId: AGENT, after: 120 });
      expect(getAgentTranscript).toHaveBeenLastCalledWith('claude-1', AGENT, 120);
    });

    it('serves a mirror of a terminal session too — it is a file read', async () => {
      serve('mirror');
      expect(await ask('member', { type: 'claude:agent_transcript', agentId: AGENT })).toMatchObject({ data: { success: true } });
    });

    it('refuses an outsider, and an id that is not an agent\'s, without reading', async () => {
      const { getAgentTranscript } = serve('process');
      expect(await ask('outsider', { type: 'claude:agent_transcript', agentId: AGENT })).toMatchObject({ type: 'error', code: 'PERMISSION_DENIED' });
      expect(await ask('member', { type: 'claude:agent_transcript', agentId: '../../x' })).toMatchObject({ data: { success: false, error: 'Missing agent id' } });
      expect(getAgentTranscript).not.toHaveBeenCalled();
    });

    it('leaves stopping the agent to those who may act on the job', async () => {
      const { stopTask } = serve('process');
      expect(await ask('viewer', { type: 'claude:stop_task', taskId: AGENT })).toMatchObject({ type: 'error', code: 'PERMISSION_DENIED' });
      expect(stopTask).not.toHaveBeenCalled();
    });
  });
});
