/**
 * Tests for GET /admin-list — the workspace-side read endpoint used by BE's
 * admin-mirror backfill. Exercises the auth properties:
 *   - 401 without a token
 *   - 401 with a token signed by a different Ed25519 key
 *   - 401 with a token whose scope isn't "server:connect"
 *   - 403 with a valid token whose serverId claim doesn't match this server
 *   - 200 with a correctly-scoped token and matching serverId
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SignJWT, importPKCS8 } from 'jose';
import { createHttpServer, type HttpServerDeps } from './server.js';
import { initDb, closeDb, getDb } from '../db/index.js';
import { createAuthService } from '../auth/index.js';
import { ChannelService } from '../services/ChannelService.js';
import { AgentService } from '../services/AgentService.js';
import { ServerSettingsService } from '../services/ServerSettingsService.js';
import { ChatChannelService } from '../services/ChatChannelService.js';
import { RoleService } from '../services/RoleService.js';
import type { Config } from '../config.js';
import { generateKeyPairSync } from 'node:crypto';
import { unconfiguredTaskStore } from '../edition/testing/testEdition.js';

const TEST_SERVER_ID = 'ws_admin_list_test';

// The cloud's session-signing keypair, made per run: this workspace verifies with its public half.
const { privateKey: TEST_PRIVATE_PEM, publicKey: TEST_PUBLIC_PEM } = generateKeyPairSync('ed25519', {
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 0,
    host: '127.0.0.1',
    serverId: TEST_SERVER_ID,
    serverName: 'Admin List Test',
    authMode: 'cloud',
    staticToken: null,
    cloudApiUrl: 'https://cloud.invalid',
    serverToken: null,
    serverSessionPublicKey: TEST_PUBLIC_PEM,
    databasePath: ':memory:',
    dataDir: './data-test-admin-list',
    apiUrl: null,
    publicUrl: null,
    previewDomain: null,
    clientUrl: null,
    previewWidgetJsUrl: null,
    ...overrides,
  } as Config;
}

async function mintEdDSA(payload: Record<string, unknown>, privatePem: string): Promise<string> {
  const key = await importPKCS8(privatePem, 'EdDSA');
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'EdDSA' })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(key);
}

describe('GET /admin-list auth', () => {
  let app: ReturnType<typeof createHttpServer>;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    const db = getDb();
    const config = makeConfig();
    const auth = createAuthService(config);
    const roleService = new RoleService(db);
    roleService.ensureDefaultRoles(config.serverId);

    const channelService = new ChannelService(db);
    const deps: HttpServerDeps = {
      canonicalTaskApi: unconfiguredTaskStore(),
      config,
      startTime: new Date(),
      db,
      auth,
      channelService,
      agentService: new AgentService(db, channelService),
      serverSettingsService: new ServerSettingsService(db),
      chatChannelService: new ChatChannelService(db),
      roleService,
    };
    app = createHttpServer(deps);
  });

  afterEach(() => {
    closeDb();
  });

  it('401 without Authorization header', async () => {
    const res = await app.request('/admin-list');
    expect(res.status).toBe(401);
  });

  it('401 when token is signed with a different Ed25519 key', async () => {
    // Generate a throwaway keypair — the workspace has no reason to trust it.
    const attacker = generateKeyPairSync('ed25519');
    const attackerPem = attacker.privateKey.export({ format: 'pem', type: 'pkcs8' }) as string;
    const bad = await mintEdDSA(
      { userId: 'u_test', scope: 'server:connect', serverId: TEST_SERVER_ID },
      attackerPem,
    );
    const res = await app.request('/admin-list', {
      headers: { Authorization: `Bearer ${bad}` },
    });
    expect(res.status).toBe(401);
  });

  it('401 when token scope is not server:connect', async () => {
    const wrongScope = await mintEdDSA(
      { userId: 'u_test', scope: 'preview:access', serverId: TEST_SERVER_ID },
      TEST_PRIVATE_PEM,
    );
    const res = await app.request('/admin-list', {
      headers: { Authorization: `Bearer ${wrongScope}` },
    });
    expect(res.status).toBe(401);
  });

  it('403 when token serverId does not match this workspace', async () => {
    const otherServer = await mintEdDSA(
      { userId: 'u_test', scope: 'server:connect', serverId: 'ws_some_other_workspace' },
      TEST_PRIVATE_PEM,
    );
    const res = await app.request('/admin-list', {
      headers: { Authorization: `Bearer ${otherServer}` },
    });
    expect(res.status).toBe(403);
  });

  it('200 with valid scope + matching serverId', async () => {
    const good = await mintEdDSA(
      { userId: 'u_test', scope: 'server:connect', serverId: TEST_SERVER_ID },
      TEST_PRIVATE_PEM,
    );
    const res = await app.request('/admin-list', {
      headers: { Authorization: `Bearer ${good}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { success: boolean; admins: string[] };
    expect(body.success).toBe(true);
    expect(Array.isArray(body.admins)).toBe(true);
  });
});
