import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Database } from 'better-sqlite3';
import { createHttpServer, type HttpServerDeps } from '../server.js';
import { initDb, closeDb, getDb, LATEST_USER_VERSION } from '../../db/index.js';
import { createAuthService } from '../../auth/index.js';
import { ChannelService } from '../../services/ChannelService.js';
import { AgentService } from '../../services/AgentService.js';
import { ServerSettingsService } from '../../services/ServerSettingsService.js';
import { ChatChannelService } from '../../services/ChatChannelService.js';
import { RoleService } from '../../services/RoleService.js';
import {
  UserUiPreferencesService,
  MAX_PREFERENCE_VALUE_LENGTH,
} from '../../services/UserUiPreferencesService.js';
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

describe('user UI preference routes', () => {
  let config: Config;

  beforeEach(() => {
    config = createTestConfig();
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  it('migrates the store into being and lands on the latest user_version', () => {
    const sqlite = sqliteHandle();
    const table = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='user_ui_preferences'")
      .get();
    expect(table).toBeTruthy();
    expect(sqlite.pragma('user_version', { simple: true })).toBe(LATEST_USER_VERSION);
    // This store arrived at user_version 8; later migrations move the head, so
    // the floor is what matters — a DB that skipped step 8 would not have the table.
    expect(LATEST_USER_VERSION).toBeGreaterThanOrEqual(8);
  });

  it('GET returns an empty map before the user has set anything', async () => {
    const app = makeApp(config);
    const res = await app.request('/api/me/ui-preferences');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.preferences).toEqual({});
  });

  it('PUT then GET round-trips the value', async () => {
    const app = makeApp(config);

    const put = await app.request('/api/me/ui-preferences/coderPaneView', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: 'terminal' }),
    });
    expect(put.status).toBe(200);
    expect((await put.json()).data).toEqual({ key: 'coderPaneView', value: 'terminal' });

    const get = await app.request('/api/me/ui-preferences');
    expect((await get.json()).data.preferences).toEqual({ coderPaneView: 'terminal' });
  });

  it('overwrites rather than accumulating rows for the same key', async () => {
    const app = makeApp(config);
    for (const value of ['terminal', 'chat']) {
      await app.request('/api/me/ui-preferences/coderPaneView', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value }),
      });
    }
    const get = await app.request('/api/me/ui-preferences');
    expect((await get.json()).data.preferences).toEqual({ coderPaneView: 'chat' });
    const count = sqliteHandle()
      .prepare('SELECT COUNT(*) AS n FROM user_ui_preferences')
      .get() as { n: number };
    expect(count.n).toBe(1);
  });

  it('rejects a non-string value', async () => {
    const app = makeApp(config);
    const res = await app.request('/api/me/ui-preferences/coderPaneView', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: { nope: true } }),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Invalid preference value');
  });

  it('rejects a value past the size bound, so this cannot become a blob store', async () => {
    const app = makeApp(config);
    const res = await app.request('/api/me/ui-preferences/coderPaneView', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: 'x'.repeat(MAX_PREFERENCE_VALUE_LENGTH + 1) }),
    });
    expect(res.status).toBe(400);
  });

  it('rejects a key that is not a plain identifier', async () => {
    const app = makeApp(config);
    // Path traversal / separators must never reach the store, even though the
    // key is only ever a column value.
    const res = await app.request('/api/me/ui-preferences/..%2Fevil', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: 'chat' }),
    });
    expect(res.status).toBe(400);
  });
});

describe('UserUiPreferencesService', () => {
  beforeEach(() => {
    initDb({ path: ':memory:' });
  });
  afterEach(() => {
    closeDb();
  });

  it('keys preferences by user, so one user never sees or overwrites another', () => {
    const service = new UserUiPreferencesService(sqliteHandle());
    service.set('ws_test', 'user_a', 'coderPaneView', 'terminal');
    service.set('ws_test', 'user_b', 'coderPaneView', 'chat');

    expect(service.get('ws_test', 'user_a', 'coderPaneView')).toBe('terminal');
    expect(service.get('ws_test', 'user_b', 'coderPaneView')).toBe('chat');
    expect(service.getAll('ws_test', 'user_a')).toEqual({ coderPaneView: 'terminal' });
  });

  it('scopes by server too', () => {
    const service = new UserUiPreferencesService(sqliteHandle());
    service.set('ws_one', 'user_a', 'coderPaneView', 'terminal');
    expect(service.get('ws_two', 'user_a', 'coderPaneView')).toBeNull();
  });

  it('returns null for a key the user has never set', () => {
    const service = new UserUiPreferencesService(sqliteHandle());
    expect(service.get('ws_test', 'user_a', 'coderPaneView')).toBeNull();
  });
});

