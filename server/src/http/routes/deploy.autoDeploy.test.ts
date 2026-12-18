/**
 * Deploy after merging — the setting's endpoint and the Cancel of the deploy it
 * scheduled. Gated like pressing Deploy (`manage_project`): it only decides
 * WHEN a deploy runs, and anyone who may deploy may already run one any time.
 */
import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import type { AutoDeployConfig, Project } from '@runhq/server-protocol';
import { DEFAULT_AUTO_DEPLOY_CONFIG, MAX_AUTO_DEPLOY_DELAY_MS } from '@runhq/server-protocol';
import { createDeployRoutes } from './deploy.js';
import type { RouteDeps, Variables } from './deps.js';

function appFor(perms: Record<string, boolean>) {
  let project = {
    id: 'p1',
    deployConfig: { environments: [{ id: 'env-prod', name: 'production', branch: 'main', command: 'deploy', onDeploySuccess: 'none' }] },
    autoDeploy: { ...DEFAULT_AUTO_DEPLOY_CONFIG },
  } as unknown as Project;
  const emitted: Project[] = [];
  const cancelled: string[] = [];
  const deps = {
    config: { authMode: 'token', serverId: 'ws' },
    roleService: {
      resolveAgentPermissions: () => perms,
      hasPermission: () => false,
      hasAgentPermission: () => false,
    },
    projectService: {
      get: (id: string) => (id === 'p1' ? project : null),
      setAutoDeploy: (_id: string, config: AutoDeployConfig) => { project = { ...project, autoDeploy: config }; },
    },
    deployService: {},
    autoDeployService: { cancel: (id: string) => { cancelled.push(id); return true; } },
    eventBus: { emit: (_e: string, p: Project) => { emitted.push(p); } },
  } as unknown as RouteDeps;
  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'u1');
    c.set('isOwner', false);
    await next();
  });
  app.route('', createDeployRoutes(deps));
  const put = (body: unknown) =>
    app.request('/projects/p1/deploy/auto', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const del = () => app.request('/projects/p1/deploy/scheduled', { method: 'DELETE' });
  return { put, del, emitted, cancelled, get project() { return project; } };
}

const DEPLOYER = { manage_project: true };

describe('PUT /projects/:id/deploy/auto', () => {
  it('turns it on for an environment, keeps the default one-hour wait, and tells every viewer', async () => {
    const h = appFor(DEPLOYER);
    const res = await h.put({ enabled: true, environmentId: 'env-prod' });
    expect(res.status).toBe(200);
    expect(h.project.autoDeploy).toEqual({ enabled: true, environmentId: 'env-prod', delayMs: 60 * 60 * 1000 });
    expect(h.emitted).toHaveLength(1);
  });

  it('accepts a zero wait — deploy as soon as the work lands', async () => {
    const h = appFor(DEPLOYER);
    expect((await h.put({ enabled: true, environmentId: 'env-prod', delayMs: 0 })).status).toBe(200);
    expect(h.project.autoDeploy?.delayMs).toBe(0);
  });

  it('refuses to turn on with no environment to deploy', async () => {
    const h = appFor(DEPLOYER);
    expect((await h.put({ enabled: true })).status).toBe(400);
  });

  it('refuses an environment the project does not have', async () => {
    const h = appFor(DEPLOYER);
    expect((await h.put({ enabled: true, environmentId: 'env-nope' })).status).toBe(400);
  });

  it.each([-1, 1.5, MAX_AUTO_DEPLOY_DELAY_MS + 1, '3600000'])('refuses the wait %s', async (delayMs) => {
    const h = appFor(DEPLOYER);
    expect((await h.put({ delayMs })).status).toBe(400);
  });

  it('refuses a caller who may not deploy', async () => {
    const h = appFor({});
    expect((await h.put({ enabled: true, environmentId: 'env-prod' })).status).toBe(403);
    expect(h.project.autoDeploy?.enabled).toBe(false);
  });
});

describe('DELETE /projects/:id/deploy/scheduled', () => {
  it('cancels the scheduled deploy', async () => {
    const h = appFor(DEPLOYER);
    expect((await h.del()).status).toBe(200);
    expect(h.cancelled).toEqual(['p1']);
  });

  it('refuses a caller who may not deploy', async () => {
    const h = appFor({});
    expect((await h.del()).status).toBe(403);
    expect(h.cancelled).toEqual([]);
  });
});
