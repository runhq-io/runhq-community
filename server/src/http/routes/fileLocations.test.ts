import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Database } from 'better-sqlite3';
import { createHttpServer, type HttpServerDeps } from '../server.js';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { createAuthService } from '../../auth/index.js';
import { ChannelService } from '../../services/ChannelService.js';
import { AgentService } from '../../services/AgentService.js';
import { ServerSettingsService } from '../../services/ServerSettingsService.js';
import { ChatChannelService } from '../../services/ChatChannelService.js';
import { RoleService } from '../../services/RoleService.js';
import {
  FileLocationVisitsService,
  MAX_STORED_LOCATIONS,
  MAX_SUGGESTED_LOCATIONS,
  normalizeLocationPath,
} from '../../services/FileLocationVisitsService.js';
import type { Config } from '../../config.js';
import { unconfiguredTaskStore } from '../../edition/testing/testEdition.js';

function createTestConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 3151,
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

const sqliteHandle = (): Database => (getDb() as unknown as { $client: Database }).$client;

const HOUR = 60 * 60 * 1000;
const dir = (path: string) => ({ path, isDirectory: true });
const file = (path: string) => ({ path, isDirectory: false });

describe('file location routes', () => {
  let config: Config;
  beforeEach(() => {
    config = createTestConfig();
    initDb({ path: ':memory:' });
  });
  afterEach(() => closeDb());

  const visit = (app: ReturnType<typeof makeApp>, body: unknown) =>
    app.request('/api/me/file-locations/visits', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('lists nothing before any visit', async () => {
    const res = await makeApp(config).request('/api/me/file-locations');
    expect(res.status).toBe(200);
    expect((await res.json()).data.locations).toEqual([]);
  });

  it('counts visits, canonicalising the path, and answers with the list', async () => {
    const app = makeApp(config);
    await visit(app, { path: '/srv/logs/', isDirectory: true });
    const res = await visit(app, { path: '/app//notes.txt', isDirectory: false });
    expect((await res.json()).data.locations).toEqual([file('/app/notes.txt'), dir('/srv/logs')]);
    await visit(app, { path: '/srv/logs', isDirectory: true });
    await visit(app, { path: '/srv/logs', isDirectory: true });
    const list = await (await app.request('/api/me/file-locations')).json();
    expect(list.data.locations).toEqual([dir('/srv/logs'), file('/app/notes.txt')]);
  });

  it('refuses a relative path, a non-boolean isDirectory, or no body', async () => {
    const app = makeApp(config);
    expect((await visit(app, { path: 'src/index.ts', isDirectory: false })).status).toBe(400);
    expect((await visit(app, { path: '/a', isDirectory: 'yes' })).status).toBe(400);
    expect((await app.request('/api/me/file-locations/visits', { method: 'POST' })).status).toBe(400);
  });

  it('forgets one location', async () => {
    const app = makeApp(config);
    await visit(app, { path: '/a', isDirectory: true });
    await visit(app, { path: '/b', isDirectory: true });
    const res = await app.request(`/api/me/file-locations?path=${encodeURIComponent('/a')}`, { method: 'DELETE' });
    expect((await res.json()).data.locations).toEqual([dir('/b')]);
  });
});

describe('FileLocationVisitsService', () => {
  beforeEach(() => initDb({ path: ':memory:' }));
  afterEach(() => closeDb());
  const service = () => new FileLocationVisitsService(sqliteHandle());

  it('keeps each person\'s list to themselves, per server', () => {
    const s = service();
    s.recordVisit('ws', 'user_a', dir('/a'));
    s.recordVisit('ws_other', 'user_a', dir('/elsewhere'));
    expect(s.list('ws', 'user_b')).toEqual([]);
    expect(s.list('ws', 'user_a')).toEqual([dir('/a')]);
  });

  it('keeps an often-visited path above a burst of one-off visits', () => {
    const s = service();
    const t = 100 * HOUR;
    for (let i = 0; i < 5; i++) s.recordVisit('ws', 'u', file('/app/logs/server.log'), t + i);
    for (let i = 0; i < MAX_SUGGESTED_LOCATIONS + 3; i++) s.recordVisit('ws', 'u', file(`/tmp/f${i}`), t + 100 + i);
    const list = s.list('ws', 'u', t + 1000);
    expect(list).toHaveLength(MAX_SUGGESTED_LOCATIONS);
    expect(list[0]).toEqual(file('/app/logs/server.log'));
    // Among the equal one-offs, the latest comes first.
    expect(list[1]).toEqual(file(`/tmp/f${MAX_SUGGESTED_LOCATIONS + 2}`));
  });

  it('lets old visits fade behind recent ones', () => {
    const s = service();
    s.recordVisit('ws', 'u', dir('/old'), 0);
    s.recordVisit('ws', 'u', dir('/old'), 1);
    s.recordVisit('ws', 'u', dir('/new'), 30 * 24 * HOUR);
    expect(s.list('ws', 'u', 30 * 24 * HOUR + 1)[0]).toEqual(dir('/new'));
  });

  it('drops the lowest-ranked rows past the cap', () => {
    const s = service();
    s.recordVisit('ws', 'u', dir('/keep'), 0);
    s.recordVisit('ws', 'u', dir('/keep'), 1);
    for (let i = 0; i < MAX_STORED_LOCATIONS + 10; i++) s.recordVisit('ws', 'u', dir(`/d${i}`), 10 + i);
    const n = sqliteHandle().prepare("SELECT COUNT(*) AS n FROM user_file_location_visits WHERE user_id = 'u'").get() as { n: number };
    expect(n.n).toBe(MAX_STORED_LOCATIONS);
    const kept = sqliteHandle().prepare("SELECT path FROM user_file_location_visits WHERE path = '/keep'").get();
    expect(kept).toBeTruthy();
  });
});

describe('normalizeLocationPath', () => {
  it('canonicalises POSIX and Windows locations', () => {
    expect(normalizeLocationPath('/a//b/')).toBe('/a/b');
    expect(normalizeLocationPath('/')).toBe('/');
    expect(normalizeLocationPath('C:\\Users\\me\\')).toBe('C:/Users/me');
    expect(normalizeLocationPath('C:')).toBe('C:/');
  });
  it('refuses what is not an absolute location', () => {
    expect(normalizeLocationPath('relative/path')).toBeNull();
    expect(normalizeLocationPath('')).toBeNull();
    expect(normalizeLocationPath(42)).toBeNull();
    expect(normalizeLocationPath('/a\u0000b')).toBeNull();
    expect(normalizeLocationPath('/' + 'x'.repeat(2000))).toBeNull();
  });
});
