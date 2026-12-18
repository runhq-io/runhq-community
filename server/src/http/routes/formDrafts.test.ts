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
import { MAX_FORM_DRAFT_LENGTH } from '@runhq/server-protocol';
import { FormDraftService } from '../../services/FormDraftService.js';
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

function put(app: ReturnType<typeof makeApp>, kind: string, body: unknown) {
  return app.request(`/api/me/form-drafts/${kind}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('form draft routes', () => {
  let config: Config;

  beforeEach(() => {
    config = createTestConfig();
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  it('GET answers null before this person has written a draft', async () => {
    const app = makeApp(config);
    const res = await app.request('/api/me/form-drafts/job');
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ record: null });
  });

  it('PUT then GET round-trips the draft, per kind', async () => {
    const app = makeApp(config);
    const job = { draft: '{"description":"fix the banner"}', updatedAt: 1000 };
    const todo = { draft: '{"title":"a task"}', updatedAt: 1001 };

    const res = await put(app, 'job', job);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ record: job });
    await put(app, 'todo', todo);

    expect((await (await app.request('/api/me/form-drafts/job')).json()).data.record).toEqual(job);
    expect((await (await app.request('/api/me/form-drafts/todo')).json()).data.record).toEqual(todo);
  });

  it('keeps one row per kind however often the form is written', async () => {
    const app = makeApp(config);
    for (let i = 1; i <= 5; i++) await put(app, 'job', { draft: `{"n":${i}}`, updatedAt: i });
    const count = sqliteHandle().prepare('SELECT COUNT(*) AS n FROM user_form_drafts').get() as { n: number };
    expect(count.n).toBe(1);
  });

  it('drops a write older than the stored one and answers with the newer row', async () => {
    const app = makeApp(config);
    const newer = { draft: '{"description":"typed on the laptop"}', updatedAt: 2000 };
    await put(app, 'job', newer);

    // A browser that was offline catches up with what it typed before that.
    const res = await put(app, 'job', { draft: '{"description":"stale"}', updatedAt: 1500 });
    expect(res.status).toBe(200);
    expect((await res.json()).data.record).toEqual(newer);
  });

  it('a clear is a tombstone that outranks an older draft arriving later', async () => {
    const app = makeApp(config);
    await put(app, 'todo', { draft: null, updatedAt: 3000 });
    await put(app, 'todo', { draft: '{"title":"sent already"}', updatedAt: 2500 });
    expect((await (await app.request('/api/me/form-drafts/todo')).json()).data.record).toEqual({
      draft: null,
      updatedAt: 3000,
    });
  });

  it('refuses a kind outside the closed vocabulary', async () => {
    const app = makeApp(config);
    expect((await put(app, 'anything', { draft: '{}', updatedAt: 1 })).status).toBe(404);
    expect((await app.request('/api/me/form-drafts/anything')).status).toBe(404);
  });

  it('refuses malformed and oversized drafts', async () => {
    const app = makeApp(config);
    expect((await put(app, 'job', { draft: { not: 'a string' }, updatedAt: 1 })).status).toBe(400);
    expect((await put(app, 'job', { draft: '{}' })).status).toBe(400);
    expect((await put(app, 'job', { draft: '{}', updatedAt: -1 })).status).toBe(400);
    expect((await put(app, 'job', { draft: 'x'.repeat(MAX_FORM_DRAFT_LENGTH + 1), updatedAt: 1 })).status).toBe(400);
  });
});

describe('FormDraftService', () => {
  beforeEach(() => {
    initDb({ path: ':memory:' });
  });
  afterEach(() => {
    closeDb();
  });

  it('keys drafts by user, so one person never sees or overwrites another', () => {
    const service = new FormDraftService(sqliteHandle());
    service.put('ws_test', 'user_a', 'job', { draft: '"a"', updatedAt: 1 });
    service.put('ws_test', 'user_b', 'job', { draft: '"b"', updatedAt: 2 });
    expect(service.get('ws_test', 'user_a', 'job')).toEqual({ draft: '"a"', updatedAt: 1 });
    expect(service.get('ws_test', 'user_b', 'job')).toEqual({ draft: '"b"', updatedAt: 2 });
  });

  it('scopes by server too', () => {
    const service = new FormDraftService(sqliteHandle());
    service.put('ws_one', 'user_a', 'todo', { draft: '"x"', updatedAt: 1 });
    expect(service.get('ws_two', 'user_a', 'todo')).toBeNull();
  });
});
