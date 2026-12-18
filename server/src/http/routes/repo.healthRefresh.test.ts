import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { createRepoRoutes } from './repo.js';
import type { RouteDeps, Variables } from './deps.js';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { ProjectService } from '../../services/TankService.js';

/**
 * The GitHub default-branch mirror (`Project.github.defaultBranch`, which
 * feeds the computed `baseBranch` in Auto mode) is written once at link time
 * and never refreshed — so when a repo's default branch is renamed on GitHub
 * (main -> trunk), the workspace silently keeps pointing PRs/previews at the
 * stale branch until a manual relink. The link-health poll already round-trips
 * to GitHub on every check; this suite verifies it self-heals the mirror
 * whenever the BE's response reports a different default branch.
 */
function makeApp(github: unknown, projectService: ProjectService, projectRepoService?: unknown) {
  const deps = {
    config: { authMode: 'none', serverId: 'ws' } as any,
    roleService: {} as any,
    github,
    projectService,
    projectRepoService,
  } as unknown as RouteDeps;
  const app = new Hono<{ Variables: Variables }>();
  app.route('', createRepoRoutes(deps));
  return app;
}

describe('GET /projects/:projectId/github/health — mirror self-heal', () => {
  let svc: ProjectService;
  beforeEach(() => { initDb({ path: ':memory:' }); svc = new ProjectService(getDb()); });
  afterEach(() => { closeDb(); });

  const mkLinkedProject = () => {
    const p = svc.create({ serverId: 'ws', name: 'P', startingFolder: '/tmp/p' } as never);
    svc.setGithubLink(p.id, {
      installationId: 1, repoOwner: 'o', repoName: 'r',
      defaultBranch: 'main', linkedAt: 1, linkedByUserId: null,
    });
    return p;
  };

  it('refreshes the stored mirror when GitHub health reports a drifted default branch, and Auto baseBranch follows', async () => {
    const p = mkLinkedProject();
    expect(svc.get(p.id)!.baseBranch).toBe('main');

    const github = {
      getLinkHealth: vi.fn(async () => ({ healthy: true, code: 'ok', reason: null, defaultBranch: 'trunk' })),
    };
    const app = makeApp(github, svc);
    const res = await app.request(`/projects/${p.id}/github/health`);
    expect(res.status).toBe(200);

    const updated = svc.get(p.id)!;
    expect(updated.github!.defaultBranch).toBe('trunk');
    expect(updated.baseBranch).toBe('trunk');
  });

  it('leaves the mirror untouched when defaultBranch is absent (older BE)', async () => {
    const p = mkLinkedProject();

    const github = {
      getLinkHealth: vi.fn(async () => ({ healthy: true, code: 'ok', reason: null })),
    };
    const app = makeApp(github, svc);
    const res = await app.request(`/projects/${p.id}/github/health`);
    expect(res.status).toBe(200);

    expect(svc.get(p.id)!.github!.defaultBranch).toBe('main');
  });

  it('still refreshes the mirror when a baseBranchOverride is set, but baseBranch keeps the override', async () => {
    const p = mkLinkedProject();
    svc.update(p.id, { baseBranchOverride: 'release' } as never);

    const github = {
      getLinkHealth: vi.fn(async () => ({ healthy: true, code: 'ok', reason: null, defaultBranch: 'trunk' })),
    };
    const app = makeApp(github, svc);
    const res = await app.request(`/projects/${p.id}/github/health`);
    expect(res.status).toBe(200);

    const updated = svc.get(p.id)!;
    expect(updated.github!.defaultBranch).toBe('trunk');
    expect(updated.baseBranchOverride).toBe('release');
    expect(updated.baseBranch).toBe('release');
  });

  it('does not write when the reported default branch already matches the stored mirror', async () => {
    const p = mkLinkedProject();
    const before = svc.get(p.id)!.updatedAt;

    const github = {
      getLinkHealth: vi.fn(async () => ({ healthy: true, code: 'ok', reason: null, defaultBranch: 'main' })),
    };
    const app = makeApp(github, svc);
    await app.request(`/projects/${p.id}/github/health`);

    const after = svc.get(p.id)!;
    expect(after.github!.defaultBranch).toBe('main');
    expect(after.updatedAt).toBe(before);
  });

  // Reviewer finding: the mirror-write must not share a try/catch with the
  // getLinkHealth call — if the write throws, the outer catch must not
  // discard an already-computed real (possibly unhealthy) verdict behind the
  // generic indeterminate-healthy fallback.
  it('returns the real (unhealthy) verdict as-is even when the mirror write fails', async () => {
    const p = mkLinkedProject();
    vi.spyOn(svc, 'setGithubDefaultBranch').mockImplementation(() => {
      throw new Error('database is locked');
    });

    const github = {
      getLinkHealth: vi.fn(async () => ({
        healthy: false, code: 'push_blocked', reason: 'App suspended', defaultBranch: 'trunk',
      })),
    };
    const app = makeApp(github, svc);
    const res = await app.request(`/projects/${p.id}/github/health`);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.data).toEqual({ healthy: false, code: 'push_blocked', reason: 'App suspended', defaultBranch: 'trunk' });

    // The mirror itself is left stale (the write failed) — but that must
    // never surface as a false "healthy" response.
    expect(svc.get(p.id)!.github!.defaultBranch).toBe('main');
  });
});

