/**
 * GET /api/chat/activity — which agent chats are active (a turn running,
 * automations armed): the Agent Chat button's count, read on connect. Held
 * to `view_channel`, as the `chat:activity` events are: a member never
 * counts, or learns of, a chat they cannot see.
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
import { ChatActivityHub } from '../../assistant/ChatActivityHub.js';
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

describe('GET /api/chat/activity', () => {
  let channelService: ChannelService;
  let roleService: RoleService;
  let serverId: string;
  let armed: Map<string, number>;

  function makeApp(chatActivity?: ChatActivityHub) {
    const config = createTestConfig();
    const db = getDb();
    return createHttpServer({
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
      ...(chatActivity ? { chatActivity } : {}),
    });
  }

  beforeEach(() => {
    serverId = createTestConfig().serverId;
    initDb({ path: ':memory:' });
    const db = getDb();
    channelService = new ChannelService(db);
    roleService = new RoleService(db);
    roleService.ensureDefaultRoles(serverId);
    armed = new Map();
  });

  afterEach(() => closeDb());

  it('answers every active chat the caller can see, and only those', async () => {
    const open = channelService.create({ name: 'open', serverId, enabledFeatures: ['chat', 'assistant'] });
    const hidden = channelService.create({ name: 'hidden', serverId, enabledFeatures: ['chat', 'assistant'] });
    const everyone = roleService.getEveryoneRole(serverId)!;
    roleService.setChannelOverride(hidden.id, { roleId: everyone.id, allow: {}, deny: { view_channel: true } });

    const hub = new ChatActivityHub({ armedCount: (id) => armed.get(id) ?? 0, armedCounts: () => armed, publish: () => {} });
    armed.set(hidden.id, 1);
    hub.setWorking(open.id, true);
    const app = makeApp(hub);

    const asMember = await app.request('/api/chat/activity', { headers: headers(MEMBER) });
    expect(asMember.status).toBe(200);
    expect(await asMember.json()).toEqual({ success: true, data: { [open.id]: { working: true, armed: 0 } } });

    const asOwner = await app.request('/api/chat/activity', { headers: headers(OWNER) });
    expect((await asOwner.json()).data).toEqual({
      [open.id]: { working: true, armed: 0 },
      [hidden.id]: { working: false, armed: 1 },
    });
  });

  it('503s on a server without the activity hub', async () => {
    const res = await makeApp().request('/api/chat/activity', { headers: headers(OWNER) });
    expect(res.status).toBe(503);
  });

  it('401s without a session', async () => {
    const res = await makeApp().request('/api/chat/activity');
    expect(res.status).toBe(401);
  });
});
