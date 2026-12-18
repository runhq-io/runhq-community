import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { createStorageRoutes } from './storage.js';
import type { RouteDeps, Variables } from './deps.js';
import { StorageActionError } from '../../services/StorageService.js';
import { ProjectHasNoRepoError } from '../../services/ProjectWorktreeRemoval.js';

function makeApp(deps: Partial<RouteDeps>, opts: { authMode?: 'none' | 'token'; admin?: boolean } = {}) {
  const config = { authMode: opts.authMode ?? 'none', serverId: 'ws_test' } as unknown as RouteDeps['config'];
  const roleService = {
    resolveAgentPermissions: () => ({ administrator: opts.admin ?? false }),
  } as unknown as RouteDeps['roleService'];
  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'u1');
    c.set('userName', 'Ada');
    c.set('isOwner', false);
    await next();
  });
  app.route('', createStorageRoutes({ config, roleService, ...deps } as RouteDeps));
  return app;
}

const VOLUME = { path: '/data', totalBytes: 100, usedBytes: 60, freeBytes: 40 };

function fakeStorage(overrides: Partial<RouteDeps['storageService'] & object> = {}) {
  return {
    state: () => ({ survey: null, surveying: false }),
    survey: vi.fn(async () => ({}) as never),
    volume: () => VOLUME,
    forgetWorktrees: vi.fn(),
    removeOrphans: vi.fn(async (paths: string[]) => ({ deleted: paths, failed: [], volume: VOLUME })),
    cleanCache: vi.fn(async () => ({ freedBytes: 10, volume: VOLUME })),
    pruneDocker: vi.fn(async () => ({ freedBytes: 20, volume: VOLUME })),
    ...overrides,
  } as unknown as NonNullable<RouteDeps['storageService']>;
}

