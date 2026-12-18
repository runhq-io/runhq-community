/**
 * DELETE /tanks/:id — name confirmation
 *
 * Deleting a project is irreversible and uncascaded (channels, jobs, todos and
 * settings all hang off a project id), so the route refuses to act on the id
 * alone: the caller must echo back the project's exact name in the request
 * body. A missing name is a 400, a mismatched name is a 400, and neither
 * touches the row — the id in the URL is never sufficient on its own.
 *
 * This is the server-side half of the type-the-name confirm dialog; it holds
 * even for callers that bypass the UI (curl, scripts, a stale client).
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

function createTestConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 3001,
    host: '0.0.0.0',
    serverId: 'ws_test_delete',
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

describe('DELETE /tanks/:id — name confirmation', () => {
  let tmpBase: string;
  let prevBaseEnv: string | undefined;
  let app: ReturnType<typeof createHttpServer>;
  let projectService: ProjectService;
  let deletedEvents: string[];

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

    deletedEvents = [];
    eventBus.on('project:change', (project: { id: string }, action: string) => {
      if (action === 'deleted') deletedEvents.push(project.id);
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

  /** DELETE with an explicit body (omit `body` to send none at all). */
  async function deleteProject(id: string, body?: unknown) {
    const res = await app.request(`/api/tanks/${id}`, {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json()) as any };
  }

  it('deletes the project when the confirmed name matches', async () => {
    const id = await createProject('Alpha');
    const { status, json } = await deleteProject(id, { name: 'Alpha' });
    expect(status).toBe(200);
    expect(json.success).toBe(true);
    expect(projectService.get(id)).toBeFalsy();
    expect(deletedEvents).toEqual([id]);
  });

  it('rejects with 400 when no name is passed at all', async () => {
    const id = await createProject('Alpha');
    const { status, json } = await deleteProject(id);
    expect(status).toBe(400);
    expect(json.error).toMatch(/name/i);
    // The row must survive — this is the whole point of the gate.
    expect(projectService.get(id)).toBeTruthy();
    expect(deletedEvents).toEqual([]);
  });

  it('rejects with 400 when the body omits `name`', async () => {
    const id = await createProject('Alpha');
    const { status } = await deleteProject(id, {});
    expect(status).toBe(400);
    expect(projectService.get(id)).toBeTruthy();
  });

  it('rejects with 400 when `name` is an empty string', async () => {
    const id = await createProject('Alpha');
    const { status } = await deleteProject(id, { name: '   ' });
    expect(status).toBe(400);
    expect(projectService.get(id)).toBeTruthy();
  });

  it('rejects with 400 when the confirmed name does not match', async () => {
    const id = await createProject('Alpha');
    const { status, json } = await deleteProject(id, { name: 'Bravo' });
    expect(status).toBe(400);
    expect(json.error).toMatch(/match/i);
    expect(projectService.get(id)).toBeTruthy();
    expect(deletedEvents).toEqual([]);
  });

  it('is case-sensitive — a near-miss does not delete', async () => {
    const id = await createProject('Alpha');
    const { status } = await deleteProject(id, { name: 'alpha' });
    expect(status).toBe(400);
    expect(projectService.get(id)).toBeTruthy();
  });

  it('cannot delete one project by confirming another project’s name', async () => {
    const alpha = await createProject('Alpha');
    const bravo = await createProject('Bravo');
    const { status } = await deleteProject(alpha, { name: 'Bravo' });
    expect(status).toBe(400);
    expect(projectService.get(alpha)).toBeTruthy();
    expect(projectService.get(bravo)).toBeTruthy();
  });

  it('tolerates surrounding whitespace in the confirmed name', async () => {
    // Users paste the name; a stray leading/trailing space is not a reason to
    // block an otherwise-exact match.
    const id = await createProject('Alpha');
    const { status } = await deleteProject(id, { name: '  Alpha  ' });
    expect(status).toBe(200);
    expect(projectService.get(id)).toBeFalsy();
  });

  it('404s for an unknown project regardless of the name passed', async () => {
    const { status } = await deleteProject('does-not-exist', { name: 'Alpha' });
    expect(status).toBe(404);
  });
});
