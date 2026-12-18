/**
 * `/projects/:id/setup/analyze-*` on the shared server — the wands every
 * edition has (Preview, Deploy). The paid modules' wands (the SDK's stack
 * detection, Analytics' progression) are the cloud edition's to mount
 * (ee/paidModules.ts), so a server built without them does not answer at
 * those URLs at all.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHttpServer } from '../server.js';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { RoleService } from '../../services/RoleService.js';
import { ChannelService } from '../../services/ChannelService.js';
import { ChatChannelService } from '../../services/ChatChannelService.js';
import { AgentService } from '../../services/AgentService.js';
import { ServerSettingsService } from '../../services/ServerSettingsService.js';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import type { AuthService, AuthResult } from '../../auth/index.js';
import type { Config } from '../../config.js';
import { unconfiguredTaskStore } from '../../edition/testing/testEdition.js';

const OWNER = 'alice';
const SERVER_ID = 'ws_test123';
const PROJECT_ID = 'proj_1';

function createTestConfig(): Config {
  return {
    port: 3001, host: '0.0.0.0', serverId: SERVER_ID, serverName: 'Test Server', authMode: 'cloud',
    staticToken: null, cloudApiUrl: null, serverToken: null, serverSessionPublicKey: null, databasePath: ':memory:',
    dataDir: './data', apiUrl: null, anthropicApiKey: null, publicUrl: null, previewDomain: null, clientUrl: null,
    previewWidgetJsUrl: null, version: '0.1.0', flags: { WORKFLOWS_V1: false }, workflowsServiceAuthToken: null,
    workflowSecretsAllowlist: [],
  } as Config;
}

function createMockAuth(): AuthService {
  return {
    mode: 'cloud',
    networkRefusal: () => null,
    async authenticate(token: string | undefined): Promise<AuthResult> {
      if (token !== OWNER) return { success: false, error: 'Invalid token' };
      return { success: true, userId: token, userName: token, userEmail: `${token}@test.com`, isOwner: true };
    },
  };
}

describe('the shared server’s wand routes', () => {
  let app: ReturnType<typeof createHttpServer>;
  const analyzePreview = vi.fn();

  beforeEach(() => {
    initDb({ path: ':memory:' });
    const db = getDb();
    const channelService = new ChannelService(db);
    const roleService = new RoleService(db);
    roleService.ensureDefaultRoles(SERVER_ID);
    analyzePreview.mockReset().mockResolvedValue({ terminalCommands: [], browserUrl: null, rationale: '' });
    app = createHttpServer({
      canonicalTaskApi: unconfiguredTaskStore(),
      config: createTestConfig(),
      startTime: new Date(),
      db,
      auth: createMockAuth(),
      channelService,
      agentService: new AgentService(db, channelService),
      serverSettingsService: new ServerSettingsService(db),
      chatChannelService: new ChatChannelService(db),
      roleService,
      eventBus: new ServerEventBus(),
      projectSetupService: { analyzePreview, analyzeDeploy: vi.fn() } as never,
    });
  });
  afterEach(() => closeDb());

  const post = (url: string) =>
    app.request(`/api/projects/${PROJECT_ID}${url}`, { method: 'POST', headers: { Authorization: `Bearer ${OWNER}` } });

  it('answers the Preview wand', async () => {
    expect((await post('/setup/analyze-preview')).status).toBe(200);
    expect(analyzePreview).toHaveBeenCalledWith(PROJECT_ID);
  });

  it('has no SDK stack detection — that is the cloud edition’s', async () => {
    expect((await post('/setup/analyze-sdk-platform')).status).toBe(404);
  });

  it('has no progression proposal — that is the cloud edition’s Analytics', async () => {
    expect((await post('/analytics/propose-progression')).status).toBe(404);
  });
});
