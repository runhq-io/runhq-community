/**
 * Who may decide what merges itself.
 *
 * Auto-merge ships code to the base branch with nobody looking, and its list
 * names whose work is trusted to do that. Both are a judgment about people, so
 * both are an ADMIN's call. `manage_project` is not enough: a member granted it
 * for everyday project settings could otherwise tick themselves onto the list
 * and have their own unreviewed work merge — exactly the person the list exists
 * to hold back.
 */
import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { createRepoRoutes } from './repo.js';
import type { RouteDeps, Variables } from './deps.js';

function appFor(perms: Record<string, boolean>, opts: { isOwner?: boolean } = {}) {
  const github = { installationId: 5, repoOwner: 'o', repoName: 'r', defaultBranch: 'main', linkedAt: 0, linkedByUserId: 'boss',
    autoMergeEnabled: true, autoMergeUserIds: ['boss'], autoMergeAppUserIds: [] as string[], autoSyncBaseEnabled: false };
  const calls: unknown[] = [];
  const projectService = {
    get: (id: string) => (id === 'p1' ? { id: 'p1', github: { ...github } } : null),
    setGithubAutoMerge: (_id: string, change: { enabled?: boolean; userIds?: string[]; appUserIds?: string[] }) => {
      calls.push(change);
      if (change.enabled !== undefined) github.autoMergeEnabled = change.enabled;
      if (change.userIds !== undefined) github.autoMergeUserIds = change.userIds;
      if (change.appUserIds !== undefined) github.autoMergeAppUserIds = change.appUserIds;
    },
    setGithubAutoSyncBase: () => {},
  };
  const deps = {
    config: { authMode: 'token', serverId: 'ws' },
    // Mirrors RoleService.resolveAgentPermissions: an owner resolves to every permission.
    roleService: {
      resolveAgentPermissions: (_s: string, _u: string, _a: string, _c: unknown, isOwner?: boolean) =>
        (isOwner ? { administrator: true, manage_project: true } : perms),
      hasPermission: () => false,
      hasAgentPermission: () => false,
    },
    projectService,
  } as unknown as RouteDeps;
  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'staffer');
    c.set('isOwner', opts.isOwner ?? false);
    await next();
  });
  app.route('', createRepoRoutes(deps));
  const put = (path: string, body: unknown) =>
    app.request(path, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { put, calls, github };
}

describe('auto-merge settings — admins only', () => {
  it('a member who can manage the project cannot put themselves on the list', async () => {
    const { put, calls, github } = appFor({ manage_project: true });
    const res = await put('/projects/p1/github/auto-merge', { userIds: ['boss', 'staffer'] });
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
    expect(github.autoMergeUserIds).toEqual(['boss']);
  });

  it('nor turn auto-merge on or off', async () => {
    const { put, calls } = appFor({ manage_project: true });
    expect((await put('/projects/p1/github/auto-merge', { enabled: false })).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('an admin can change both', async () => {
    const { put, github } = appFor({ administrator: true });
    expect((await put('/projects/p1/github/auto-merge', { userIds: ['boss', 'cto'] })).status).toBe(200);
    expect(github.autoMergeUserIds).toEqual(['boss', 'cto']);
  });

  it('app users are admin-only too, and saved apart from the members', async () => {
    const staff = appFor({ manage_project: true });
    expect((await staff.put('/projects/p1/github/auto-merge', { appUserIds: ['wu-1'] })).status).toBe(403);
    expect(staff.calls).toEqual([]);
    const admin = appFor({ administrator: true });
    expect((await admin.put('/projects/p1/github/auto-merge', { appUserIds: ['wu-1'] })).status).toBe(200);
    expect(admin.github).toMatchObject({ autoMergeUserIds: ['boss'], autoMergeAppUserIds: ['wu-1'] });
    expect((await admin.put('/projects/p1/github/auto-merge', { appUserIds: 'wu-1' })).status).toBe(400);
  });

  it('so can the workspace owner', async () => {
    const { put } = appFor({}, { isOwner: true });
    expect((await put('/projects/p1/github/auto-merge', { enabled: false })).status).toBe(200);
  });

  it('updating local main stays a project-manager setting — it merges nothing', async () => {
    const { put } = appFor({ manage_project: true });
    expect((await put('/projects/p1/github/auto-sync-base', { enabled: true })).status).toBe(200);
  });
});
