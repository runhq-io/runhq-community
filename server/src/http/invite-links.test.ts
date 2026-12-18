/**
 * Invite Links Tests
 *
 * Invite links are managed entirely by the cloud API (PostgreSQL).
 * The server proxies create/list/delete to the cloud API and returns
 * errors if the cloud API is unavailable or not configured.
 *
 * Background: The original bug (fTl17f68) was caused by the server
 * silently falling back to local SQLite when the cloud API proxy failed.
 * These locally-created links were invisible to the cloud API join flow,
 * producing "Invite link not found" errors for users.
 */

import { randomBytes } from 'node:crypto';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createHttpServer } from './server.js';
import { initDb, closeDb, getDb } from '../db/index.js';
import { RoleService } from '../services/RoleService.js';
import { ChannelService } from '../services/ChannelService.js';
import { AgentService } from '../services/AgentService.js';
import { ServerSettingsService } from '../services/ServerSettingsService.js';
import { ChatChannelService } from '../services/ChatChannelService.js';
import { ServerEventBus } from '../events/ServerEventBus.js';
import type { AuthService, AuthResult } from '../auth/index.js';
import type { Config } from '../config.js';
import { unconfiguredTaskStore } from '../edition/testing/testEdition.js';

/** This server's cloud token (wst_…), made per run. */
const SERVER_TOKEN = `wst_${randomBytes(16).toString('hex')}`;

// =============================================================================
// Test Helpers
// =============================================================================

function createTestConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 3001,
    host: '0.0.0.0',
    serverId: 'ws_test123',
    serverName: 'Test Server',
    authMode: 'cloud',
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

function createMockAuth(): AuthService {
  return {
    mode: 'cloud',
    networkRefusal: () => null,
    async authenticate(token: string | undefined): Promise<AuthResult> {
      if (!token) return { success: false, error: 'Token required' };
      const parts = token.split('_');
      if (parts.length < 3 || parts[0] !== 'user') {
        return { success: false, error: 'Invalid token format' };
      }
      const userId = parts[1];
      const cloudRole = parts.slice(2).join('_');
      return {
        success: true,
        userId,
        userName: userId,
        userEmail: `${userId}@test.com`,
        isOwner: cloudRole === 'owner',
      };
    },
  };
}

function jsonHeaders(token: string) {
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
}

const OWNER = 'user_alice_owner';

// =============================================================================
// Tests
// =============================================================================

