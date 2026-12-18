/**
 * GET /api/assistant/turns/:turnId/trace — the trace behind a room turn,
 * for a reader who opened the room after it ran. It carries the turn's tool
 * inputs and results, so it is held to `view_channel` on the room the turn
 * ran in: a member who cannot read the room cannot read its turns.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHttpServer } from '../server.js';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { RoleService } from '../../services/RoleService.js';
import { ChannelService } from '../../services/ChannelService.js';
import { AgentService } from '../../services/AgentService.js';
import { ServerSettingsService } from '../../services/ServerSettingsService.js';
import { ChatChannelService } from '../../services/ChatChannelService.js';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import { TurnTraceStore } from '../../assistant/TurnTraceStore.js';
import type { AuthService, AuthResult } from '../../auth/index.js';
import type { Config } from '../../config.js';
import { unconfiguredTaskStore } from '../../edition/testing/testEdition.js';

const OWNER = 'alice';
const MEMBER = 'charlie';

function createTestConfig(): Config {
  return {
    port: 3001, host: '0.0.0.0', serverId: 'ws_test123', serverName: 'Test Server', authMode: 'cloud',
    staticToken: null, cloudApiUrl: null, serverToken: null, serverSessionPublicKey: null, databasePath: ':memory:',
    dataDir: './data', apiUrl: null, anthropicApiKey: null, publicUrl: null, previewDomain: null, clientUrl: null,
    previewWidgetJsUrl: null, version: '0.1.0', flags: { WORKFLOWS_V1: false }, workflowsServiceAuthToken: null,
    workflowSecretsAllowlist: [],
  } as Config;
}

/** Tokens are user ids; the owner is Alice. */
function createMockAuth(): AuthService {
  return {
    mode: 'cloud',
    networkRefusal: () => null,
    async authenticate(token: string | undefined): Promise<AuthResult> {
      if (token !== OWNER && token !== MEMBER) return { success: false, error: 'Invalid token' };
      return { success: true, userId: token, userName: token, userEmail: `${token}@test.com`, isOwner: token === OWNER };
    },
  };
}

const headers = (token: string) => ({ Authorization: `Bearer ${token}` });

describe('GET /api/assistant/turns/:turnId/trace', () => {
  let app: ReturnType<typeof createHttpServer>;
  let channelService: ChannelService;
  let roleService: RoleService;
  let traces: TurnTraceStore;
  let serverId: string;

  beforeEach(() => {
    const config = createTestConfig();
    serverId = config.serverId;
    initDb({ path: ':memory:' });
    const db = getDb();
    channelService = new ChannelService(db);
    roleService = new RoleService(db);
    roleService.ensureDefaultRoles(serverId);
    traces = new TurnTraceStore(db);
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
      turnTraceStore: traces,
    });
  });

  afterEach(() => closeDb());

  const get = (token: string, turnId: string) => app.request(`/api/assistant/turns/${turnId}/trace`, { headers: headers(token) });

  it('returns the turn\'s events in order, with its room and agent, to a reader who can view the room', async () => {
    const room = channelService.create({ name: 'general', serverId, enabledFeatures: ['chat', 'assistant'] });
    traces.append('turn_1', room.id, 'ae_1', { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } });
    traces.append('turn_1', room.id, 'ae_1', { type: 'result', subtype: 'success' });

    const res = await get(MEMBER, 'turn_1');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      data: {
        turnId: 'turn_1',
        channelId: room.id,
        agentId: 'ae_1',
        events: [
          { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } },
          { type: 'result', subtype: 'success' },
        ],
      },
    });
  });

  it('404s an unknown turn', async () => {
    const res = await get(OWNER, 'turn_nope');
    expect(res.status).toBe(404);
  });

  it('403s a member who cannot view the room the turn ran in; the owner still can', async () => {
    const room = channelService.create({ name: 'leads', serverId, enabledFeatures: ['chat', 'assistant'] });
    const everyone = roleService.getEveryoneRole(serverId)!;
    roleService.setChannelOverride(room.id, { roleId: everyone.id, allow: {}, deny: { view_channel: true } });
    traces.append('turn_2', room.id, 'ae_1', { type: 'result', subtype: 'success' });

    expect((await get(MEMBER, 'turn_2')).status).toBe(403);
    expect((await get(OWNER, 'turn_2')).status).toBe(200);
  });

  it('401s without a session', async () => {
    const res = await app.request('/api/assistant/turns/turn_1/trace');
    expect(res.status).toBe(401);
  });
});
