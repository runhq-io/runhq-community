/**
 * PATCH /tanks/:id { deployConfig } — the change log (DeployEnvironmentChangeLog) records what each save moved, as
 * the person who saved, and GET /projects/:id/deploy/environments/:envId/changes reads it back.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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
import type { Database } from 'better-sqlite3';
import { DeployEnvironmentChangeLog } from '../../services/deployEnvironments/DeployEnvironmentChangeLog.js';
import { unconfiguredTaskStore } from '../../edition/testing/testEdition.js';

function createTestConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 3001,
    host: '0.0.0.0',
    serverId: 'ws_test_deploychanges',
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

describe('Settings › Deploy saves land in the environments\' change log', () => {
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
    const roleService = new RoleService(db);
    roleService.ensureDefaultRoles(config.serverId);
    const deployEnvironmentChangeLog = new DeployEnvironmentChangeLog((db as unknown as { $client: Database }).$client);
    app = createHttpServer({
      canonicalTaskApi: unconfiguredTaskStore(),
      config,
      startTime: new Date(),
      db,
      auth: createAuthService(config),
      channelService,
      agentService: new AgentService(db, channelService),
      serverSettingsService: new ServerSettingsService(db),
      chatChannelService: new ChatChannelService(db),
      roleService,
      eventBus: new ServerEventBus(),
      projectService: new ProjectService(db),
      deployEnvironmentChangeLog,
    });
  });

  afterEach(() => {
    closeDb();
    fs.rmSync(tmpBase, { recursive: true, force: true });
    if (prevBaseEnv === undefined) delete process.env.PROJECT_BASE_DIR;
    else process.env.PROJECT_BASE_DIR = prevBaseEnv;
  });

  const json = async (url: string, init?: RequestInit) => (await (await app.request(url, init)).json()) as any;
  const patch = (id: string, body: unknown) =>
    json(`/api/tanks/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  it('records each save that moved a field, as the person, and reads an environment\'s history newest first', async () => {
    const id = (await json('/api/tanks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Demo', folderName: 'demo' }) })).data.id as string;
    const env = { id: 'env-1', name: 'staging', branch: '', command: 'bash scripts/deploy.sh', testCommand: 'pnpm test', onDeploySuccess: 'none' };
    await patch(id, { deployConfig: { environments: [env] } });
    await patch(id, { deployConfig: { environments: [{ ...env, testCommand: 'bash scripts/deploy-test.sh' }] } });
    // A save without deployConfig, or one that moves no field, records nothing.
    await patch(id, { name: 'Demo 2' });
    await patch(id, { deployConfig: { environments: [{ ...env, testCommand: 'bash scripts/deploy-test.sh' }] } });

    const r = await json(`/api/projects/${id}/deploy/environments/env-1/changes`);
    expect(r.success).toBe(true);
    expect(r.data.map((c: any) => [c.kind, c.source, c.changes.map((f: any) => f.field)])).toEqual([
      ['changed', 'person', ['testCommand']],
      ['added', 'person', ['name', 'command', 'testCommand', 'onDeploySuccess']],
    ]);
    expect(r.data[0].changes[0]).toEqual({ field: 'testCommand', before: 'pnpm test', after: 'bash scripts/deploy-test.sh' });
  });
});
