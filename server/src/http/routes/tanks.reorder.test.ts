/**
 * POST /tanks/reorder — the persisted project order.
 *
 * The order the user drags into place in the UI is stored as each project's
 * `sortOrder` (position in the submitted array), and it is what every
 * canonical project list renders in — the sidebar, the dashboard grid, the
 * server-settings list.
 *
 * Two properties matter beyond "it writes the order":
 *   - the write is SCOPED to the connected server, so a foreign id in the body
 *     can't have its order rewritten by this server's list, and
 *   - the moved projects are BROADCAST, so other connected sessions re-sort
 *     immediately instead of holding the old order until they refetch.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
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

const SERVER_ID = 'ws_test_reorder';

function createTestConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 3001,
    host: '0.0.0.0',
    serverId: SERVER_ID,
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

describe('POST /tanks/reorder', () => {
  let tmpBase: string;
  let prevBaseEnv: string | undefined;
  let app: ReturnType<typeof createHttpServer>;
  let projectService: ProjectService;
  let updatedEvents: string[];

  beforeEach(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'projbase-'));
    prevBaseEnv = process.env.PROJECT_BASE_DIR;
    process.env.PROJECT_BASE_DIR = tmpBase;

    const config = createTestConfig();
    initDb({ path: ':memory:' });
    const db = getDb();
    const channelService = new ChannelService(db);
    const agentService = new AgentService(db, channelService);
    const roleService = new RoleService(db);
    roleService.ensureDefaultRoles(config.serverId);
    const serverSettingsService = new ServerSettingsService(db);
    const chatChannelService = new ChatChannelService(db);
    projectService = new ProjectService(db);
    const eventBus = new ServerEventBus();

    updatedEvents = [];
    eventBus.on('project:change', (project: { id: string }, action: string) => {
      if (action === 'updated') updatedEvents.push(project.id);
    });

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

  async function createProject(name: string): Promise<string> {
    const res = await app.request('/api/tanks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    const json = (await res.json()) as any;
    return json.data.id as string;
  }

  async function reorder(tankIds: unknown) {
    const res = await app.request('/api/tanks/reorder', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tankIds }),
    });
    return { status: res.status, json: (await res.json()) as any };
  }

  /** Project ids in the order the list endpoint serves them. */
  const listedOrder = () => projectService.list(SERVER_ID).map((p) => p.id);

  it('stores the submitted order and serves the list in it', async () => {
    const a = await createProject('Alpha');
    const b = await createProject('Bravo');
    const c = await createProject('Charlie');

    const { status, json } = await reorder([c, a, b]);
    expect(status).toBe(200);
    expect(json.success).toBe(true);
    expect(listedOrder()).toEqual([c, a, b]);
    expect(projectService.get(c)!.sortOrder).toBe(0);
    expect(projectService.get(b)!.sortOrder).toBe(2);
  });

  it('broadcasts every moved project so other clients re-sort', async () => {
    const a = await createProject('Alpha');
    const b = await createProject('Bravo');
    updatedEvents = [];
    await reorder([b, a]);
    expect(updatedEvents.sort()).toEqual([a, b].sort());
  });

  it('ignores ids that belong to another server', async () => {
    const a = await createProject('Alpha');
    const b = await createProject('Bravo');
    // A project on a DIFFERENT server must not be reordered by this one, and
    // its presence must not shift the local projects' positions either. Its
    // sortOrder is deliberately one this request would overwrite.
    const foreign = projectService.create({ serverId: 'ws_other', name: 'Foreign', sortOrder: 7 } as never);

    const { status } = await reorder([b, foreign.id, a]);
    expect(status).toBe(200);
    expect(projectService.get(foreign.id)!.sortOrder).toBe(7);
    expect(projectService.get(foreign.id)!.serverId).toBe('ws_other');
    expect(listedOrder()).toEqual([b, a]);
    // Only this server's projects are announced.
    expect(updatedEvents).not.toContain(foreign.id);
  });

  it('rejects a body that is not an array of ids', async () => {
    const a = await createProject('Alpha');
    expect((await reorder('nope')).status).toBe(400);
    expect((await reorder([a, 42])).status).toBe(400);
    expect((await reorder([a, { id: a }])).status).toBe(400);
    // Nothing was touched by any of the rejected calls.
    expect(projectService.get(a)!.sortOrder).toBe(0);
    expect(updatedEvents).toEqual([]);
  });

  it('accepts an empty list as a no-op', async () => {
    const a = await createProject('Alpha');
    const { status } = await reorder([]);
    expect(status).toBe(200);
    expect(listedOrder()).toEqual([a]);
    expect(updatedEvents).toEqual([]);
  });
});
