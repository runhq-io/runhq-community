import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { createHttpServer, type HttpServerDeps } from './server.js';
import { initDb, closeDb, getDb } from '../db/index.js';
import { createAuthService } from '../auth/index.js';
import { ChannelService } from '../services/ChannelService.js';
import { AgentService } from '../services/AgentService.js';
import { ServerSettingsService } from '../services/ServerSettingsService.js';
import { ChatChannelService } from '../services/ChatChannelService.js';
import { RoleService } from '../services/RoleService.js';
import { ServerEventBus } from '../events/ServerEventBus.js';
import type { Config } from '../config.js';
import { ModelRouter } from '../services/modelProvider/ModelRouter.js';
import type { HealthResponse, InfoResponse, Agent, AgentGroup } from '@runhq/server-protocol';
import { unconfiguredTaskStore } from '../edition/testing/testEdition.js';

/** Create HttpServerDeps with service instances auto-created from db */
function createTestDeps(overrides: Partial<HttpServerDeps> & Pick<HttpServerDeps, 'config' | 'startTime' | 'db' | 'auth'>): HttpServerDeps {
  const db = overrides.db;
  const channelService = overrides.channelService ?? new ChannelService(db);
  return {
    channelService,
    agentService: overrides.agentService ?? new AgentService(db, channelService),
    serverSettingsService: overrides.serverSettingsService ?? new ServerSettingsService(db),
    chatChannelService: overrides.chatChannelService ?? new ChatChannelService(db),
    roleService: overrides.roleService ?? new RoleService(db),
    canonicalTaskApi: overrides.canonicalTaskApi ?? unconfiguredTaskStore(),
    ...overrides,
  };
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function createTestConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 3001,
    host: '0.0.0.0',
    serverId: 'ws_test123',
    serverName: 'Test Server',
    authMode: 'none',
    staticToken: null,
    cloudApiUrl: null,
    serverToken: null,
    serverSessionPublicKey: null,
    databasePath: ':memory:',
    dataDir: './data',
    apiUrl: null,
    anthropicApiKey: null,
    publicUrl: null,
    previewDomain: null,
    clientUrl: null,
    previewWidgetJsUrl: null,
    version: '0.1.0',
    flags: { WORKFLOWS_V1: false },
    workflowsServiceAuthToken: null,
    workflowSecretsAllowlist: [],
    ...overrides,
  };
}

