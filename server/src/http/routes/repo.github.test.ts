import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { createRepoRoutes } from './repo.js';
import type { RouteDeps, Variables } from './deps.js';
import { RepoLinkError } from '../../services/repo/ProjectRepoService.js';

/**
 * The workspace's GitHub link surface. What is NOT here is the point: this
 * process never proxies a member's GitHub identity to the BE (no install /
 * connect / browse / create / authorize routes). It links only repositories a
 * member already authorized for a project from their own browser session, by
 * asking the BE to resolve the AUTHORIZED repo — never by browsing, and never
 * from a client-supplied clone URL.
 */

const OCTO_APP = { full_name: 'octo/app', owner: 'octo', name: 'app', clone_url: 'https://github.com/octo/app.git', default_branch: 'main', private: true };

const notAuthorized = () => Object.assign(new Error('Repository is not authorized for this workspace'), { status: 403, code: 'repo_not_authorized' });

/**
 * Roles as the link route reads them: `admins` hold an administrator role; an
 * owner holds none but resolves to every permission; anyone else is a member
 * with manage_project (enough to link a repo, not to choose who auto-merges).
 */
function stubRoles(admins: string[] = []) {
  return {
    computeAdminSet: () => new Set(admins),
    resolveAgentPermissions: (_s: string, userId: string, _c: string, _cat: unknown, isOwner?: boolean) =>
      isOwner || admins.includes(userId) ? { administrator: true, manage_project: true } : { manage_project: true },
  };
}

function makeApp(over: Partial<RouteDeps> = {}, opts: { userId?: string; isOwner?: boolean } = {}) {
  const projectRepoService = {
    cloneAndLink: vi.fn(async () => {}),
    adoptAndLink: vi.fn(async () => {}),
    publishAndLink: vi.fn(async () => {}),
    replaceAndLink: vi.fn(async () => {}),
    connect: vi.fn(async () => {}),
    unlink: vi.fn(async () => {}),
  };
  const github = {
    // The BE resolves a repo only when THIS workspace is authorized for it.
    // octo/app on installation 5 is; nothing else.
    getRepo: vi.fn(async ({ installationId, owner, repo }: { installationId?: number; owner: string; repo: string }) => {
      if (installationId === 5 && owner === 'octo' && repo === 'app') return OCTO_APP;
      throw notAuthorized();
    }),
    revokeRepoGrant: vi.fn(async () => {}),
  };
  const projectService = { get: (id: string) => (id === 'p1' ? { id: 'p1', github: null } : null) };
  const deps = {
    config: { authMode: 'none', serverId: 'ws' } as any,
    roleService: stubRoles() as any,
    projectRepoService, github, projectService,
    ...over,
  } as unknown as RouteDeps;
  const app = new Hono<{ Variables: Variables }>();
  if (opts.userId) app.use('*', async (c, next) => { c.set('userId', opts.userId!); c.set('isOwner', opts.isOwner ?? false); await next(); });
  app.route('', createRepoRoutes(deps));
  return { app, projectRepoService, github };
}

const json = { 'content-type': 'application/json' };
const link = (app: Hono<any>, body: Record<string, unknown>) =>
  app.request('/projects/p1/github/link', { method: 'POST', headers: json, body: JSON.stringify(body) });

