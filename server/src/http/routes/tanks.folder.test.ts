/**
 * POST /tanks — folderName behavior
 *
 * Verifies the route slugifies folderName, mkdirs $PROJECT_BASE_DIR/<slug>
 * before the DB insert (so a filesystem failure leaves no orphan project
 * record), and persists the full path as `startingFolder`. When folderName
 * is omitted the legacy `/app/data/home` fallback is preserved.
 *
 * Path-traversal characters are stripped by the shared `slugifyFolderName`
 * helper from @runhq/server-protocol — verified here at the route boundary
 * to make the trust contract explicit.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import { randomBytes } from 'crypto';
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

function createTestConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 3001,
    host: '0.0.0.0',
    serverId: 'ws_test_folder',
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

describe('POST /tanks — folderName behavior', () => {
  let tmpBase: string;
  let prevBaseEnv: string | undefined;
  let app: ReturnType<typeof createHttpServer>;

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
    const projectService = new ProjectService(db);
    const eventBus = new ServerEventBus();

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

  async function postTank(body: unknown) {
    const res = await app.request('/api/tanks', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as any };
  }

  it('creates folder under PROJECT_BASE_DIR and stores full path as startingFolder', async () => {
    const { status, json } = await postTank({ name: 'Demo', folderName: 'My Project!' });
    expect(status).toBe(201);
    const expectedPath = path.join(tmpBase, 'my-project');
    expect(json.data.startingFolder).toBe(expectedPath);
    expect(fs.statSync(expectedPath).isDirectory()).toBe(true);
  });

  it('strips path-traversal characters via slugifier (../etc → etc)', async () => {
    const { status, json } = await postTank({ name: 'Demo', folderName: '../etc' });
    expect(status).toBe(201);
    const expectedPath = path.join(tmpBase, 'etc');
    expect(json.data.startingFolder).toBe(expectedPath);
    expect(fs.statSync(expectedPath).isDirectory()).toBe(true);
    // Confirm nothing was written outside the base.
    expect(fs.existsSync(path.resolve(tmpBase, '..', 'etc'))).toBe(false);
  });

  it('rejects 400 when folderName slugifies to empty', async () => {
    const { status, json } = await postTank({ name: 'Demo', folderName: '...' });
    expect(status).toBe(400);
    expect(json.error).toMatch(/folder name/i);
  });

  it('derives a per-project folder from the name when folderName is omitted', async () => {
    // A project must never inherit the shared base dir as its startingFolder —
    // that made terminal tabs run from /app/data/home instead of the project
    // tree. With no folderName, the route slugifies the project name instead.
    const { status, json } = await postTank({ name: 'Legacy Project' });
    expect(status).toBe(201);
    const expectedPath = path.join(tmpBase, 'legacy-project');
    expect(json.data.startingFolder).toBe(expectedPath);
    expect(fs.statSync(expectedPath).isDirectory()).toBe(true);
  });

  it('uses an id-style folder when neither folderName nor name yields a slug', async () => {
    const { status, json } = await postTank({ name: '!!!' });
    expect(status).toBe(201);
    expect(json.data.startingFolder).toMatch(new RegExp(`${tmpBase.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}/project-[0-9a-f]{8}$`));
    expect(fs.statSync(json.data.startingFolder).isDirectory()).toBe(true);
  });

  it('is idempotent if the folder already exists', async () => {
    fs.mkdirSync(path.join(tmpBase, 'reused'), { recursive: true });
    const { status, json } = await postTank({ name: 'Demo', folderName: 'reused' });
    expect(status).toBe(201);
    expect(json.data.startingFolder).toBe(path.join(tmpBase, 'reused'));
  });
});

/**
 * POST /tanks — sandbox default-off, allowlist pre-seeded
 *
 * New projects land with `sandbox_enabled = 0` — the sandbox is opt-in from the
 * Sandbox UI section. Their allowlist is still pre-seeded with the Tier 2
 * dotfiles present in $HOME so that opting in later works without hand-building
 * an allowlist.
 */
