import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { createHttpServer, type HttpServerDeps } from '../server.js';
import { createTabLayoutRoutes } from './tabLayout.js';
import type { RouteDeps, Variables } from './deps.js';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { createAuthService } from '../../auth/index.js';
import { ChannelService } from '../../services/ChannelService.js';
import { AgentService } from '../../services/AgentService.js';
import { ServerSettingsService } from '../../services/ServerSettingsService.js';
import { ChatChannelService } from '../../services/ChatChannelService.js';
import { RoleService } from '../../services/RoleService.js';
import type { Config } from '../../config.js';
import { unconfiguredTaskStore } from '../../edition/testing/testEdition.js';

function createTestConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 3137,
    host: '0.0.0.0',
    serverId: 'ws_test',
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

function makeApp(config: Config) {
  const db = getDb();
  const channelService = new ChannelService(db);
  const deps: HttpServerDeps = {
    canonicalTaskApi: unconfiguredTaskStore(),
    config,
    startTime: new Date(),
    db,
    auth: createAuthService(config),
    channelService,
    agentService: new AgentService(db, channelService),
    serverSettingsService: new ServerSettingsService(db),
    chatChannelService: new ChatChannelService(db),
    roleService: new RoleService(db),
  };
  return createHttpServer(deps);
}

describe('tab-layout routes', () => {
  let config: Config;

  beforeEach(() => {
    config = createTestConfig();
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  it('GET returns null before any layout is saved', async () => {
    const app = makeApp(config);
    const res = await app.request('/api/projects/p1/tab-layout');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toBeNull();
  });

  it('PUT then GET returns the same sanitized layout', async () => {
    const app = makeApp(config);

    const putRes = await app.request('/api/projects/p1/tab-layout', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ openTabs: ['jobs', 'todo', 'bogus'], activeTab: 'todo' }),
    });
    expect(putRes.status).toBe(200);
    const putBody = await putRes.json();
    expect(putBody.success).toBe(true);
    expect(putBody.data).toEqual({ openTabs: ['jobs', 'todo', 'bogus'], activeTab: 'todo' });

    const getRes = await app.request('/api/projects/p1/tab-layout');
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    expect(getBody.data).toEqual({ openTabs: ['jobs', 'todo', 'bogus'], activeTab: 'todo' });
  });

  // The pinned set (which tools the client's pane shows, in the user's
  // order) is the user's own arrangement: the route must hand it to the
  // service as given, order intact, and hand it back on GET. It once
  // built the service payload by hand and left this field out — every pin
  // and every reorder silently reset on reload.
  it('PUT persists pinnedTabs and stripTabs in the order given, and GET returns them', async () => {
    const app = makeApp(config);
    const layout = {
      openTabs: ['preview', 'chat', 'jobs', 'todo'],
      activeTab: 'todo',
      selection: { kind: 'tab', tab: 'todo' },
      pinnedTabs: ['preview', 'chat', 'jobs'],
      stripTabs: ['preview', 'chat', 'jobs', 'deploy'],
      // The mark the client reads the strip by: forgotten here, every
      // arrangement would read back as the defaults on reload.
      stripArranged: true,
    };
    const putRes = await app.request('/api/projects/p1/tab-layout', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(layout),
    });
    expect(putRes.status).toBe(200);
    expect((await putRes.json()).data).toEqual(layout);

    const getRes = await app.request('/api/projects/p1/tab-layout');
    expect((await getRes.json()).data).toEqual(layout);
  });

  // Same regression, one list further on: the PUT route builds the service
  // payload field by field, so a list it forgets is dropped on every save. The cards are CARD ids
  // (`todo:open`), not tabs: the route must hand them over untouched, and an
  // id that begins with a retired tab id must come back as it went in.
  it('PUT persists dashboardCards in the order given, un-aliased, and GET returns them', async () => {
    const app = makeApp(config);
    const layout = {
      openTabs: ['jobs', 'todo'],
      activeTab: 'todo',
      selection: { kind: 'tab', tab: 'todo' },
      pinnedTabs: ['overview', 'jobs'],
      stripTabs: ['jobs', 'todo'],
      dashboardCards: ['jobs:active', 'pulls:x', 'todo:open'],
    };
    const putRes = await app.request('/api/projects/p1/tab-layout', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(layout),
    });
    expect(putRes.status).toBe(200);
    expect((await putRes.json()).data).toEqual(layout);

    const getRes = await app.request('/api/projects/p1/tab-layout');
    expect((await getRes.json()).data).toEqual(layout);
  });

  it('PUT with a malformed body returns 400', async () => {
    const app = makeApp(config);
    const res = await app.request('/api/projects/p1/tab-layout', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ openTabs: 'not-an-array', activeTab: 5 }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toBe('Invalid layout');
  });
});