describe('storage routes', () => {
  it('is 503 without the service', async () => {
    const res = await makeApp({}).request('/storage');
    expect(res.status).toBe(503);
  });

  it('every endpoint needs the administrator permission', async () => {
    const app = makeApp({ storageService: fakeStorage(), projectWorktreeRemoval: {} as never }, { authMode: 'token', admin: false });
    const json = { 'Content-Type': 'application/json' };
    expect((await app.request('/storage')).status).toBe(403);
    expect((await app.request('/storage/survey', { method: 'POST' })).status).toBe(403);
    expect((await app.request('/storage/worktrees', { method: 'DELETE', headers: json, body: '{}' })).status).toBe(403);
    expect((await app.request('/storage/orphans', { method: 'DELETE', headers: json, body: '{}' })).status).toBe(403);
    expect((await app.request('/storage/caches/npm/clean', { method: 'POST' })).status).toBe(403);
    expect((await app.request('/storage/docker/prune', { method: 'POST' })).status).toBe(403);
  });

  it('an administrator gets through', async () => {
    const app = makeApp({ storageService: fakeStorage() }, { authMode: 'token', admin: true });
    const res = await app.request('/storage');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: { survey: null, surveying: false } });
  });

  it('POST survey starts one and answers 202 without waiting', async () => {
    let resolveSurvey!: () => void;
    const survey = vi.fn(() => new Promise<never>((resolve) => { resolveSurvey = () => resolve(undefined as never); }));
    const app = makeApp({ storageService: fakeStorage({ survey } as never) });
    const res = await app.request('/storage/survey', { method: 'POST' });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ success: true, data: { surveying: true } });
    expect(survey).toHaveBeenCalledTimes(1);
    resolveSurvey();
  });

  describe('DELETE worktrees', () => {
    const json = { 'Content-Type': 'application/json' };

    it('validates the body', async () => {
      const app = makeApp({ storageService: fakeStorage(), projectWorktreeRemoval: { removeAt: vi.fn() } as never });
      expect((await app.request('/storage/worktrees', { method: 'DELETE', headers: json, body: 'nope' })).status).toBe(400);
      expect((await app.request('/storage/worktrees', { method: 'DELETE', headers: json, body: JSON.stringify({ worktrees: [{ projectId: 'p', worktreePath: '/wt/b' }] }) })).status).toBe(400);
      expect((await app.request('/storage/worktrees', { method: 'DELETE', headers: json, body: JSON.stringify({ mode: 'safe', worktrees: [] }) })).status).toBe(400);
      expect((await app.request('/storage/worktrees', { method: 'DELETE', headers: json, body: JSON.stringify({ mode: 'safe', worktrees: [{ projectId: 'p' }] }) })).status).toBe(400);
    });

    it('groups refs by project, hands each group’s paths to the removal service with the mode and actor, and forgets what went', async () => {
      const removeAt = vi.fn(async (projectId: string, paths: string[]) => ({
        deleted: paths.filter((p) => p !== '/wt/keep'),
        failed: paths.filter((p) => p === '/wt/keep').map((worktreePath) => ({ worktreePath, error: 'The worktree has uncommitted changes' })),
      }));
      const storage = fakeStorage();
      const app = makeApp({ storageService: storage, projectWorktreeRemoval: { removeAt } as never });
      const res = await app.request('/storage/worktrees', {
        method: 'DELETE',
        headers: json,
        body: JSON.stringify({
          mode: 'safe',
          worktrees: [
            { projectId: 'p1', worktreePath: '/wt/a' },
            { projectId: 'p2', worktreePath: '/wt/keep' },
            { projectId: 'p1', worktreePath: '/wt/b' },
            { projectId: 'p1', worktreePath: '/wt/a' },
          ],
        }),
      });
      expect(res.status).toBe(200);
      expect(removeAt).toHaveBeenCalledTimes(2);
      expect(removeAt).toHaveBeenCalledWith('p1', ['/wt/a', '/wt/b'], { mode: 'safe', actor: { userId: 'u1', name: 'Ada' } });
      expect(removeAt).toHaveBeenCalledWith('p2', ['/wt/keep'], { mode: 'safe', actor: { userId: 'u1', name: 'Ada' } });
      const body = await res.json();
      expect(body.data).toEqual({
        deleted: [{ projectId: 'p1', worktreePath: '/wt/a' }, { projectId: 'p1', worktreePath: '/wt/b' }],
        failed: [{ projectId: 'p2', worktreePath: '/wt/keep', error: 'The worktree has uncommitted changes' }],
        volume: VOLUME,
      });
      expect(storage.forgetWorktrees).toHaveBeenCalledWith([{ projectId: 'p1', worktreePath: '/wt/a' }, { projectId: 'p1', worktreePath: '/wt/b' }]);
    });

    it('removes a detached-HEAD tree — addressed by its path, it has no branch', async () => {
      const removeAt = vi.fn(async (_projectId: string, paths: string[]) => ({ deleted: paths, failed: [] }));
      const app = makeApp({ storageService: fakeStorage(), projectWorktreeRemoval: { removeAt } as never });
      const res = await app.request('/storage/worktrees', {
        method: 'DELETE',
        headers: json,
        body: JSON.stringify({ mode: 'safe', worktrees: [{ projectId: 'p1', worktreePath: '/wt/detached' }] }),
      });
      expect(res.status).toBe(200);
      expect((await res.json()).data.deleted).toEqual([{ projectId: 'p1', worktreePath: '/wt/detached' }]);
    });

    it('reports a project without a repo per worktree rather than failing the whole request', async () => {
      const removeAt = vi.fn(async (projectId: string, paths: string[]) => {
        if (projectId === 'gone') throw new ProjectHasNoRepoError(projectId);
        return { deleted: paths, failed: [] };
      });
      const app = makeApp({ storageService: fakeStorage(), projectWorktreeRemoval: { removeAt } as never });
      const res = await app.request('/storage/worktrees', {
        method: 'DELETE',
        headers: json,
        body: JSON.stringify({ mode: 'force', worktrees: [{ projectId: 'gone', worktreePath: '/wt/x' }, { projectId: 'p1', worktreePath: '/wt/y' }] }),
      });
      const body = await res.json();
      expect(body.data.deleted).toEqual([{ projectId: 'p1', worktreePath: '/wt/y' }]);
      expect(body.data.failed).toEqual([{ projectId: 'gone', worktreePath: '/wt/x', error: 'The project has no linked repository' }]);
    });
  });

  it('DELETE orphans validates and delegates', async () => {
    const storage = fakeStorage();
    const app = makeApp({ storageService: storage });
    const json = { 'Content-Type': 'application/json' };
    expect((await app.request('/storage/orphans', { method: 'DELETE', headers: json, body: JSON.stringify({ paths: [] }) })).status).toBe(400);
    const res = await app.request('/storage/orphans', { method: 'DELETE', headers: json, body: JSON.stringify({ paths: ['/wt/x', 7] }) });
    expect(res.status).toBe(200);
    expect(storage.removeOrphans).toHaveBeenCalledWith(['/wt/x']);
  });

  it('POST caches/:id/clean accepts only the catalog and surfaces the service’s refusal with its status', async () => {
    const storage = fakeStorage({
      cleanCache: vi.fn(async (id: string) => {
        if (id === 'tmp') throw new StorageActionError('Temporary files is not cleaned by hand.', 400);
        return { freedBytes: 10, volume: VOLUME };
      }),
    } as never);
    const app = makeApp({ storageService: storage });
    expect((await app.request('/storage/caches/etc/clean', { method: 'POST' })).status).toBe(404);
    expect((await app.request('/storage/caches/tmp/clean', { method: 'POST' })).status).toBe(400);
    const res = await app.request('/storage/caches/npm/clean', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: { freedBytes: 10, volume: VOLUME } });
  });

  it('POST docker/prune delegates and surfaces a refusal', async () => {
    const storage = fakeStorage({ pruneDocker: vi.fn(async () => { throw new StorageActionError('Docker could not prune: no daemon', 500); }) } as never);
    const res = await makeApp({ storageService: storage }).request('/storage/docker/prune', { method: 'POST' });
    expect(res.status).toBe(500);
    expect((await res.json()).error).toMatch(/no daemon/);
  });
});