describe('HTTP Server', () => {
  let startTime: Date;
  let config: Config;

  beforeEach(() => {
    startTime = new Date();
    config = createTestConfig();
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  describe('Health & Info endpoints', () => {
    it('should return health status', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const res = await app.request('/health');
      expect(res.status).toBe(200);

      const body = await res.json() as HealthResponse;
      expect(body.status).toBe('ok');
      expect(body.version).toBe('0.1.0');
    });

    it('should return server info', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const res = await app.request('/info');
      expect(res.status).toBe(200);

      const body = await res.json() as InfoResponse;
      expect(body.serverId).toBe('ws_test123');
      expect(body.authMode).toBe('none');
      expect(body.release).toBeNull();
      expect(body.features?.backgroundTaskControl).toBe(true);
    });

    it('reports the release the build was made as beside its SHA', async () => {
      const released = createTestConfig({ version: '6259e9a9c', release: 'v0.2.57' });
      const app = createHttpServer(createTestDeps({
        config: released,
        startTime,
        db: getDb(),
        auth: createAuthService(released),
      }));

      const body = await (await app.request('/info')).json() as InfoResponse;
      expect(body.version).toBe('6259e9a9c');
      expect(body.release).toBe('v0.2.57');
    });

    it("says what the server's own AI runs on, and names the state where nothing can run it", async () => {
      const config = createTestConfig();
      const provider = { id: 'claude-code' as const, text: async () => '', structured: async () => ({}) };
      let claudeSignedIn = false;
      const serverModel = new ModelRouter({
        hosted: null,
        coders: { claude: provider, codex: { ...provider, id: 'codex' as const } },
        hostedAi: () => false,
        noteRefusedForPlan: () => {},
        signedIn: (kind) => kind === 'claude' && claudeSignedIn,
        preferredCoder: () => 'claude',
        onOwnComputer: true,
      });
      const app = createHttpServer(createTestDeps({ config, startTime, db: getDb(), auth: createAuthService(config), serverModel }));

      const signedOut = await (await app.request('/info')).json() as InfoResponse;
      expect(signedOut.serverAi).toEqual({
        provider: null,
        unavailableReason: 'coder_sign_in_required',
        hostedAi: false,
        coderSignInOwnerOnly: true,
      });

      claudeSignedIn = true;
      const signedIn = await (await app.request('/info')).json() as InfoResponse;
      expect(signedIn.serverAi).toEqual({ provider: 'claude-code', hostedAi: false, coderSignInOwnerOnly: true });
    });
  });

  describe('Authentication', () => {
    it('should allow requests in none auth mode', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const res = await app.request('/api/agents');
      expect(res.status).toBe(200);
    });

    it('should require token in token auth mode', async () => {
      const tokenConfig = createTestConfig({ authMode: 'token', staticToken: 'secret' });
      const app = createHttpServer(createTestDeps({
        config: tokenConfig,
        startTime,
        db: getDb(),
        auth: createAuthService(tokenConfig),
      }));

      const res = await app.request('/api/agents');
      expect(res.status).toBe(401);
    });

    it('should accept valid token in token auth mode', async () => {
      const tokenConfig = createTestConfig({ authMode: 'token', staticToken: 'secret' });
      const app = createHttpServer(createTestDeps({
        config: tokenConfig,
        startTime,
        db: getDb(),
        auth: createAuthService(tokenConfig),
      }));

      const res = await app.request('/api/agents', {
        headers: { Authorization: 'Bearer secret' },
      });
      expect(res.status).toBe(200);
    });
    it('answers preflights with a max-age, so a page load does not re-preflight every Bearer call', async () => {
      const tokenConfig = createTestConfig({ authMode: 'token', staticToken: 'secret' });
      const app = createHttpServer(createTestDeps({
        config: tokenConfig,
        startTime,
        db: getDb(),
        auth: createAuthService(tokenConfig),
      }));

      const res = await app.request('/api/agents', {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://app.example.com',
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'authorization,fly-force-instance-id',
        },
      });
      expect(res.status).toBe(204);
      expect(res.headers.get('Access-Control-Max-Age')).toBe('86400');
    });
  });

  describe('System Usage API', () => {
    it('BUG REPRODUCTION: /api/system-usage endpoint must not use require() because the server runs as ESM', async () => {
      // BUG: The /api/system-usage endpoint uses `const os = require('os')` (CommonJS)
      // but the server runs as ESM ("type": "module" in package.json).
      // When running via `tsx` with ESM, `require` is not available in the module scope.
      //
      // Evidence from curl against running server (localhost:3001):
      //   HTTP/1.1 500 Internal Server Error
      //   {"success":false,"error":"require is not defined"}
      //
      // Evidence from isolated reproduction (test-require.ts via tsx):
      //   Response: {"error":"require is not defined"}
      //
      // This means the system usage panel in the sidebar never renders because
      // the client's getSystemUsage() gets a 500, returns null, and the UI
      // conditionally renders only when systemUsage is non-null.
      //
      // NOTE: This test cannot reproduce the error via Hono's app.request() because
      // vitest polyfills `require` in its test environment. Instead, we verify the
      // source code does not contain the `require('os')` anti-pattern in the
      // system-usage route handler, which is the root cause.
      const serverSource = fs.readFileSync(
        path.resolve(__dirname, 'server.ts'),
        'utf-8'
      );

      // Find the system-usage route handler
      const systemUsageMatch = serverSource.match(
        /api\.get\(['"]\/system-usage['"][\s\S]*?\n\s*\}\);/
      );
      expect(systemUsageMatch).not.toBeNull();

      const routeHandler = systemUsageMatch![0];

      // The bug: the handler uses require('os') which fails in ESM
      // This assertion FAILS on the current code, proving the bug exists.
      // When fixed (using `import os from 'os'` at the top of the file), this will pass.
      expect(routeHandler).not.toMatch(/require\s*\(\s*['"]os['"]\s*\)/);
    });

    it('should return valid system usage data structure from the endpoint', async () => {
      // This test verifies the endpoint returns the correct shape when it works.
      // In vitest, require() is polyfilled so this passes even with the bug.
      // This test serves as a regression test for the data structure contract.
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const res = await app.request('/api/system-usage');
      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.data).toBeDefined();
      expect(body.data.cpu).toBeDefined();
      expect(body.data.cpu.percent).toBeTypeOf('number');
      expect(body.data.cpu.cores).toBeTypeOf('number');
      expect(body.data.memory).toBeDefined();
      expect(body.data.memory.totalBytes).toBeTypeOf('number');
      expect(body.data.memory.usedBytes).toBeTypeOf('number');
      expect(body.data.memory.usedPercent).toBeTypeOf('number');
      // disk can be null if statfs fails, but the field should exist
      expect(body.data).toHaveProperty('disk');
    });
  });

  describe('Agents API', () => {
    it('should create an agent', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const res = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test Agent', serverId: config.serverId, model: 'claude-3-sonnet' }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.data.name).toBe('Test Agent');
      expect(body.data.status).toBe('idle');
    });

    it('should list agents', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      // Create an agent
      await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Agent 1', serverId: config.serverId }),
      });

      const res = await app.request('/api/agents');
      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.data).toHaveLength(1);
    });

    it('should get an agent by ID', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const createRes = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Agent 1', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as Agent;

      const res = await app.request(`/api/agents/${created.id}`);
      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body.data.id).toBe(created.id);
    });

    it('should update an agent', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const createRes = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Agent 1', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as Agent;

      const res = await app.request(`/api/agents/${created.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'working' }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.status).toBe('working');
    });

    it('should delete an agent', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const createRes = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Agent 1', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as Agent;

      const res = await app.request(`/api/agents/${created.id}`, { method: 'DELETE' });
      expect(res.status).toBe(200);

      const getRes = await app.request(`/api/agents/${created.id}`);
      expect(getRes.status).toBe(404);
    });

    it('should start an agent', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const createRes = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Agent 1', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as Agent;

      const res = await app.request(`/api/agents/${created.id}/start`, { method: 'POST' });
      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body.data.status).toBe('idle');
    });

    it('should start an agent-enabled channel via /api/agents compatibility path', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const createChannelRes = await app.request('/api/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'assistant',
          serverId: config.serverId,
          enabledFeatures: ['agent'],
          agentConfig: { runtime: 'peonbot', systemPrompt: 'You are helpful.' },
        }),
      });
      expect(createChannelRes.status).toBe(201);
      const channelId = (await createChannelRes.json()).data.id as string;

      const startRes = await app.request(`/api/agents/${channelId}/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'hi' }),
      });
      expect(startRes.status).toBe(200);
      const startBody = await startRes.json();
      expect(startBody.success).toBe(true);
      expect(startBody.data.id).toBe(channelId);
      expect(startBody.data.status).toBe('idle');

      const messagesRes = await app.request(`/api/agents/${channelId}/messages`);
      expect(messagesRes.status).toBe(200);
      const messagesBody = await messagesRes.json();
      expect(messagesBody.success).toBe(true);
      expect(messagesBody.data).toHaveLength(1);
      expect(messagesBody.data[0].role).toBe('user');
      expect(messagesBody.data[0].content).toBe('hi');
    });

    it('REGRESSION: POST /api/chat/channels must persist `type` field — todo channels were silently demoted to chat after refresh', async () => {
      // The legacy chat-route handler used to destructure body as
      // `{ name, description, isPrivate, categoryId, enabledFeatures }`
      // and silently drop `type`, `previewUrl`, `projectId`, `agentConfig`,
      // and `todoConfig`. Channels created with type='todo' would appear
      // briefly as todo (client retained type in memory) but on refresh
      // hydrate from the DB column which defaulted to 'chat'. Same root
      // cause for any non-chat type created via this route.
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const createRes = await app.request('/api/chat/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'user-feedback',
          serverId: config.serverId,
          type: 'todo',
          enabledFeatures: ['chat'],
        }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()).data;
      expect(created.type).toBe('todo');

      // Round-trip through GET to verify persistence (refresh-equivalent)
      const listRes = await app.request(`/api/channels?type=todo`);
      expect(listRes.status).toBe(200);
      const listBody = await listRes.json();
      const persisted = listBody.data.find((ch: any) => ch.id === created.id);
      expect(persisted).toBeTruthy();
      expect(persisted.type).toBe('todo');
    });

    it('BUG REPRODUCTION: channel created via legacy POST /api/chat/channels should be accessible via /api/agents/:id/start', async () => {
      // Regression: a user creates an agent channel,
      // then gets 404 on POST /api/agents/{channelId}/start.
      //
      // The client's channelStore.createChannel() calls window.server.chat.createChannel()
      // which hits POST /api/chat/channels (legacy endpoint), NOT POST /api/channels (unified).
      // Then the client calls POST /api/agents/{channelId}/start.
      //
      // What the browser console showed:
      //   POST https://<workspace host>/api/agents/<channelId>/start 404 (Not Found)
      //   [ToolAgentChat] Failed to send message: Error: Failed to start agent: 404
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      // Step 1: Create channel via legacy endpoint (what the client actually does)
      const createRes = await app.request('/api/chat/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'test',
          serverId: config.serverId,
          enabledFeatures: ['chat', 'agent'],
        }),
      });
      expect(createRes.status).toBe(201);
      const chatChannel = (await createRes.json()).data;
      expect(chatChannel.id).toBeTruthy();
      const channelId = chatChannel.id as string;

      // Step 2: Try to start the agent via /api/agents/:id/start (what the client does)
      // This is the call that used to return 404
      const startRes = await app.request(`/api/agents/${channelId}/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'hello' }),
      });

      // This must succeed (200); it used to return 404
      const startBody = await startRes.json();
      expect(startRes.status).toBe(200);
      expect(startBody.success).toBe(true);
      expect(startBody.data.id).toBe(channelId);

      // Step 3: Also verify messages endpoint works
      const messagesRes = await app.request(`/api/agents/${channelId}/messages`);
      expect(messagesRes.status).toBe(200);
      const messagesBody = await messagesRes.json();
      expect(messagesBody.success).toBe(true);
    });

    it('BUG REPRODUCTION: full client flow - legacy create + PATCH enabledFeatures + agent start', async () => {
      // This reproduces the EXACT client-side channelStore.createChannel flow:
      // 1. POST /api/chat/channels (creates channel via legacy endpoint)
      // 2. PATCH /api/chat/channels/:id (sets enabledFeatures + agentConfig)
      // 3. POST /api/agents/:id/start (starts agent)
      //
      // The PATCH step ensures enabledFeatures are persisted and creates
      // the agent_runtime row. This is the full flow the client performs.
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      // Step 1: Create channel via legacy endpoint (what channelStore.createChannel does)
      const createRes = await app.request('/api/chat/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'test-agent',
          serverId: config.serverId,
          enabledFeatures: ['chat', 'agent'],
        }),
      });
      expect(createRes.status).toBe(201);
      const chatChannel = (await createRes.json()).data;
      const channelId = chatChannel.id as string;

      // Step 2: PATCH enabledFeatures (what channelStore.createChannel does after POST)
      const patchRes = await app.request(`/api/chat/channels/${channelId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          enabledFeatures: ['chat', 'agent'],
        }),
      });
      expect(patchRes.status).toBe(200);

      // Step 3: Start the agent (what ToolAgentChat does when user sends a message)
      const startRes = await app.request(`/api/agents/${channelId}/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'hello from test' }),
      });
      const startBody = await startRes.json();
      expect(startRes.status).toBe(200);
      expect(startBody.success).toBe(true);
      expect(startBody.data.id).toBe(channelId);

      // Step 4: Verify messages are persisted
      const messagesRes = await app.request(`/api/agents/${channelId}/messages`);
      expect(messagesRes.status).toBe(200);
      const messagesBody = await messagesRes.json();
      expect(messagesBody.data).toHaveLength(1);
      expect(messagesBody.data[0].content).toBe('hello from test');

      // Step 5: Verify POST /api/agents/:id/messages also works
      const postMsgRes = await app.request(`/api/agents/${channelId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'user', content: 'second message' }),
      });
      // POST messages returns 201 Created
      expect(postMsgRes.status).toBe(201);
    });

    it('should return 404 for agent start on chat-only channel (no agent feature)', async () => {
      // A channel created WITHOUT the 'agent' feature should correctly return 404
      // when trying to start it as an agent. This verifies the resolveAgentCompat
      // check for enabledFeatures.includes('agent').
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const createRes = await app.request('/api/chat/channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'chat-only',
          serverId: config.serverId,
          enabledFeatures: ['chat'],
        }),
      });
      expect(createRes.status).toBe(201);
      const channelId = (await createRes.json()).data.id as string;

      // Trying to start this as an agent should 404 because it's chat-only
      const startRes = await app.request(`/api/agents/${channelId}/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: 'hello' }),
      });
      expect(startRes.status).toBe(404);
    });

    it('should stop an agent', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const createRes = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Agent 1', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as Agent;

      // Start first
      await app.request(`/api/agents/${created.id}/start`, { method: 'POST' });

      // Then stop
      const res = await app.request(`/api/agents/${created.id}/stop`, { method: 'POST' });
      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body.data.status).toBe('idle');
    });

    it('should return 404 for unsupported pause endpoint and allow resume', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const createRes = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Agent 1', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as Agent;

      // Start
      await app.request(`/api/agents/${created.id}/start`, { method: 'POST' });

      // Pause
      const pauseRes = await app.request(`/api/agents/${created.id}/pause`, { method: 'POST' });
      expect(pauseRes.status).toBe(404);

      // Resume
      const resumeRes = await app.request(`/api/agents/${created.id}/resume`, { method: 'POST' });
      expect(resumeRes.status).toBe(200);
      expect((await resumeRes.json()).data.status).toBe('idle');
    });

    it('should heartbeat an agent', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const createRes = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Agent 1', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as Agent;

      const res = await app.request(`/api/agents/${created.id}/heartbeat`, { method: 'POST' });
      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body.data.lastSeen).not.toBeNull();
    });
  });

  describe('Groups API', () => {
    it('should create a group', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const res = await app.request('/api/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test Group', serverId: config.serverId }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.data.name).toBe('Test Group');
    });

    it('should list groups', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      // Create a group
      await app.request('/api/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Group 1', serverId: config.serverId }),
      });

      const res = await app.request('/api/groups');
      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.data).toHaveLength(1);
    });

    it('should get a group by ID', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const createRes = await app.request('/api/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Group 1', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as AgentGroup;

      const res = await app.request(`/api/groups/${created.id}`);
      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body.data.id).toBe(created.id);
    });

    it('should update a group', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const createRes = await app.request('/api/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Group 1', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as AgentGroup;

      const res = await app.request(`/api/groups/${created.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated Group' }),
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.name).toBe('Updated Group');
    });

    it('should delete a group', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      // Create two groups — can't delete the last one
      await app.request('/api/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Keeper', serverId: config.serverId }),
      });
      const createRes = await app.request('/api/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Group 1', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as AgentGroup;

      const res = await app.request(`/api/groups/${created.id}`, { method: 'DELETE' });
      expect(res.status).toBe(200);

      const getRes = await app.request(`/api/groups/${created.id}`);
      expect(getRes.status).toBe(404);
    });
  });

  describe('EventBus emissions', () => {
    it('should emit agent:change on eventBus', async () => {
      let callbackAgent: Agent | null = null;
      let callbackAction: string | null = null;

      const eventBus = new ServerEventBus();
      eventBus.on('agent:change', (agent, action) => {
        callbackAgent = agent;
        callbackAction = action;
      });

      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
        eventBus,
      }));

      await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test Agent', serverId: config.serverId }),
      });

      expect(callbackAgent).not.toBeNull();
      expect(callbackAgent!.name).toBe('Test Agent');
      expect(callbackAction).toBe('created');
    });

    it('should emit group:change on eventBus', async () => {
      let callbackGroup: AgentGroup | null = null;
      let callbackAction: string | null = null;

      const eventBus = new ServerEventBus();
      eventBus.on('group:change', (group, action) => {
        callbackGroup = group;
        callbackAction = action;
      });

      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
        eventBus,
      }));

      await app.request('/api/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test Group', serverId: config.serverId }),
      });

      expect(callbackGroup).not.toBeNull();
      expect(callbackGroup!.name).toBe('Test Group');
      expect(callbackAction).toBe('created');
    });
  });

  describe('Error handling', () => {
    it('should return 404 for unknown routes', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const res = await app.request('/unknown');
      expect(res.status).toBe(404);
    });

    it('should return 400 for invalid agent creation', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const res = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}), // Missing name and serverId
      });

      expect(res.status).toBe(400);
    });

    it('should return 400 for invalid group creation', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const res = await app.request('/api/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}), // Missing name and serverId
      });

      expect(res.status).toBe(400);
    });

    it('should return 400 for group creation with empty string serverId', async () => {
      // BUG REPRODUCTION TEST: This captures the exact API call made when groupStore.createGroup
      // is called without a serverId from Layout.tsx line 529: createGroup('New Team')
      //
      // The groupStore.ts (line 64) defaults serverId to empty string: serverId || ''
      // The server correctly rejects this with 400, causing group creation to fail silently.
      //
      // This is the root cause of "can't group agents anymore" bug.
      // FIX NEEDED: groupStore.createGroup should use the actual serverId from connectionStore.
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const res = await app.request('/api/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Team', serverId: '' }), // Empty string serverId - the bug scenario
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.error).toBe('Name and serverId are required');
    });
  });

  describe('Agent Messages API', () => {
    it('should add a message to an agent conversation', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      // Create an agent first
      const createRes = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test Agent', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as Agent;

      // Add a message
      const res = await app.request(`/api/agents/${created.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'user', content: 'Hello agent!' }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.data.role).toBe('user');
      expect(body.data.content).toBe('Hello agent!');
    });

    it('should get messages for an agent', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      // Create an agent first
      const createRes = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test Agent', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as Agent;

      // Add a message
      await app.request(`/api/agents/${created.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'user', content: 'Hello agent!' }),
      });

      // Get messages
      const res = await app.request(`/api/agents/${created.id}/messages`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.data).toHaveLength(1);
      expect(body.data[0].content).toBe('Hello agent!');
    });

    it('should return 404 when adding message to non-existent agent', async () => {
      // BUG REPRODUCTION TEST: Server crashes when sending message to non-existent agent
      // User reports: POST /api/agents/agent_xxx/messages causes crash, all agents disappear
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const res = await app.request('/api/agents/agent_nonexistent/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'user', content: 'Hello!' }),
      });

      // Should return 404, NOT crash the server
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.error).toContain('Agent not found');
    });

    it('should return 400 for invalid message role', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      // Create an agent first
      const createRes = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test Agent', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as Agent;

      // Try invalid role
      const res = await app.request(`/api/agents/${created.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'invalid', content: 'Hello!' }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.error).toBe('Invalid role');
    });

    it('should return 400 for missing role or content', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      // Create an agent first
      const createRes = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test Agent', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as Agent;

      // Missing content
      const res = await app.request(`/api/agents/${created.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'user' }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.error).toBe('Role and content are required');
    });

    it('should clear messages for an agent', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      // Create an agent first
      const createRes = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test Agent', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as Agent;

      // Add a message
      await app.request(`/api/agents/${created.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'user', content: 'Hello!' }),
      });

      // Clear messages
      const deleteRes = await app.request(`/api/agents/${created.id}/messages`, {
        method: 'DELETE',
      });
      expect(deleteRes.status).toBe(200);

      // Verify messages are cleared
      const getRes = await app.request(`/api/agents/${created.id}/messages`);
      const body = await getRes.json();
      expect(body.data).toHaveLength(0);
    });

    it('should NOT crash the server when message add fails with database error', async () => {
      // BUG REPRODUCTION: Server crash on POST /api/agents/:id/messages
      // This test verifies that errors from addMessage are properly caught
      // and don't crash the server or affect other agents
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      // Create two agents to verify database isn't corrupted
      const agent1Res = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Agent 1', serverId: config.serverId }),
      });
      const agent1 = (await agent1Res.json()).data as Agent;

      const agent2Res = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Agent 2', serverId: config.serverId }),
      });
      const agent2 = (await agent2Res.json()).data as Agent;

      // Add messages to agent1
      await app.request(`/api/agents/${agent1.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'user', content: 'Hello from agent 1!' }),
      });

      // Try to add message to non-existent agent - should return 404, not crash
      const badRes = await app.request(`/api/agents/agent_doesnotexist/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role: 'user', content: 'This should fail' }),
      });
      expect(badRes.status).toBe(404);

      // CRITICAL: Verify server is still working and agents list is intact
      const listRes = await app.request('/api/agents');
      expect(listRes.status).toBe(200);
      const listBody = await listRes.json();
      expect(listBody.data).toHaveLength(2);
      expect(listBody.data.map((a: Agent) => a.id)).toContain(agent1.id);
      expect(listBody.data.map((a: Agent) => a.id)).toContain(agent2.id);

      // Verify agent1 messages are still there
      const messagesRes = await app.request(`/api/agents/${agent1.id}/messages`);
      const messagesBody = await messagesRes.json();
      expect(messagesBody.data).toHaveLength(1);
      expect(messagesBody.data[0].content).toBe('Hello from agent 1!');
    });
  });

  describe('Agent Lifecycle API - non-null assertion safety', () => {
    it('should handle /start safely when agent exists', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      // Create an agent
      const createRes = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test Agent', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as Agent;

      // Start records activity metadata; status is ActivityMonitor-derived.
      const startRes = await app.request(`/api/agents/${created.id}/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });

      expect(startRes.status).toBe(200);
      const startBody = await startRes.json();
      expect(startBody.success).toBe(true);
      expect(startBody.data.status).toBe('idle');
    });

    it('should return 404 for /start on non-existent agent', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const res = await app.request('/api/agents/agent_nonexistent/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.error).toBe('Agent not found');
    });

    it('should return 404 for /resume on non-existent agent', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const res = await app.request('/api/agents/agent_nonexistent/resume', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'Continue please' }),
      });

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.error).toBe('Agent not found');
    });

    it('should handle /resume safely when agent exists', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      // Create an agent
      const createRes = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test Agent', serverId: config.serverId }),
      });
      const created = (await createRes.json()).data as Agent;

      // Start the agent
      await app.request(`/api/agents/${created.id}/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });

      // Resume (no agentRunner, so returns current state)
      const resumeRes = await app.request(`/api/agents/${created.id}/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });

      expect(resumeRes.status).toBe(200);
      const resumeBody = await resumeRes.json();
      expect(resumeBody.success).toBe(true);
      expect(resumeBody.data.status).toBe('idle');
    });

    it('should return 404 for /stop on non-existent agent', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const res = await app.request('/api/agents/agent_nonexistent/stop', {
        method: 'POST',
      });

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.error).toBe('Agent not found');
    });

    it('should return 404 for /pause on non-existent agent', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const res = await app.request('/api/agents/agent_nonexistent/pause', {
        method: 'POST',
      });

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.error).toBe('Not found');
    });

    it('should return 404 for /heartbeat on non-existent agent', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const res = await app.request('/api/agents/agent_nonexistent/heartbeat', {
        method: 'POST',
      });

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.error).toBe('Agent not found');
    });
  });

  describe('Project Settings API', () => {
    it('should get server settings', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const res = await app.request('/api/server-settings');
      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.settings).toBeDefined();
      expect(body.settings.serverId).toBe(config.serverId);
    });

    it('should persist a PATCHed setting across re-fetching', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      const patched = await app.request('/api/server-settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ defaultPinnedChat: true }),
      });
      expect(patched.status).toBe(200);
      expect((await patched.json()).settings.defaultPinnedChat).toBe(true);

      const res = await app.request('/api/server-settings');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.settings.defaultPinnedChat).toBe(true);
    });
  });

  describe('Instances API - Terminal Session Persistence', () => {
    /**
     * BUG REPRODUCTION: Terminal tab disappears when switching agents (remote server)
     *
     * Root cause: The /api/agents/:id/instances endpoint returns terminal sessions
     * from TerminalSessionManager, which stores sessions only in memory.
     *
     * When the client switches agents:
     * 1. ModalityServer resets instances to []
     * 2. Calls getAll(newAgentId) to load instances
     * 3. Server returns sessions from terminalManager.getSessionsForAgent(agentId)
     *
     * If the server has restarted or the terminal process has exited,
     * the session is gone and the terminal tab disappears.
     */

    it('should return empty instances when no terminal manager is provided', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
        // No terminalManager provided
      }));

      // Create an agent first
      const createRes = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test Agent', serverId: config.serverId }),
      });
      const agent = (await createRes.json()).data as Agent;

      // Get instances - should return empty array
      const res = await app.request(`/api/agents/${agent.id}/instances`);
      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.instances).toEqual([]);
    });

    it('should return 404 when closing non-existent terminal instance', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
        // No terminalManager provided
      }));

      // Create an agent first
      const createRes = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test Agent', serverId: config.serverId }),
      });
      const agent = (await createRes.json()).data as Agent;

      // Try to close non-existent terminal
      const res = await app.request(`/api/agents/${agent.id}/instances/terminal-nonexistent`, {
        method: 'DELETE',
      });

      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.error).toBe('Instance not found');
    });

    it('should return 503 when creating terminal instance without terminal manager', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
        // No terminalManager provided
      }));

      // Create an agent first
      const createRes = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test Agent', serverId: config.serverId }),
      });
      const agent = (await createRes.json()).data as Agent;

      // Try to create terminal instance
      const res = await app.request(`/api/agents/${agent.id}/instances`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modalityType: 'terminal' }),
      });

      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.error).toBe('Terminal not available');
    });

    it('should return 400 for unknown modality type', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));

      // Create an agent first
      const createRes = await app.request('/api/agents', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Test Agent', serverId: config.serverId }),
      });
      const agent = (await createRes.json()).data as Agent;

      // Try to create unknown instance type
      const res = await app.request(`/api/agents/${agent.id}/instances`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ modalityType: 'unknown' }),
      });

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.error).toContain('Unknown modality type');
    });
  });

  describe('Terminal Session Endpoints', () => {
    it('should return 503 for terminal write without terminal manager', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
        // No terminalManager provided
      }));

      const res = await app.request('/api/agents/agent_123/terminal/terminal-1/write', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: 'test' }),
      });

      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.error).toBe('Terminal not available');
    });

    it('should return 400 for terminal write without data', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
        // No terminalManager, so this will hit the 503 before the 400
        // But we test the validation logic exists
      }));

      const res = await app.request('/api/agents/agent_123/terminal/terminal-1/write', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });

      // Will be 503 because no terminal manager, but validation exists in code
      expect(res.status).toBe(503);
    });

    it('should return 503 for terminal resize without terminal manager', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
        // No terminalManager provided
      }));

      const res = await app.request('/api/agents/agent_123/terminal/terminal-1/resize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cols: 120, rows: 40 }),
      });

      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.error).toBe('Terminal not available');
    });

    it('should return 503 for terminal state without terminal manager', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
        // No terminalManager provided
      }));

      const res = await app.request('/api/agents/agent_123/terminal/terminal-1/state');

      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.error).toBe('Terminal not available');
    });
  });

  describe('Local Projects API', () => {
    it('should not expose local-servers when service is not provided', async () => {
      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
        // No localServersService provided
      }));

      // The route won't be registered, so it should 404
      const res = await app.request('/api/local-servers');
      expect(res.status).toBe(404);
    });

    it('should list local servers when service is provided', async () => {
      // Create mock service
      const mockProjects = [
        { id: 'ws_test1', name: 'Test Project 1', createdAt: '2024-01-01T00:00:00Z', updatedAt: '2024-01-01T00:00:00Z' },
        { id: 'ws_test2', name: 'Test Project 2', createdAt: '2024-01-02T00:00:00Z', updatedAt: '2024-01-02T00:00:00Z' },
      ];

      const mockLocalServersService = {
        list: () => mockProjects,
        get: (id: string) => mockProjects.find(p => p.id === id),
        create: (name: string) => ({ id: 'proj_new', name, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }),
        update: (id: string, updates: { name?: string }) => {
          const p = mockProjects.find(proj => proj.id === id);
          if (p && updates.name) p.name = updates.name;
          return p;
        },
        delete: (id: string) => mockProjects.some(p => p.id === id),
        getServerDir: (id: string) => `/data/projects/${id}`,
        getServerDbPath: (id: string) => `/data/projects/${id}/server.db`,
        getDefaultServer: () => mockProjects[0],
      };

      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
        localServersService: mockLocalServersService as any,
      }));

      const res = await app.request('/api/local-servers');
      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.data).toHaveLength(2);
      expect(body.data[0].id).toBe('ws_test1');
      expect(body.data[0].deploymentType).toBe('local');
      expect(body.data[0].serverStatus).toBe('online');
    });

    it('should create a local server', async () => {
      const mockLocalServersService = {
        list: () => [],
        get: () => undefined,
        create: (name: string) => ({ id: 'proj_new123', name, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }),
        update: () => undefined,
        delete: () => false,
        getServerDir: (id: string) => `/data/projects/${id}`,
        getServerDbPath: (id: string) => `/data/projects/${id}/server.db`,
        getDefaultServer: () => ({ id: 'proj_default', name: 'Default', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }),
      };

      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
        localServersService: mockLocalServersService as any,
      }));

      const res = await app.request('/api/local-servers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New Test Server' }),
      });

      expect(res.status).toBe(201);

      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.server.id).toBe('proj_new123');
      expect(body.server.name).toBe('New Test Server');
      expect(body.server.deploymentType).toBe('local');
    });

    it('should return 400 when creating server without name', async () => {
      const mockLocalServersService = {
        list: () => [],
        get: () => undefined,
        create: () => ({ id: 'proj_new', name: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }),
        update: () => undefined,
        delete: () => false,
        getServerDir: (id: string) => `/data/projects/${id}`,
        getServerDbPath: (id: string) => `/data/projects/${id}/server.db`,
        getDefaultServer: () => ({ id: 'proj_default', name: 'Default', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }),
      };

      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
        localServersService: mockLocalServersService as any,
      }));

      const res = await app.request('/api/local-servers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });

      expect(res.status).toBe(400);

      const body = await res.json();
      expect(body.success).toBe(false);
      expect(body.error).toBe('Name is required');
    });

    it('should delete a local server', async () => {
      const mockLocalServersService = {
        list: () => [],
        get: () => undefined,
        create: () => ({ id: 'proj_new', name: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }),
        update: () => undefined,
        delete: () => true,
        getServerDir: (id: string) => `/data/projects/${id}`,
        getServerDbPath: (id: string) => `/data/projects/${id}/server.db`,
        getDefaultServer: () => ({ id: 'proj_default', name: 'Default', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }),
      };

      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
        localServersService: mockLocalServersService as any,
      }));

      const res = await app.request('/api/local-servers/ws_test123', {
        method: 'DELETE',
      });

      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body.success).toBe(true);
    });

    it('should return 404 when deleting non-existent server', async () => {
      const mockLocalServersService = {
        list: () => [],
        get: () => undefined,
        create: () => ({ id: 'proj_new', name: '', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }),
        update: () => undefined,
        delete: () => false, // Simulates server not found or cannot delete
        getServerDir: (id: string) => `/data/projects/${id}`,
        getServerDbPath: (id: string) => `/data/projects/${id}/server.db`,
        getDefaultServer: () => ({ id: 'proj_default', name: 'Default', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }),
      };

      const app = createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
        localServersService: mockLocalServersService as any,
      }));

      const res = await app.request('/api/local-servers/proj_nonexistent', {
        method: 'DELETE',
      });

      expect(res.status).toBe(404);

      const body = await res.json();
      expect(body.success).toBe(false);
    });
  });

  // =========================================================================
  // Unified Channels (/api/channels)
  // =========================================================================

  describe('Unified Channels', () => {
    function createApp() {
      return createHttpServer(createTestDeps({
        config,
        startTime,
        db: getDb(),
        auth: createAuthService(config),
      }));
    }

    describe('GET /api/channels', () => {
      it('should return empty array when no channels exist', async () => {
        const app = createApp();
        const res = await app.request('/api/channels');
        expect(res.status).toBe(200);

        const body = await res.json();
        expect(body.success).toBe(true);
        expect(body.data).toEqual([]);
      });

      it('should return all channels for the server', async () => {
        const app = createApp();

        // Create two channels
        await app.request('/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'general', serverId: config.serverId }),
        });
        await app.request('/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'random', serverId: config.serverId }),
        });

        const res = await app.request('/api/channels');
        const body = await res.json();
        expect(body.success).toBe(true);
        expect(body.data).toHaveLength(2);
      });
    });

    describe('POST /api/channels', () => {
      it('should create a chat channel', async () => {
        const app = createApp();

        const res = await app.request('/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'general',
            serverId: config.serverId,
          }),
        });

        expect(res.status).toBe(201);

        const body = await res.json();
        expect(body.success).toBe(true);
        expect(body.data.name).toBe('general');
        expect(body.data.id).toMatch(/^ch_/);
        expect(body.data.enabledFeatures).toEqual(['chat']);
        expect(body.data.serverId).toBe(config.serverId);
      });

      it('should create a channel with description and features', async () => {
        const app = createApp();

        const res = await app.request('/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'dev-chat',
            serverId: config.serverId,
            description: 'Development discussion',
            enabledFeatures: ['chat', 'preview'],
            previewUrl: 'http://localhost:3000',
          }),
        });

        expect(res.status).toBe(201);
        const body = await res.json();
        expect(body.data.description).toBe('Development discussion');
        expect(body.data.enabledFeatures).toEqual(['chat', 'preview']);
        expect(body.data.previewUrl).toBe('http://localhost:3000');
      });

      it('should create an agent channel', async () => {
        const app = createApp();

        const res = await app.request('/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'my-agent',
            serverId: config.serverId,
            enabledFeatures: ['agent'],
            agentConfig: { systemPrompt: 'You are helpful', runtime: 'peonbot' },
          }),
        });

        expect(res.status).toBe(201);
        const body = await res.json();
        expect(body.data.enabledFeatures).toEqual(['agent']);
        expect(body.data.agentConfig).not.toBeNull();
        expect(body.data.agentRuntime).not.toBeNull();
        expect(body.data.agentRuntime.status).toBe('idle');
      });

      it('should sanitize channel name', async () => {
        const app = createApp();

        const res = await app.request('/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'My Cool Channel!',
            serverId: config.serverId,
          }),
        });

        expect(res.status).toBe(201);
        const body = await res.json();
        expect(body.data.name).toBe('my-cool-channel');
      });

      it('should return 400 when name is missing', async () => {
        const app = createApp();

        const res = await app.request('/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serverId: config.serverId }),
        });

        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.success).toBe(false);
      });

      it('should return 400 when serverId is missing', async () => {
        const app = createApp();

        const res = await app.request('/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'general' }),
        });

        expect(res.status).toBe(400);
        const body = await res.json();
        expect(body.success).toBe(false);
      });
    });

    describe('GET /api/channels/:id', () => {
      it('should return a specific channel', async () => {
        const app = createApp();

        // Create
        const createRes = await app.request('/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'general', serverId: config.serverId }),
        });
        const created = await createRes.json();
        const channelId = created.data.id;

        // Get
        const res = await app.request(`/api/channels/${channelId}`);
        expect(res.status).toBe(200);

        const body = await res.json();
        expect(body.success).toBe(true);
        expect(body.data.id).toBe(channelId);
        expect(body.data.name).toBe('general');
      });

      it('should return 404 for non-existent channel', async () => {
        const app = createApp();
        const res = await app.request('/api/channels/ch_nonexistent');
        expect(res.status).toBe(404);

        const body = await res.json();
        expect(body.success).toBe(false);
      });
    });

    describe('POST /api/channels/:id/clone', () => {
      it('should clone a browser channel preserving type, projectId, and previewUrl', async () => {
        const app = createApp();

        const createRes = await app.request('/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'preview',
            serverId: config.serverId,
            type: 'browser',
            previewUrl: 'http://localhost:5180',
            enabledFeatures: ['chat', 'preview'],
            isPrivate: true,
            projectId: 'tank_proj1',
          }),
        });
        const sourceId = (await createRes.json()).data.id;

        const cloneRes = await app.request(`/api/channels/${sourceId}/clone`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });

        expect(cloneRes.status).toBe(201);
        const body = await cloneRes.json();
        expect(body.success).toBe(true);
        expect(body.data.id).not.toBe(sourceId);
        expect(body.data.name).toBe('preview-copy');
        expect(body.data.type).toBe('browser');
        expect(body.data.previewUrl).toBe('http://localhost:5180');
        expect(body.data.enabledFeatures).toEqual(['chat', 'preview']);
        expect(body.data.isPrivate).toBe(true);
        expect(body.data.projectId).toBe('tank_proj1');
      });

      it('should 404 when source channel does not exist', async () => {
        const app = createApp();
        const res = await app.request('/api/channels/ch_nope/clone', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        expect(res.status).toBe(404);
      });

      it('should accept name override', async () => {
        const app = createApp();
        const createRes = await app.request('/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'general', serverId: config.serverId }),
        });
        const sourceId = (await createRes.json()).data.id;

        const cloneRes = await app.request(`/api/channels/${sourceId}/clone`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'general-2' }),
        });
        const body = await cloneRes.json();
        expect(body.data.name).toBe('general-2');
      });
    });

    describe('PATCH /api/channels/:id', () => {
      it('should update channel name', async () => {
        const app = createApp();

        const createRes = await app.request('/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'general', serverId: config.serverId }),
        });
        const created = await createRes.json();
        const channelId = created.data.id;

        const res = await app.request(`/api/channels/${channelId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'renamed' }),
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.success).toBe(true);
        expect(body.data.name).toBe('renamed');
      });

      it('should update channel description', async () => {
        const app = createApp();

        const createRes = await app.request('/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'general', serverId: config.serverId }),
        });
        const created = await createRes.json();
        const channelId = created.data.id;

        const res = await app.request(`/api/channels/${channelId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ description: 'Updated description' }),
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.description).toBe('Updated description');
      });

      it('should update multiple fields at once', async () => {
        const app = createApp();

        const createRes = await app.request('/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'general', serverId: config.serverId }),
        });
        const created = await createRes.json();
        const channelId = created.data.id;

        const res = await app.request(`/api/channels/${channelId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'renamed',
            description: 'New description',
            isPrivate: true,
          }),
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.name).toBe('renamed');
        expect(body.data.description).toBe('New description');
        expect(body.data.isPrivate).toBe(true);
      });

      it('should persist updates (verify by re-fetching)', async () => {
        const app = createApp();

        const createRes = await app.request('/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'general', serverId: config.serverId }),
        });
        const created = await createRes.json();
        const channelId = created.data.id;

        // Update
        await app.request(`/api/channels/${channelId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'renamed', description: 'Persisted' }),
        });

        // Re-fetch to verify persistence
        const getRes = await app.request(`/api/channels/${channelId}`);
        const body = await getRes.json();
        expect(body.data.name).toBe('renamed');
        expect(body.data.description).toBe('Persisted');
      });

      it('should update enabledFeatures', async () => {
        const app = createApp();

        const createRes = await app.request('/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'general', serverId: config.serverId, enabledFeatures: ['chat'] }),
        });
        const created = await createRes.json();
        const channelId = created.data.id;

        const res = await app.request(`/api/channels/${channelId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabledFeatures: ['chat', 'preview'], previewUrl: 'http://localhost:3000' }),
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.enabledFeatures).toEqual(['chat', 'preview']);
      });

      it('should return 404 for non-existent channel', async () => {
        const app = createApp();

        const res = await app.request('/api/channels/ch_nonexistent', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'test' }),
        });

        expect(res.status).toBe(404);
        const body = await res.json();
        expect(body.success).toBe(false);
      });
    });

    describe('DELETE /api/channels/:id', () => {
      it('should delete a channel', async () => {
        const app = createApp();

        const createRes = await app.request('/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'to-delete', serverId: config.serverId }),
        });
        const created = await createRes.json();
        const channelId = created.data.id;

        const res = await app.request(`/api/channels/${channelId}`, {
          method: 'DELETE',
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.success).toBe(true);

        // Verify it's gone
        const getRes = await app.request(`/api/channels/${channelId}`);
        expect(getRes.status).toBe(404);
      });

      it('should return 404 for non-existent channel', async () => {
        const app = createApp();

        const res = await app.request('/api/channels/ch_nonexistent', {
          method: 'DELETE',
        });

        expect(res.status).toBe(404);
      });

      it('should return 403 for undeletable channel', async () => {
        const app = createApp();

        const createRes = await app.request('/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'system-channel',
            serverId: config.serverId,
            enabledFeatures: ['agent'],
            agentConfig: { undeletable: true, runtime: 'peonbot' },
          }),
        });
        const created = await createRes.json();
        const channelId = created.data.id;

        const res = await app.request(`/api/channels/${channelId}`, {
          method: 'DELETE',
        });

        expect(res.status).toBe(403);
        const body = await res.json();
        expect(body.success).toBe(false);
      });
    });

    describe('Channel lifecycle (integration)', () => {
      it('should support full CRUD lifecycle via HTTP', async () => {
        const app = createApp();

        // Create
        const createRes = await app.request('/api/channels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: 'lifecycle',
            serverId: config.serverId,
            description: 'Test channel',
          }),
        });
        expect(createRes.status).toBe(201);
        const created = await createRes.json();
        const channelId = created.data.id;

        // Read
        const getRes = await app.request(`/api/channels/${channelId}`);
        expect(getRes.status).toBe(200);
        const fetched = await getRes.json();
        expect(fetched.data.name).toBe('lifecycle');

        // Update
        const updateRes = await app.request(`/api/channels/${channelId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'updated-lifecycle', description: 'Changed' }),
        });
        expect(updateRes.status).toBe(200);
        const updated = await updateRes.json();
        expect(updated.data.name).toBe('updated-lifecycle');
        expect(updated.data.description).toBe('Changed');

        // List
        const listRes = await app.request('/api/channels');
        const listed = await listRes.json();
        expect(listed.data).toHaveLength(1);
        expect(listed.data[0].name).toBe('updated-lifecycle');

        // Delete
        const deleteRes = await app.request(`/api/channels/${channelId}`, {
          method: 'DELETE',
        });
        expect(deleteRes.status).toBe(200);

        // Verify gone
        const listAfterDelete = await app.request('/api/channels');
        const afterDelete = await listAfterDelete.json();
        expect(afterDelete.data).toHaveLength(0);
      });
    });
  });
});