/**
 * `base_branch_missing`: the health poll already round-trips to GitHub, and
 * `ProjectRepoService.remoteBranchExists` gives a tri-state read on whether
 * the project's effective base branch (override ?? mirror) still exists on
 * the remote. Only a POSITIVE "no such branch" (`false`) should downgrade the
 * verdict — an indeterminate remote (`null`, e.g. offline/auth) must never
 * false-alarm the user into thinking their base branch vanished.
 */
describe('GET /projects/:projectId/github/health — base_branch_missing', () => {
  let svc: ProjectService;
  beforeEach(() => { initDb({ path: ':memory:' }); svc = new ProjectService(getDb()); });
  afterEach(() => { closeDb(); });

  const mkLinkedProject = () => {
    const p = svc.create({ serverId: 'ws', name: 'P', startingFolder: '/tmp/p' } as never);
    svc.setGithubLink(p.id, {
      installationId: 1, repoOwner: 'o', repoName: 'r',
      defaultBranch: 'main', linkedAt: 1, linkedByUserId: null,
    });
    return p;
  };

  it('reports base_branch_missing when the remote positively confirms the base branch is gone', async () => {
    const p = mkLinkedProject();
    const github = {
      getLinkHealth: vi.fn(async () => ({ healthy: true, code: 'ok', reason: null })),
    };
    const projectRepoService = { remoteBranchExists: vi.fn(async () => false) };
    const app = makeApp(github, svc, projectRepoService);
    const res = await app.request(`/projects/${p.id}/github/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({
      healthy: false,
      code: 'base_branch_missing',
      reason: "Base branch 'main' no longer exists on GitHub — pick a branch in Base branch settings.",
    });
    expect(projectRepoService.remoteBranchExists).toHaveBeenCalledWith(p.id, 'main');
  });

  it('stays ok when remoteBranchExists is unknown (null) — never degrades on an indeterminate remote', async () => {
    const p = mkLinkedProject();
    const github = {
      getLinkHealth: vi.fn(async () => ({ healthy: true, code: 'ok', reason: null })),
    };
    const projectRepoService = { remoteBranchExists: vi.fn(async () => null) };
    const app = makeApp(github, svc, projectRepoService);
    const res = await app.request(`/projects/${p.id}/github/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({ healthy: true, code: 'ok', reason: null });
  });

  it('stays ok when the base branch positively exists on the remote', async () => {
    const p = mkLinkedProject();
    const github = {
      getLinkHealth: vi.fn(async () => ({ healthy: true, code: 'ok', reason: null })),
    };
    const projectRepoService = { remoteBranchExists: vi.fn(async () => true) };
    const app = makeApp(github, svc, projectRepoService);
    const res = await app.request(`/projects/${p.id}/github/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({ healthy: true, code: 'ok', reason: null });
  });

  it('does not check the base branch at all when the BE already reports unhealthy', async () => {
    const p = mkLinkedProject();
    const github = {
      getLinkHealth: vi.fn(async () => ({ healthy: false, code: 'push_blocked', reason: 'App suspended' })),
    };
    const projectRepoService = { remoteBranchExists: vi.fn(async () => false) };
    const app = makeApp(github, svc, projectRepoService);
    const res = await app.request(`/projects/${p.id}/github/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({ healthy: false, code: 'push_blocked', reason: 'App suspended' });
    expect(projectRepoService.remoteBranchExists).not.toHaveBeenCalled();
  });

  it('does not 500 and reports the BE-derived verdict as-is when remoteBranchExists throws', async () => {
    const p = mkLinkedProject();
    const github = {
      getLinkHealth: vi.fn(async () => ({ healthy: true, code: 'ok', reason: null })),
    };
    const projectRepoService = {
      remoteBranchExists: vi.fn(async () => { throw new Error('git ls-remote timed out'); }),
    };
    const app = makeApp(github, svc, projectRepoService);
    const res = await app.request(`/projects/${p.id}/github/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual({ healthy: true, code: 'ok', reason: null });
  });

  it('uses the FRESH project state (post mirror-refresh) to compute the effective base branch', async () => {
    const p = mkLinkedProject();
    // BE reports a drifted default branch — Task 5's refresh should persist
    // 'trunk' as the new mirror before this check runs, so the base-branch
    // check must query against 'trunk', not the stale 'main'.
    const github = {
      getLinkHealth: vi.fn(async () => ({ healthy: true, code: 'ok', reason: null, defaultBranch: 'trunk' })),
    };
    const projectRepoService = { remoteBranchExists: vi.fn(async () => true) };
    const app = makeApp(github, svc, projectRepoService);
    const res = await app.request(`/projects/${p.id}/github/health`);
    expect(res.status).toBe(200);
    expect(projectRepoService.remoteBranchExists).toHaveBeenCalledWith(p.id, 'trunk');
    expect(svc.get(p.id)!.baseBranch).toBe('trunk');
  });
});