describe('POST /tanks — sandbox default-off', () => {
  let tmpBase: string;
  let fakeHome: string;
  let prevBaseEnv: string | undefined;
  let prevHomeEnv: string | undefined;
  let app: ReturnType<typeof createHttpServer>;

  beforeEach(() => {
    tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'projbase-'));
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'fakehome-'));
    prevBaseEnv = process.env.PROJECT_BASE_DIR;
    prevHomeEnv = process.env.HOME;
    process.env.PROJECT_BASE_DIR = tmpBase;
    process.env.HOME = fakeHome;

    const config = createTestConfig();
    initDb({ path: ':memory:' });
    const db = getDb();
    const channelService = new ChannelService(db);
    const agentService = new AgentService(db, channelService);
    const roleService = new RoleService(db);
    roleService.ensureDefaultRoles(config.serverId);
    const serverSettingsService = new ServerSettingsService(db);
    const chatChannelService = new ChatChannelService(db);
    const projectService = new ProjectService(db);
    const eventBus = new ServerEventBus();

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
    fs.rmSync(fakeHome, { recursive: true, force: true });
    if (prevBaseEnv === undefined) delete process.env.PROJECT_BASE_DIR;
    else process.env.PROJECT_BASE_DIR = prevBaseEnv;
    if (prevHomeEnv === undefined) delete process.env.HOME;
    else process.env.HOME = prevHomeEnv;
  });

  async function postTank(body: unknown) {
    const res = await app.request('/api/tanks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as any };
  }

  async function getSandbox(projectId: string) {
    const res = await app.request(`/api/tanks/${projectId}/sandbox`);
    return { status: res.status, json: await res.json() as any };
  }

  it('leaves sandbox off by default and seeds Tier 2 dotfiles present in $HOME', async () => {
    // Plant a couple of Tier 2 files so the seeder has something to allowlist.
    fs.writeFileSync(path.join(fakeHome, '.gitconfig'), '[user]\n  name = test\n');
    fs.writeFileSync(path.join(fakeHome, '.bashrc'), 'export PS1="$ "\n');

    const created = await postTank({ name: 'SandboxedProject', folderName: 'sb' });
    expect(created.status).toBe(201);
    const projectId = created.json.data.id as string;

    const sb = await getSandbox(projectId);
    expect(sb.status).toBe(200);
    expect(sb.json.data.enabled).toBe(false);

    const hostPaths = (sb.json.data.allowlist as Array<{ hostPath: string; tier: number }>)
      .map((e) => e.hostPath);
    // realpath() may add /private prefix on macOS; match by basename.
    const baseNames = hostPaths.map((p) => path.basename(p));
    expect(baseNames).toContain('.gitconfig');
    expect(baseNames).toContain('.bashrc');

    // All seeded entries should be Tier 2.
    for (const entry of sb.json.data.allowlist) {
      expect(entry.tier).toBe(2);
    }
  });

  it('leaves sandbox off when no Tier 2 files exist in $HOME (allowlist empty)', async () => {
    // fakeHome is empty — seedTier2Defaults skips missing files.
    const created = await postTank({ name: 'NoDotfiles', folderName: 'nd' });
    expect(created.status).toBe(201);
    const projectId = created.json.data.id as string;

    const sb = await getSandbox(projectId);
    expect(sb.status).toBe(200);
    expect(sb.json.data.enabled).toBe(false);
    expect(sb.json.data.allowlist).toEqual([]);
  });

  it('skips .npmrc when it contains auth tokens', async () => {
    fs.writeFileSync(
      path.join(fakeHome, '.npmrc'),
      `//registry.npmjs.org/:_authToken=${randomBytes(18).toString('hex')}\n`,
    );

    const created = await postTank({ name: 'TokenNpmrc', folderName: 'tk' });
    expect(created.status).toBe(201);
    const projectId = created.json.data.id as string;

    const sb = await getSandbox(projectId);
    expect(sb.status).toBe(200);
    const baseNames = (sb.json.data.allowlist as Array<{ hostPath: string }>)
      .map((e) => path.basename(e.hostPath));
    expect(baseNames).not.toContain('.npmrc');
  });
});