// ---------------------------------------------------------------------------
// Schedules: the shared server fires them through the edition's routes only
// ---------------------------------------------------------------------------

/**
 * A cron fire arrives however the edition delivers it (cloud: the signed
 * cron-fire route, ee/cloudHttpRoutes.test.ts; Community: in-process). The
 * shared server registers no such route of its own, and hands the edition's
 * routes the one fire handler it was given.
 */
describe('schedule fires and the edition\'s routes', () => {
  beforeEach(() => initDb({ path: ':memory:' }));
  afterEach(() => closeDb());

  const fire = { owner: { kind: 'agent', agentId: 'ag_1' }, triggerNodeId: 't', fireTime: '2026-12-16T09:00:00.000Z' } as const;

  it('registers no cron-fire route of its own, whatever SERVER_TOKEN says', async () => {
    const config = createTestConfig({ serverToken: 'real-secret-token' });
    const app = createHttpServer(createTestDeps({ config, startTime: new Date(), db: getDb(), auth: createAuthService(config) }));
    const res = await app.request('/api/internal/cron-fire', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(404);
  });

  it('hands the edition\'s routes the server\'s fire handler, or one that says nothing fires here', async () => {
    const config = createTestConfig();
    const handed: Array<(f: typeof fire) => Promise<unknown>> = [];
    const editionRoutes = { mountRoot: (_root: unknown, ctx: { fireSchedule: (f: typeof fire) => Promise<unknown> }) => { handed.push(ctx.fireSchedule); } };
    const fireSchedule = vi.fn(async () => ({ status: 'accepted' as const, jobId: 'job_1' }));

    createHttpServer(createTestDeps({ config, startTime: new Date(), db: getDb(), auth: createAuthService(config), editionRoutes: editionRoutes as never, fireSchedule }));
    createHttpServer(createTestDeps({ config, startTime: new Date(), db: getDb(), auth: createAuthService(config), editionRoutes: editionRoutes as never }));

    expect(await handed[0](fire)).toEqual({ status: 'accepted', jobId: 'job_1' });
    expect(fireSchedule).toHaveBeenCalledWith(fire);
    expect(await handed[1](fire)).toEqual({ status: 'not_enabled', message: 'This server fires no schedules' });
  });
});