describe('Invite Links', () => {
  let app: ReturnType<typeof createHttpServer>;

  afterEach(() => {
    closeDb();
    vi.restoreAllMocks();
  });

  function setupApp(configOverrides: Partial<Config> = {}) {
    const config = createTestConfig(configOverrides);
    initDb({ path: ':memory:' });
    const db = getDb();
    const channelService = new ChannelService(db);
    const roleService = new RoleService(db);
    roleService.ensureDefaultRoles(config.serverId);

    app = createHttpServer({
      canonicalTaskApi: unconfiguredTaskStore(),
      config,
      startTime: new Date(),
      db,
      auth: createMockAuth(),
      channelService,
      agentService: new AgentService(db, channelService),
      serverSettingsService: new ServerSettingsService(db),
      chatChannelService: new ChatChannelService(db),
      roleService,
      eventBus: new ServerEventBus(),
    });
  }

  // ===========================================================================
  // No cloud API configured → 501
  // ===========================================================================

  describe('without cloud API configuration', () => {
    it('should return 501 for create when cloud API is not configured', async () => {
      setupApp({ cloudApiUrl: null, serverToken: null });

      const res = await app.request('/api/invite-links', {
        method: 'POST',
        headers: jsonHeaders(OWNER),
        body: JSON.stringify({ expiresIn: 3600 }),
      });
      expect(res.status).toBe(501);
      const body = await res.json() as any;
      expect(body.error).toContain('cloud API');
    });

    it('should return 501 for list when cloud API is not configured', async () => {
      setupApp({ cloudApiUrl: null, serverToken: null });

      const res = await app.request('/api/invite-links', {
        headers: { Authorization: `Bearer ${OWNER}` },
      });
      expect(res.status).toBe(501);
    });

    it('should return 501 for delete when cloud API is not configured', async () => {
      setupApp({ cloudApiUrl: null, serverToken: null });

      const res = await app.request('/api/invite-links/il_test', {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${OWNER}` },
      });
      expect(res.status).toBe(501);
    });
  });

  // ===========================================================================
  // Cloud API proxy — success
  // ===========================================================================

  describe('cloud API proxy success', () => {
    it('should proxy invite link creation to cloud API', async () => {
      setupApp({
        cloudApiUrl: 'https://console.example.test',
        serverToken: SERVER_TOKEN,
      });

      const mockCloudResponse = {
        success: true,
        inviteLink: {
          id: 'il_cloud123',
          code: 'AbCdEfGhIj', // 10-char nanoid from cloud API
          expiresAt: new Date(Date.now() + 3600_000).toISOString(),
          maxUses: null,
          uses: 0,
          createdAt: new Date().toISOString(),
        },
      };

      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify(mockCloudResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const res = await app.request('/api/invite-links', {
        method: 'POST',
        headers: jsonHeaders(OWNER),
        body: JSON.stringify({ expiresIn: 3600 }),
      });

      expect(res.status).toBe(201);
      const body = await res.json() as any;
      expect(body.success).toBe(true);
      expect(body.inviteLink.code).toBe('AbCdEfGhIj');
    });

    it('should forward cloud API error responses', async () => {
      setupApp({
        cloudApiUrl: 'https://console.example.test',
        serverToken: SERVER_TOKEN,
      });

      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Invalid server token' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const res = await app.request('/api/invite-links', {
        method: 'POST',
        headers: jsonHeaders(OWNER),
        body: JSON.stringify({ expiresIn: 3600 }),
      });

      expect(res.status).toBe(401);
      const body = await res.json() as any;
      expect(body.success).toBe(false);
      expect(body.error).toBe('Invalid server token');
    });
  });

  // ===========================================================================
  // Cloud API proxy — network failures must return 502, never fall back
  // ===========================================================================

  describe('cloud API network failures return 502', () => {
    it('should return 502 when create proxy fails', async () => {
      setupApp({
        cloudApiUrl: 'https://console.example.test',
        serverToken: SERVER_TOKEN,
      });

      vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(
        new Error('fetch failed: ECONNREFUSED'),
      );

      const res = await app.request('/api/invite-links', {
        method: 'POST',
        headers: jsonHeaders(OWNER),
        body: JSON.stringify({ expiresIn: 3600 }),
      });

      expect(res.status).toBe(502);
      const body = await res.json() as any;
      expect(body.success).toBe(false);
      expect(body.error).toContain('cloud API unavailable');
    });

    it('should return 502 when list proxy fails', async () => {
      setupApp({
        cloudApiUrl: 'https://console.example.test',
        serverToken: SERVER_TOKEN,
      });

      vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(
        new Error('fetch failed: ETIMEDOUT'),
      );

      const res = await app.request('/api/invite-links', {
        headers: { Authorization: `Bearer ${OWNER}` },
      });

      expect(res.status).toBe(502);
      const body = await res.json() as any;
      expect(body.success).toBe(false);
      expect(body.error).toContain('cloud API unavailable');
    });

    it('should return error when list gets non-ok from cloud API', async () => {
      setupApp({
        cloudApiUrl: 'https://console.example.test',
        serverToken: SERVER_TOKEN,
      });

      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Server not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const res = await app.request('/api/invite-links', {
        headers: { Authorization: `Bearer ${OWNER}` },
      });

      expect(res.status).toBe(404);
      const body = await res.json() as any;
      expect(body.success).toBe(false);
    });

    it('should return 502 when delete proxy fails', async () => {
      setupApp({
        cloudApiUrl: 'https://console.example.test',
        serverToken: SERVER_TOKEN,
      });

      vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(
        new Error('fetch failed: ECONNRESET'),
      );

      const res = await app.request('/api/invite-links/il_somelink', {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${OWNER}` },
      });

      expect(res.status).toBe(502);
      const body = await res.json() as any;
      expect(body.success).toBe(false);
      expect(body.error).toContain('cloud API unavailable');
    });

    it('should return error when delete gets non-ok from cloud API', async () => {
      setupApp({
        cloudApiUrl: 'https://console.example.test',
        serverToken: SERVER_TOKEN,
      });

      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const res = await app.request('/api/invite-links/il_somelink', {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${OWNER}` },
      });

      expect(res.status).toBe(404);
      const body = await res.json() as any;
      expect(body.success).toBe(false);
    });
  });
});