describe('repo github routes', () => {
  // ── The workspace no longer acts on a member's GitHub identity ──────────────

  it('serves NO member-identity GitHub routes (they live browser → BE)', async () => {
    const { app } = makeApp({}, { userId: 'user_1' });
    const gone = [
      ['GET', '/github/install-url'],
      ['GET', '/github/installations'],
      ['GET', '/github/installations/5/repos'],
      ['GET', '/github/user-installations'],
      ['POST', '/github/installations/5/associate'],
      ['GET', '/github/connect-url'],
      ['GET', '/github/me/connection'],
      ['POST', '/github/me/disconnect'],
      ['GET', '/github/me/installations'],
      ['GET', '/github/me/installations/5/repos'],
      ['POST', '/github/me/installations/5/repos'],
    ] as const;
    for (const [method, path] of gone) {
      const res = await app.request(path, { method, headers: { Authorization: 'Bearer tok_member' } });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
  });

  // ── Linking: only an already-authorized repo, resolved by the BE ────────────

  it('POST link (clone) resolves the AUTHORIZED repo from the BE and clones GitHub\'s own clone_url', async () => {
    const { app, projectRepoService, github } = makeApp({}, { userId: 'user_1' });
    const res = await link(app, {
      mode: 'clone', installationId: 5, owner: 'octo', repo: 'app',
      // Malicious body: an SSRF payload as cloneUrl + a spoofed defaultBranch. Both must be ignored.
      cloneUrl: 'http://169.254.169.254/latest/meta-data/', defaultBranch: 'evil',
    });
    expect(res.status).toBe(200);
    expect(github.getRepo).toHaveBeenCalledWith({ installationId: 5, owner: 'octo', repo: 'app' });
    expect(projectRepoService.cloneAndLink).toHaveBeenCalledWith('p1', expect.objectContaining({
      installationId: 5, owner: 'octo', repo: 'app',
      cloneUrl: 'https://github.com/octo/app.git', defaultBranch: 'main', linkedByUserId: 'user_1',
    }));
  });

  it('POST link 403s (repo_not_authorized) when no member authorized the repo for this workspace', async () => {
    const { app, projectRepoService } = makeApp({}, { userId: 'user_1' });
    for (const mode of ['clone', 'adopt', 'replace', 'connect']) {
      const res = await link(app, { mode, installationId: 5, owner: 'octo', repo: 'secret-side-project' });
      expect(res.status, mode).toBe(403);
      expect((await res.json()).code).toBe('repo_not_authorized');
    }
    expect(projectRepoService.cloneAndLink).not.toHaveBeenCalled();
    expect(projectRepoService.adoptAndLink).not.toHaveBeenCalled();
    expect(projectRepoService.replaceAndLink).not.toHaveBeenCalled();
    expect(projectRepoService.connect).not.toHaveBeenCalled();
  });

  it('POST link 404s when GitHub no longer has the (authorized) repo', async () => {
    const github = {
      getRepo: vi.fn(async () => { throw Object.assign(new Error('Not Found'), { status: 404 }); }),
      revokeRepoGrant: vi.fn(async () => {}),
    };
    const { app, projectRepoService } = makeApp({ github } as any, { userId: 'user_1' });
    const res = await link(app, { mode: 'clone', installationId: 5, owner: 'octo', repo: 'app' });
    expect(res.status).toBe(404);
    expect(projectRepoService.cloneAndLink).not.toHaveBeenCalled();
  });

  it('POST link REVOKES the project\'s grant when cloning fails (no stale authorization behind a failed link)', async () => {
    const { app, projectRepoService, github } = makeApp({}, { userId: 'user_1' });
    projectRepoService.cloneAndLink.mockRejectedValueOnce(new Error('clone failed'));
    const res = await link(app, { mode: 'clone', installationId: 5, owner: 'octo', repo: 'app' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('clone failed');
    expect(github.revokeRepoGrant).toHaveBeenCalledWith('p1', { installationId: 5, owner: 'octo', repo: 'app' });
  });

  it('POST link surfaces a COMBINED error when both clone and grant-revoke fail (not silent)', async () => {
    const github = {
      getRepo: vi.fn(async () => OCTO_APP),
      revokeRepoGrant: vi.fn(async () => { throw new Error('BE down'); }),
    };
    const { app, projectRepoService } = makeApp({ github } as any, { userId: 'user_1' });
    projectRepoService.cloneAndLink.mockRejectedValueOnce(new Error('clone failed'));
    const res = await link(app, { mode: 'clone', installationId: 5, owner: 'octo', repo: 'app' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('revoking the GitHub authorization also failed');
  });

  it('POST link 409s (already_linked) when the project is already linked — unlink first', async () => {
    const projectService = { get: () => ({ id: 'p1', github: { installationId: 5, repoOwner: 'octo', repoName: 'app' } }) };
    const { app, projectRepoService, github } = makeApp({ projectService } as any, { userId: 'user_1' });
    const res = await link(app, { mode: 'clone', installationId: 5, owner: 'octo', repo: 'other' });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('already_linked');
    expect(projectRepoService.cloneAndLink).not.toHaveBeenCalled();
    expect(github.getRepo).not.toHaveBeenCalled();
  });

  it('POST link 400s on a malformed body or unknown mode without touching the BE', async () => {
    const { app, github } = makeApp({}, { userId: 'user_1' });
    expect((await link(app, { mode: 'clone', installationId: 5, owner: 'octo' })).status).toBe(400);
    expect((await link(app, { mode: 'teleport', installationId: 5, owner: 'octo', repo: 'app' })).status).toBe(400);
    expect(github.getRepo).not.toHaveBeenCalled();
  });

  it('POST link (clone) returns a structured conflict when the folder already has the same repo', async () => {
    const { app, projectRepoService } = makeApp();
    projectRepoService.cloneAndLink.mockRejectedValueOnce(
      new RepoLinkError('same_repo_exists', 'This folder already contains this GitHub repo.'),
    );
    const res = await link(app, { mode: 'clone', installationId: 5, owner: 'octo', repo: 'app' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ success: false, code: 'same_repo_exists' });
  });

  it('POST link (adopt) adopts the folder with GitHub\'s own clone_url (SSRF guard)', async () => {
    const { app, projectRepoService } = makeApp();
    const res = await link(app, { mode: 'adopt', installationId: 5, owner: 'octo', repo: 'app', cloneUrl: 'http://169.254.169.254/', defaultBranch: 'evil' });
    expect(res.status).toBe(200);
    expect(projectRepoService.adoptAndLink).toHaveBeenCalledWith('p1', expect.objectContaining({
      owner: 'octo', repo: 'app', cloneUrl: 'https://github.com/octo/app.git', defaultBranch: 'main',
    }));
    expect(projectRepoService.cloneAndLink).not.toHaveBeenCalled();
  });

  it('POST link (publish) pushes to GitHub\'s own clone_url (SSRF guard)', async () => {
    const { app, projectRepoService } = makeApp();
    const res = await link(app, { mode: 'publish', installationId: 5, owner: 'octo', repo: 'app', cloneUrl: 'http://169.254.169.254/', defaultBranch: 'evil' });
    expect(res.status).toBe(200);
    expect(projectRepoService.publishAndLink).toHaveBeenCalledWith('p1', expect.objectContaining({
      owner: 'octo', repo: 'app', cloneUrl: 'https://github.com/octo/app.git', defaultBranch: 'main',
    }));
    expect(projectRepoService.cloneAndLink).not.toHaveBeenCalled();
  });

  it('POST link (replace) replaces the folder with GitHub\'s own clone_url (SSRF guard)', async () => {
    const { app, projectRepoService } = makeApp();
    const res = await link(app, { mode: 'replace', installationId: 5, owner: 'octo', repo: 'app', cloneUrl: 'http://169.254.169.254/', defaultBranch: 'evil' });
    expect(res.status).toBe(200);
    expect(projectRepoService.replaceAndLink).toHaveBeenCalledWith('p1', expect.objectContaining({
      owner: 'octo', repo: 'app', cloneUrl: 'https://github.com/octo/app.git', defaultBranch: 'main',
    }));
  });

  it('POST link (connect) records GitHub\'s TRUE default branch, not the checked-out one', async () => {
    const { app, projectRepoService } = makeApp({}, { userId: 'user_1' });
    const res = await link(app, { mode: 'connect', installationId: 5, owner: 'octo', repo: 'app', defaultBranch: 'evil' });
    expect(res.status).toBe(200);
    expect(projectRepoService.connect).toHaveBeenCalledWith('p1', {
      installationId: 5,
      linkedByUserId: 'user_1',
      owner: 'octo',
      repo: 'app',
      defaultBranch: 'main',
      autoMergeUserIds: ['user_1'],
    });
  });

  // ── Auto-merge starts on for the admins' work ───────────────────────────────

  const tokenAuth = (admins: string[]) => ({ config: { authMode: 'token', serverId: 'ws' } as any, roleService: stubRoles(admins) as any });

  it('POST link seeds auto-merge with the workspace admins and an owner who links', async () => {
    const { app, projectRepoService } = makeApp(tokenAuth(['admin_1', 'admin_2']), { userId: 'owner_1', isOwner: true });
    expect((await link(app, { mode: 'clone', installationId: 5, owner: 'octo', repo: 'app' })).status).toBe(200);
    expect(projectRepoService.cloneAndLink).toHaveBeenCalledWith('p1', expect.objectContaining({
      autoMergeUserIds: ['admin_1', 'admin_2', 'owner_1'],
    }));
  });

  it('POST link never seeds a member who links without being an admin', async () => {
    const { app, projectRepoService } = makeApp(tokenAuth(['admin_1']), { userId: 'member_1' });
    expect((await link(app, { mode: 'connect', installationId: 5, owner: 'octo', repo: 'app' })).status).toBe(200);
    expect(projectRepoService.connect).toHaveBeenCalledWith('p1', expect.objectContaining({ autoMergeUserIds: ['admin_1'] }));
  });

  it('GitHub link endpoints require authorization (403 when unauthenticated under token auth)', async () => {
    // authMode 'token' with no auth middleware → no userId → requireServerPermission denies.
    const { app } = makeApp({ config: { authMode: 'token', serverId: 'ws' } as any });
    expect((await app.request('/projects/p1/github')).status).toBe(403);
    expect((await link(app, { mode: 'clone', installationId: 5, owner: 'octo', repo: 'app' })).status).toBe(403);
  });

  // ── Unlink: always drops the grant first ─────────────────────────────────────

  it('DELETE link calls unlink', async () => {
    const { app, projectRepoService } = makeApp();
    const res = await app.request('/projects/p1/github/link', { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(projectRepoService.unlink).toHaveBeenCalledWith('p1');
  });

  it('DELETE link revokes this project\'s git-token grant', async () => {
    const projectService = { get: () => ({ id: 'p1', github: { installationId: 5, repoOwner: 'octo', repoName: 'app' } }) };
    const { app, projectRepoService, github } = makeApp({ projectService } as any, { userId: 'user_1' });
    const res = await app.request('/projects/p1/github/link', { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(projectRepoService.unlink).toHaveBeenCalledWith('p1');
    expect(github.revokeRepoGrant).toHaveBeenCalledWith('p1', { installationId: 5, owner: 'octo', repo: 'app' });
  });

  it('DELETE link 502s and does NOT unlink when the grant revoke keeps failing (no stale grant behind a removed link)', async () => {
    const projectService = { get: () => ({ id: 'p1', github: { installationId: 5, repoOwner: 'octo', repoName: 'app' } }) };
    const github = { revokeRepoGrant: vi.fn(async () => { throw new Error('BE down'); }) };
    const { app, projectRepoService } = makeApp({ projectService, github } as any, { userId: 'user_1' });
    const res = await app.request('/projects/p1/github/link', { method: 'DELETE' });
    expect(res.status).toBe(502);
    expect(projectRepoService.unlink).not.toHaveBeenCalled();
    expect(github.revokeRepoGrant).toHaveBeenCalledTimes(3); // retried before giving up
  });
});
