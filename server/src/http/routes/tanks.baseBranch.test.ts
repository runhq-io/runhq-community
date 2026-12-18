/**
 * PATCH /tanks/:id — baseBranchOverride validation
 *
 * The override is a user-editable escape hatch that replaces the auto-detected
 * GitHub default branch as the project's `baseBranch` (Task 1). Because a
 * bogus override would silently break PR-preview / merge / worktree-base
 * logic that trusts `baseBranch` to be a real ref, the PATCH route validates
 * a non-null override against the remote via
 * `ProjectRepoService.remoteBranchExists` (tri-state: true/false/null="can't
 * verify") before ever persisting it. `null` always resets to Auto without a
 * remote call — there's nothing to verify when clearing the override.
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
import type { ProjectRepoService } from '../../services/repo/ProjectRepoService.js';
import { unconfiguredTaskStore } from '../../edition/testing/testEdition.js';

function createTestConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 3001,
    host: '0.0.0.0',
    serverId: 'ws_test_basebranch',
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

describe('PATCH /tanks/:id — baseBranchOverride validation', () => {
  let tmpBase: string;
  let prevBaseEnv: string | undefined;
  let app: ReturnType<typeof createHttpServer>;
  let remoteBranchExists: ReturnType<typeof vi.fn>;
  let resyncCloudLink: ReturnType<typeof vi.fn>;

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

    remoteBranchExists = vi.fn();
    resyncCloudLink = vi.fn().mockResolvedValue(undefined);
    const projectRepoService = { remoteBranchExists, resyncCloudLink } as unknown as ProjectRepoService;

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
      projectRepoService,
    });
  });

  afterEach(() => {
    closeDb();
    fs.rmSync(tmpBase, { recursive: true, force: true });
    if (prevBaseEnv === undefined) delete process.env.PROJECT_BASE_DIR;
    else process.env.PROJECT_BASE_DIR = prevBaseEnv;
  });

  async function createProject() {
    const res = await app.request('/api/tanks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Demo', folderName: 'demo' }),
    });
    const json = (await res.json()) as any;
    return json.data.id as string;
  }

  async function patchProject(id: string, body: unknown) {
    const res = await app.request(`/api/tanks/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as any };
  }

  async function getProject(id: string) {
    const res = await app.request(`/api/tanks/${id}`);
    return { status: res.status, json: (await res.json()) as any };
  }

  it('accepts an override that exists on the remote → 200, project reflects it', async () => {
    const id = await createProject();
    remoteBranchExists.mockResolvedValue(true);

    const { status, json } = await patchProject(id, { baseBranchOverride: 'release' });

    expect(status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.data.baseBranchOverride).toBe('release');
    expect(json.data.baseBranch).toBe('release');
    expect(remoteBranchExists).toHaveBeenCalledWith(id, 'release');

    const { json: fetched } = await getProject(id);
    expect(fetched.data.baseBranchOverride).toBe('release');
  });

  it('rejects an override that does not exist on the remote → 400, not saved', async () => {
    const id = await createProject();
    remoteBranchExists.mockResolvedValue(false);

    const { status, json } = await patchProject(id, { baseBranchOverride: 'nope-branch' });

    expect(status).toBe(400);
    expect(json.success).toBe(false);
    expect(json.error).toMatch(/nope-branch/);

    const { json: fetched } = await getProject(id);
    expect(fetched.data.baseBranchOverride).toBeNull();
  });

  it('fails safe (400) when remote verification is unknown → not saved', async () => {
    const id = await createProject();
    remoteBranchExists.mockResolvedValue(null);

    const { status, json } = await patchProject(id, { baseBranchOverride: 'release' });

    expect(status).toBe(400);
    expect(json.success).toBe(false);
    expect(json.error).toMatch(/couldn't verify/i);

    const { json: fetched } = await getProject(id);
    expect(fetched.data.baseBranchOverride).toBeNull();
  });

  it('rejects a non-string baseBranchOverride (e.g. an array) with a 400, never reaching TankService', async () => {
    // `String(['main']) === 'main'` — the array coerces to a plausible-looking
    // string via Array.prototype.toString, so without an explicit type guard
    // this would sail past validation and crash downstream in TankService's
    // `.trim()` call (arrays have no `.trim()`), surfacing as an opaque 500
    // instead of a clean 400 at the validation boundary.
    const id = await createProject();

    const { status, json } = await patchProject(id, { baseBranchOverride: ['main'] });

    expect(status).toBe(400);
    expect(json.success).toBe(false);
    expect(json.error).toMatch(/baseBranchOverride/i);
    expect(remoteBranchExists).not.toHaveBeenCalled();

    const { json: fetched } = await getProject(id);
    expect(fetched.data.baseBranchOverride).toBeNull();
  });

  it('resets to Auto on null without calling the remote', async () => {
    const id = await createProject();
    remoteBranchExists.mockResolvedValue(true);
    await patchProject(id, { baseBranchOverride: 'release' });
    remoteBranchExists.mockClear();

    const { status, json } = await patchProject(id, { baseBranchOverride: null });

    expect(status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.data.baseBranchOverride).toBeNull();
    expect(remoteBranchExists).not.toHaveBeenCalled();

    const { json: fetched } = await getProject(id);
    expect(fetched.data.baseBranchOverride).toBeNull();
  });

  // The cloud BE — not this server — is what opens pull requests, driven by
  // GitHub's push webhook. That payload carries only the repository's own
  // `default_branch`, so the project's override reaches the cloud solely through
  // the project-repo mirror. If the mirror isn't re-pushed when the override
  // changes, RunHQ keeps opening PRs against the old base until the next server
  // boot backfill — the reported bug (a project based on `main` getting its PRs
  // and conflict work orders pointed at `master`).
  describe('cloud mirror re-sync', () => {
    it('re-pushes the mirror when the override is set', async () => {
      const id = await createProject();
      remoteBranchExists.mockResolvedValue(true);
      await patchProject(id, { baseBranchOverride: 'release' });
      expect(resyncCloudLink).toHaveBeenCalledWith(id);
    });

    it('re-pushes the mirror when the override is cleared back to Auto', async () => {
      const id = await createProject();
      await patchProject(id, { baseBranchOverride: null });
      expect(resyncCloudLink).toHaveBeenCalledWith(id);
    });

    it('does not touch the mirror for an unrelated project edit', async () => {
      const id = await createProject();
      await patchProject(id, { name: 'Renamed' });
      expect(resyncCloudLink).not.toHaveBeenCalled();
    });

    it('a mirror re-sync failure never fails the request', async () => {
      const id = await createProject();
      remoteBranchExists.mockResolvedValue(true);
      resyncCloudLink.mockRejectedValue(new Error('cloud down'));
      const { status, json } = await patchProject(id, { baseBranchOverride: 'release' });
      expect(status).toBe(200);
      expect(json.data.baseBranchOverride).toBe('release');
    });
  });
});
