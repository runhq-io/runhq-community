/**
 * createSecretsRoutes — project + server Secret Variables HTTP routes.
 *
 * Tests drive the route factory directly (the routes are mounted into the full
 * http server in a later task). They use REAL services — a real EnvSecretsStore
 * over a real `mkdtempSync` temp dir — so the persistence/validation contract is
 * exercised end-to-end, not mocked.
 *
 * Admin gating: the permission helper short-circuits to "allowed" when
 * `config.authMode === 'none'` (see createPermissionHelpers in deps.ts), matching
 * how every other route test satisfies server-permission checks in a unit test.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSecretsRoutes } from './secrets.js';
import type { RouteDeps } from './deps.js';
import { EnvSecretsStore } from '../../services/secrets/EnvSecretsStore.js';
import { ProjectSecretsService, type ProjectLookup } from '../../services/secrets/ProjectSecretsService.js';
import { ServerSecretsService } from '../../services/secrets/ServerSecretsService.js';
import type { Config } from '../../config.js';

function testConfig(): Config {
  // Only the fields the permission helper + factory touch matter here.
  return { authMode: 'none', serverId: 'ws_test_secrets' } as unknown as Config;
}

describe('createSecretsRoutes', () => {
  let tmpDir: string;
  let projectFolder: string;
  let dataDir: string;
  let app: ReturnType<typeof createSecretsRoutes>;

  // Stub ProjectLookup whose backing project folder can be toggled to undefined
  // to exercise the NoProjectFolderError path.
  let projectFolderById: Map<string, string | undefined>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-routes-'));
    projectFolder = path.join(tmpDir, 'project');
    dataDir = path.join(tmpDir, 'data');
    fs.mkdirSync(projectFolder, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    projectFolderById = new Map<string, string | undefined>([
      ['proj-with-folder', projectFolder],
      ['proj-no-folder', undefined],
    ]);

    const lookup: ProjectLookup = {
      get(id: string) {
        if (!projectFolderById.has(id)) return null;
        return { startingFolder: projectFolderById.get(id) ?? null };
      },
    };

    const store = new EnvSecretsStore();
    const projectSecretsService = new ProjectSecretsService(lookup, store);
    const serverSecretsService = new ServerSecretsService(dataDir, store);

    const deps = {
      config: testConfig(),
      projectSecretsService,
      serverSecretsService,
      // roleService is never consulted when authMode === 'none'.
      roleService: {} as RouteDeps['roleService'],
    } as unknown as RouteDeps;

    app = createSecretsRoutes(deps);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function get(url: string) {
    const res = await app.request(url);
    return { status: res.status, json: (await res.json()) as any };
  }
  async function put(url: string, body: unknown) {
    const res = await app.request(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as any };
  }

  describe('project secrets', () => {
    it('PUT with an invalid name returns 400', async () => {
      const { status, json } = await put('/projects/proj-with-folder/secrets', {
        secrets: [{ name: 'lower_case', value: 'v' }],
      });
      expect(status).toBe(400);
      expect(json.success).toBe(false);
      expect(json.error).toMatch(/UPPER_SNAKE_CASE/);
    });

    it('PUT a valid body returns 200 and persists; GET returns the saved list', async () => {
      const putRes = await put('/projects/proj-with-folder/secrets', {
        secrets: [
          { name: 'API_KEY', value: 'sk-123' },
          { name: 'DB_URL', value: 'postgres://x' },
        ],
      });
      expect(putRes.status).toBe(200);
      expect(putRes.json.success).toBe(true);

      const getRes = await get('/projects/proj-with-folder/secrets');
      expect(getRes.status).toBe(200);
      expect(getRes.json.success).toBe(true);
      expect(getRes.json.data).toEqual([
        { name: 'API_KEY', value: 'sk-123' },
        { name: 'DB_URL', value: 'postgres://x' },
      ]);
      // Full-set replace semantics: a second PUT replaces, not merges.
      const replaceRes = await put('/projects/proj-with-folder/secrets', {
        secrets: [{ name: 'ONLY_ONE', value: 'z' }],
      });
      expect(replaceRes.status).toBe(200);
      const after = await get('/projects/proj-with-folder/secrets');
      expect(after.json.data).toEqual([{ name: 'ONLY_ONE', value: 'z' }]);
    });

    it('GET on a project with no folder returns 409 with a clear message', async () => {
      const { status, json } = await get('/projects/proj-no-folder/secrets');
      expect(status).toBe(409);
      expect(json.success).toBe(false);
      expect(json.error).toMatch(/no folder/i);
    });

    it('PUT on a project with no folder returns 409', async () => {
      const { status, json } = await put('/projects/proj-no-folder/secrets', {
        secrets: [{ name: 'API_KEY', value: 'v' }],
      });
      expect(status).toBe(409);
      expect(json.success).toBe(false);
      expect(json.error).toMatch(/no folder/i);
    });
  });

  describe('server secrets', () => {
    it('PUT then GET round-trips the saved list', async () => {
      const getEmpty = await get('/server-secrets');
      expect(getEmpty.status).toBe(200);
      expect(getEmpty.json.data).toEqual([]);

      const putRes = await put('/server-secrets', {
        secrets: [{ name: 'GLOBAL_TOKEN', value: 'tok' }],
      });
      expect(putRes.status).toBe(200);
      expect(putRes.json.success).toBe(true);

      const getRes = await get('/server-secrets');
      expect(getRes.status).toBe(200);
      expect(getRes.json.data).toEqual([{ name: 'GLOBAL_TOKEN', value: 'tok' }]);
    });

    it('PUT with an invalid name returns 400', async () => {
      const { status, json } = await put('/server-secrets', {
        secrets: [{ name: '1BAD', value: 'v' }],
      });
      expect(status).toBe(400);
      expect(json.success).toBe(false);
    });
  });
});