/**
 * Who may read and write their OWN tab layout.
 *
 * The row is per-user UI state keyed by userId and a caller can only ever
 * reach their own, so the gate is `view_channel` — anyone who can see the
 * workspace at all. It used to be `manage_project`, which every non-admin
 * member lacks: their GET 403'd and their layout silently reset on reload.
 */
describe('tab-layout routes — permission gate', () => {
  let config: Config;

  beforeEach(() => {
    // Auth ON, so the permission helpers actually consult the role service.
    config = createTestConfig({ authMode: 'token' });
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  /** An app whose caller is an identified, non-owner member holding `perms`. */
  function appFor(perms: Record<string, boolean>) {
    const deps = {
      config,
      db: getDb(),
      roleService: {
        resolveAgentPermissions: () => perms,
        hasPermission: () => false,
        hasAgentPermission: () => false,
      },
    } as unknown as RouteDeps;
    const app = new Hono<{ Variables: Variables }>();
    // Stand in for the auth middleware.
    app.use('*', async (c, next) => {
      c.set('userId', 'u1');
      c.set('isOwner', false);
      await next();
    });
    app.route('', createTabLayoutRoutes(deps));
    return app;
  }

  function put(app: ReturnType<typeof appFor>, body: unknown) {
    return app.request('/projects/p1/tab-layout', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('lets a member without manage_project read and write their own layout', async () => {
    const app = appFor({ view_channel: true, manage_project: false });

    const putRes = await put(app, {
      openTabs: ['commits'],
      activeTab: 'commits',
      selection: { kind: 'chat', channelId: 'c1' },
    });
    expect(putRes.status).toBe(200);
    expect((await putRes.json()).data.selection).toEqual({ kind: 'chat', channelId: 'c1' });

    const getRes = await app.request('/projects/p1/tab-layout');
    expect(getRes.status).toBe(200);
    const body = await getRes.json();
    expect(body.data).toEqual({
      openTabs: ['commits'],
      activeTab: 'commits',
      selection: { kind: 'chat', channelId: 'c1' },
    });
  });

  it('still rejects a caller without view_channel', async () => {
    const app = appFor({ manage_project: true, view_channel: false });
    expect((await app.request('/projects/p1/tab-layout')).status).toBe(403);
    expect((await put(app, { openTabs: ['jobs'], activeTab: 'jobs' })).status).toBe(403);
  });

  it('allows an administrator', async () => {
    const app = appFor({ administrator: true });
    expect((await put(app, { openTabs: ['jobs'], activeTab: 'jobs' })).status).toBe(200);
  });

  it('accepts a legacy body with no selection (older clients)', async () => {
    const app = appFor({ view_channel: true });
    const res = await put(app, { openTabs: ['jobs'], activeTab: 'jobs' });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ openTabs: ['jobs'], activeTab: 'jobs' });
  });

  it('still rejects a malformed body (the legacy validation is unchanged)', async () => {
    const app = appFor({ view_channel: true });
    const res = await put(app, { openTabs: 'not-an-array', activeTab: 5 });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Invalid layout');
  });
});


/**
 * The bulk read: every layout the CALLER has on this server, in one request.
 *
 * It exists because a dashboard draws a card per project on first paint and
 * has to know each project's enabled tools and card order, while the
 * per-project GET is lazy by design. It is the same per-user UI state behind
 * the same `view_channel` gate — and, crucially, it takes no user parameter:
 * the rows are selected by the authenticated `userId`, so there is no way to
 * ask it for someone else's arrangement.
 */
describe('tab-layout routes — bulk read', () => {
  let config: Config;

  beforeEach(() => {
    config = createTestConfig({ authMode: 'token' });
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  /** An app whose caller is `userId`, a non-owner member holding `perms`. */
  function appAs(userId: string, perms: Record<string, boolean> = { view_channel: true }) {
    const deps = {
      config,
      db: getDb(),
      roleService: {
        resolveAgentPermissions: () => perms,
        hasPermission: () => false,
        hasAgentPermission: () => false,
      },
    } as unknown as RouteDeps;
    const app = new Hono<{ Variables: Variables }>();
    app.use('*', async (c, next) => {
      c.set('userId', userId);
      c.set('isOwner', false);
      await next();
    });
    app.route('', createTabLayoutRoutes(deps));
    return app;
  }

  function save(app: ReturnType<typeof appAs>, projectId: string, body: unknown) {
    return app.request(`/projects/${projectId}/tab-layout`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('returns every project the caller has saved, keyed by project id', async () => {
    const app = appAs('u1');
    await save(app, 'p1', {
      openTabs: ['jobs'], activeTab: 'jobs',
      stripTabs: ['jobs', 'todo'], dashboardCards: ['todo:open', 'jobs:active'],
    });
    await save(app, 'p2', { openTabs: ['deploy'], activeTab: 'deploy', stripTabs: ['deploy'] });

    const res = await app.request('/projects/tab-layouts');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toEqual({
      p1: {
        openTabs: ['jobs'], activeTab: 'jobs',
        stripTabs: ['jobs', 'todo'], dashboardCards: ['todo:open', 'jobs:active'],
      },
      p2: { openTabs: ['deploy'], activeTab: 'deploy', stripTabs: ['deploy'] },
    });
  });

  it('returns an empty map, not an error, when the caller has saved nothing', async () => {
    const res = await appAs('u1').request('/projects/tab-layouts');
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({});
  });

  it('returns only rows that belong to the caller', async () => {
    // Two members of the same workspace, each with their own arrangement of
    // the same project. The bulk read is scoped by the authenticated user,
    // so neither sees the other's — it is UI state, and it is theirs.
    await save(appAs('u1'), 'p1', { openTabs: ['jobs'], activeTab: 'jobs', dashboardCards: ['todo:open'] });
    await save(appAs('u2'), 'p1', { openTabs: ['todo'], activeTab: 'todo', dashboardCards: ['jobs:active'] });
    await save(appAs('u2'), 'p_theirs', { openTabs: ['files'], activeTab: 'files' });

    const body = await (await appAs('u1').request('/projects/tab-layouts')).json();
    expect(Object.keys(body.data)).toEqual(['p1']);
    expect(body.data.p1).toEqual({ openTabs: ['jobs'], activeTab: 'jobs', dashboardCards: ['todo:open'] });
  });

  it('is gated by view_channel, exactly like the per-project routes', async () => {
    const app = appAs('u1', { manage_project: true, view_channel: false });
    expect((await app.request('/projects/tab-layouts')).status).toBe(403);
    expect((await appAs('u1', { administrator: true }).request('/projects/tab-layouts')).status).toBe(200);
  });

  // The literal path and the parameterised one live side by side: neither
  // may swallow the other. A project that is literally called `tab-layouts`
  // is the adversarial case for the pair.
  it('does not shadow, and is not shadowed by, the per-project route', async () => {
    const app = appAs('u1');
    await save(app, 'tab-layouts', { openTabs: ['files'], activeTab: 'files' });

    // The per-project GET still answers with ONE layout…
    const one = await (await app.request('/projects/tab-layouts/tab-layout')).json();
    expect(one.data).toEqual({ openTabs: ['files'], activeTab: 'files' });

    // …and the bulk GET still answers with the MAP.
    const all = await (await app.request('/projects/tab-layouts')).json();
    expect(all.data).toEqual({ 'tab-layouts': { openTabs: ['files'], activeTab: 'files' } });
  });
});
