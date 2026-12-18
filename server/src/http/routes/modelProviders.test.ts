/**
 * The model provider and coder gateway routes: owner/administrator only, keys
 * and tokens accepted and never returned, refusals answered with their own
 * status, and a new provider tested on the way in.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, initDb } from '../../db/index.js';
import { CoderGateways } from '../../services/coderGateway/CoderGateways.js';
import { AiKeyVault } from '../../services/modelProvider/byo/AiKeyVault.js';
import { ConfiguredModels } from '../../services/modelProvider/byo/ConfiguredModels.js';
import { ModelProviderConfigStore } from '../../services/modelProvider/byo/ModelProviderConfigStore.js';
import type { ByoModelProvider } from '../../services/modelProvider/byo/types.js';
import { EnvSecretsStore } from '../../services/secrets/EnvSecretsStore.js';
import { registerModelProviderRoutes } from './modelProviders.js';
import type { RouteDeps, Variables } from './deps.js';

const fakeKey = (): string => `test-${randomBytes(12).toString('hex')}`;

let dir: string;
let models: ConfiguredModels;
let gateways: CoderGateways;

function appFor(perms: Record<string, boolean>, isOwner = false) {
  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'u1');
    c.set('isOwner', isOwner);
    await next();
  });
  registerModelProviderRoutes(app, {
    config: { authMode: 'token', serverId: 's1' } as unknown as RouteDeps['config'],
    // An owner resolves to every permission (RoleService); anyone else to their roles'.
    roleService: { resolveAgentPermissions: (_s: string, _u: string, _c: string, _o: unknown, owner: boolean) => (owner ? { administrator: true } : perms) } as unknown as RouteDeps['roleService'],
    models,
    status: () => ({ provider: null, unavailableReason: 'coder_sign_in_required', hostedAi: null, coderSignInOwnerOnly: true, ...models.status() }),
    gateways,
    projectExists: (id) => id === 'proj_1',
  });
  return app;
}

const send = (app: Hono<{ Variables: Variables }>, method: string, path: string, body?: unknown) =>
  app.request(path, { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mp-routes-'));
  const sqlite = (initDb({ path: join(dir, 'runhq.db') }) as unknown as { $client: Database.Database }).$client;
  const keys = new AiKeyVault(dir, new EnvSecretsStore());
  models = new ConfiguredModels({
    store: new ModelProviderConfigStore(sqlite, 's1'),
    keys,
    createProvider: (kind) => ({
      id: kind,
      text: async () => 'x',
      structured: async () => ({}),
      probe: async () => ({ capabilities: { toolCalling: true, structuredOutput: ['tool'], contextTokens: 200_000 }, wire: {} }),
    }) satisfies ByoModelProvider,
  });
  gateways = new CoderGateways(sqlite, keys);
});

afterEach(() => {
  closeDb();
  rmSync(dir, { recursive: true, force: true });
});

describe('/server-ai/providers', () => {
  it('is refused to anyone who is neither the owner nor an administrator', async () => {
    const app = appFor({ manage_agent: true, view_agent: true });
    expect((await send(app, 'GET', '/server-ai/providers')).status).toBe(403);
    expect((await send(app, 'POST', '/server-ai/providers', { kind: 'gemini', name: 'g', apiKey: 'k', models: [{ id: 'g' }] })).status).toBe(403);
    expect((await send(app, 'PUT', '/server-ai/roles', { default: null, roles: {} })).status).toBe(403);
    expect((await send(app, 'GET', '/projects/proj_1/coder-gateway')).status).toBe(403);
    expect(models.list()).toEqual([]);
  });

  it('adds a provider, tests it at once, and never returns the key', async () => {
    const key = fakeKey();
    const app = appFor({}, true);
    const res = await send(app, 'POST', '/server-ai/providers', { kind: 'anthropic-key', name: 'Mine', apiKey: key, models: [{ id: 'claude-x' }] });
    expect(res.status).toBe(201);
    const text = await res.text();
    expect(text).not.toContain(key);
    const { data } = JSON.parse(text);
    expect(data.provider).toMatchObject({ kind: 'anthropic-key', name: 'Mine', hasApiKey: true, baseUrl: null });
    expect(data.test).toMatchObject({ ok: true, model: 'claude-x', capabilities: { contextTokens: 200_000 } });

    const listing = await send(app, 'GET', '/server-ai/providers');
    const body = await listing.text();
    expect(body).not.toContain(key);
    expect(JSON.parse(body).data.providers[0].models[0].probed).toMatchObject({ contextTokens: 200_000 });
  });

  it('answers a refused edit with its own status', async () => {
    const app = appFor({ administrator: true });
    expect((await send(app, 'POST', '/server-ai/providers', { kind: 'gemini', name: 'G', models: [{ id: 'g' }] })).status).toBe(400);
    expect((await send(app, 'POST', '/server-ai/providers', { kind: 'nope', name: 'G', models: [{ id: 'g' }] })).status).toBe(400);
    expect((await send(app, 'PATCH', '/server-ai/providers/mp_missing', { name: 'x' })).status).toBe(404);
    const added = await (await send(app, 'POST', '/server-ai/providers', { kind: 'openai-compatible', name: 'R', baseUrl: 'https://router.test/v1', apiKey: fakeKey(), models: [{ id: 'm' }], test: false })).json();
    const moved = await send(app, 'PATCH', `/server-ai/providers/${added.data.provider.id}`, { baseUrl: 'https://elsewhere.test/v1' });
    expect(moved.status).toBe(409);
  });

  it('sets the role mapping and reports it with the state', async () => {
    const app = appFor({ administrator: true });
    const added = await (await send(app, 'POST', '/server-ai/providers', { kind: 'openai-compatible', name: 'L', baseUrl: 'http://localhost:11434/v1', models: [{ id: 'q' }] })).json();
    const id = added.data.provider.id;
    expect((await send(app, 'PUT', '/server-ai/roles', { default: { providerId: id, model: 'nope' }, roles: {} })).status).toBe(400);
    const res = await send(app, 'PUT', '/server-ai/roles', { default: { providerId: id, model: 'q' }, roles: { analysis: { providerId: id, model: 'q' } } });
    expect(res.status).toBe(200);
    const { data } = await res.json();
    expect(data.mapping).toEqual({ default: { providerId: id, model: 'q' }, roles: { analysis: { providerId: id, model: 'q' } } });
    expect(data.status.configured).toEqual({ providerId: id, model: 'q', kind: 'openai-compatible' });

    const removed = await (await send(app, 'DELETE', `/server-ai/providers/${id}`)).json();
    expect(removed.data).toMatchObject({ providers: [], mapping: { default: null, roles: {} } });
  });

  it('tests a named model on demand', async () => {
    const app = appFor({ administrator: true });
    const added = await (await send(app, 'POST', '/server-ai/providers', { kind: 'gemini', name: 'G', apiKey: fakeKey(), models: [{ id: 'a' }, { id: 'b' }], test: false })).json();
    const res = await send(app, 'POST', `/server-ai/providers/${added.data.provider.id}/test`, { model: 'b' });
    expect((await res.json()).data.test).toMatchObject({ ok: true, model: 'b' });
    expect((await send(app, 'POST', `/server-ai/providers/${added.data.provider.id}/test`, { model: 'zzz' })).status).toBe(400);
  });
});

describe('/projects/:projectId/coder-gateway', () => {
  it('sets both sides, returns no token, and removes them', async () => {
    const token = fakeKey();
    const codexKey = fakeKey();
    const app = appFor({ administrator: true });
    const put = await send(app, 'PUT', '/projects/proj_1/coder-gateway', {
      claude: { baseUrl: 'https://litellm.test', authToken: token, model: 'bedrock-sonnet' },
      codex: { baseUrl: 'https://gw.test/v1', apiKey: codexKey, model: 'gpt-oss' },
    });
    const text = await put.text();
    expect(put.status).toBe(200);
    expect(text).not.toContain(token);
    expect(text).not.toContain(codexKey);
    expect(JSON.parse(text).data).toMatchObject({
      claude: { baseUrl: 'https://litellm.test', hasAuthToken: true, model: 'bedrock-sonnet' },
      codex: { baseUrl: 'https://gw.test/v1', hasApiKey: true, model: 'gpt-oss' },
    });
    expect(gateways.launchFor('proj_1')).toEqual({
      claude: { baseUrl: 'https://litellm.test', authToken: token, model: 'bedrock-sonnet' },
      codex: { baseUrl: 'https://gw.test/v1', apiKey: codexKey, model: 'gpt-oss' },
    });
    const cleared = await (await send(app, 'DELETE', '/projects/proj_1/coder-gateway')).json();
    expect(cleared.data).toMatchObject({ claude: null, codex: null, updatedAt: null });
    expect(gateways.launchFor('proj_1')).toEqual({});
  });

  it('refuses an unknown project and a Claude gateway without its token', async () => {
    const app = appFor({ administrator: true });
    expect((await send(app, 'GET', '/projects/proj_x/coder-gateway')).status).toBe(404);
    expect((await send(app, 'PUT', '/projects/proj_1/coder-gateway', { claude: { baseUrl: 'https://litellm.test' } })).status).toBe(400);
  });
});
