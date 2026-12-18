/**
 * POST /tanks — default channel seeding
 *
 * Every new project starts with the `DEFAULT_PROJECT_CHANNELS` set from
 * @runhq/server-protocol: a `#general` chat room plus the todo / App / files
 * channels that back the workspace tabs. `#general` is the one row the channel
 * pane lists as a chat, so it must be created with the same `['chat']` feature
 * set a user-created chat channel gets — not the empty feature list the
 * tab-backing channels use.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DEFAULT_PROJECT_CHANNELS } from '@runhq/server-protocol';
import { createHttpServer } from '../server.js';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { ProjectService } from '../../services/TankService.js';
import { ChannelService } from '../../services/ChannelService.js';
import { AgentService } from '../../services/AgentService.js';
import { ServerSettingsService } from '../../services/ServerSettingsService.js';
import { ChatChannelService } from '../../services/ChatChannelService.js';
import { RoleService } from '../../services/RoleService.js';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import { createAuthService } from '../../auth/index.js';
import type { Config } from '../../config.js';
import { unconfiguredTaskStore } from '../../edition/testing/testEdition.js';

function createTestConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 3001,
    host: '0.0.0.0',
    serverId: 'ws_test_default_channels',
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

describe('POST /tanks — default channels', () => {
  let tmpBase: string;
  let prevBaseEnv: string | undefined;
  let app: ReturnType<typeof createHttpServer>;
  let channelService: ChannelService;
  let eventBus: ServerEventBus;
  const config = createTestConfig();

  beforeEach(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'projbase-'));
    prevBaseEnv = process.env.PROJECT_BASE_DIR;
    process.env.PROJECT_BASE_DIR = tmpBase;

    initDb({ path: ':memory:' });
    const db = getDb();
    channelService = new ChannelService(db);
    const agentService = new AgentService(db, channelService);
    const roleService = new RoleService(db);
    roleService.ensureDefaultRoles(config.serverId);
    const serverSettingsService = new ServerSettingsService(db);
    const chatChannelService = new ChatChannelService(db);
    const projectService = new ProjectService(db);
    eventBus = new ServerEventBus();

    app = createHttpServer({
      canonicalTaskApi: unconfiguredTaskStore(),
      config,
      startTime: new Date(),
      db,
      auth: createAuthService(config),
      channelService,
      agentService,
      serverSettingsService,
      chatChannelService,
      roleService,
      eventBus,
      projectService,
    });
  });

  afterEach(() => {
    closeDb();
    fs.rmSync(tmpBase, { recursive: true, force: true });
    if (prevBaseEnv === undefined) delete process.env.PROJECT_BASE_DIR;
    else process.env.PROJECT_BASE_DIR = prevBaseEnv;
  });

  async function createProject(name: string) {
    const res = await app.request('/api/tanks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    expect(res.status).toBe(201);
    return (await res.json() as any).data as { id: string; serverId: string };
  }

  it('seeds a #general chat room alongside the tab-backing channels', async () => {
    const project = await createProject('Demo');
    const channels = channelService.list(config.serverId, { projectId: project.id });

    const general = channels.find((ch) => ch.type === 'chat');
    expect(general).toBeDefined();
    expect(general!.name).toBe('general');
    // The same feature set a user-created chat channel gets, so the client
    // treats it as a chat room (isChatChannel) rather than an inert row.
    expect(general!.enabledFeatures).toEqual(['chat']);
    expect(general!.isPrivate).toBe(false);

    // The full default set, in declaration order — #general leads.
    expect(channels.map((ch) => [ch.type, ch.name])).toEqual(
      DEFAULT_PROJECT_CHANNELS.map((def) => [def.type, def.name.toLowerCase()]),
    );
    expect(DEFAULT_PROJECT_CHANNELS[0]).toMatchObject({ type: 'chat', name: 'general' });
  });

  it('gives every project its own #general, never a shared one', async () => {
    const a = await createProject('Alpha');
    const b = await createProject('Beta');
    const generalA = channelService.list(config.serverId, { projectId: a.id, type: 'chat' });
    const generalB = channelService.list(config.serverId, { projectId: b.id, type: 'chat' });
    expect(generalA).toHaveLength(1);
    expect(generalB).toHaveLength(1);
    expect(generalA[0].id).not.toBe(generalB[0].id);
  });

  it('broadcasts the seeded #general as a created channel so open clients list it immediately', async () => {
    const created: string[] = [];
    eventBus.on('channel:change', (ch, action) => {
      if (action === 'created' && ch.type === 'chat') created.push(ch.name);
    });
    await createProject('Demo');
    expect(created).toEqual(['general']);
  });
});
