/**
 * What "Merge when ready" is doing with a branch, read from the server itself.
 *
 * Regression: a finished job read "Done" beside a Merge button for 13 minutes
 * while its audit failed, a fix round ran and a re-audit ran — nothing said so.
 * The job header now asks AutoMergeService for its word on the branch, and can
 * ask it to try again after GitHub refused.
 */
import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import type { AutoMergeStatus } from '@runhq/server-protocol';
import { createRepoRoutes } from './repo.js';
import type { RouteDeps, Variables } from './deps.js';

const STATUS: AutoMergeStatus = {
  projectId: 'p1', branch: 'ticket-x', jobId: 'j1', decision: 'audit_pending', prNumber: 7, headSha: 'sha1',
  since: 1, trustGap: null, refusal: null,
};

function appFor(perms: Record<string, boolean>, opts: { withService?: boolean } = {}) {
  const autoMergeService = {
    statusOf: vi.fn(async () => STATUS),
    retry: vi.fn(async () => ({ ...STATUS, decision: 'merged' as const })),
  };
  const deps = {
    config: { authMode: 'token', serverId: 'ws' },
    roleService: {
      resolveAgentPermissions: () => perms,
      hasPermission: () => false,
      hasAgentPermission: () => false,
    },
    projectService: { get: (id: string) => (id === 'p1' ? { id: 'p1', github: {} } : null) },
    ...(opts.withService === false ? {} : { autoMergeService }),
  } as unknown as RouteDeps;
  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'u1');
    c.set('isOwner', false);
    await next();
  });
  app.route('', createRepoRoutes(deps));
  const post = (path: string, body: unknown) =>
    app.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { app, post, autoMergeService };
}

describe('GET /projects/:id/github/auto-merge', () => {
  it('answers with the service’s word on the branch', async () => {
    const { app, autoMergeService } = appFor({ manage_project: true });
    const res = await app.request('/projects/p1/github/auto-merge?branch=ticket-x');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: STATUS });
    expect(autoMergeService.statusOf).toHaveBeenCalledWith('p1', 'ticket-x');
  });

  it('needs a branch', async () => {
    const { app } = appFor({ manage_project: true });
    expect((await app.request('/projects/p1/github/auto-merge')).status).toBe(400);
  });

  it('answers null when auto-merge is not running on this workspace', async () => {
    const { app } = appFor({ manage_project: true }, { withService: false });
    expect(await (await app.request('/projects/p1/github/auto-merge?branch=ticket-x')).json()).toEqual({ success: true, data: null });
  });

  it('is refused without project access', async () => {
    const { app, autoMergeService } = appFor({});
    expect((await app.request('/projects/p1/github/auto-merge?branch=ticket-x')).status).toBe(403);
    expect(autoMergeService.statusOf).not.toHaveBeenCalled();
  });
});

describe('POST /projects/:id/github/auto-merge/retry', () => {
  it('asks the service to try again and answers with what it concluded', async () => {
    const { post, autoMergeService } = appFor({ manage_project: true });
    const res = await post('/projects/p1/github/auto-merge/retry', { branch: 'ticket-x' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, data: { decision: 'merged' } });
    expect(autoMergeService.retry).toHaveBeenCalledWith('p1', 'ticket-x');
  });

  it('takes the Merge button’s permission', async () => {
    const { post, autoMergeService } = appFor({});
    expect((await post('/projects/p1/github/auto-merge/retry', { branch: 'ticket-x' })).status).toBe(403);
    expect(autoMergeService.retry).not.toHaveBeenCalled();
  });
});
