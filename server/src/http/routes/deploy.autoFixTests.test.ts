/**
 * Fix failed tests — the setting's endpoint and its "Start again". Gated like
 * pressing Deploy (`manage_project`), and every change re-arms it as the
 * caller: fix jobs are started as whoever set it up last.
 */
import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import type { AutoFixTestsConfig, AutoFixTestsState, Project } from '@runhq/server-protocol';
import { DEFAULT_AUTO_FIX_TESTS_CONFIG, MAX_AUTO_FIX_TESTS_ATTEMPTS } from '@runhq/server-protocol';
import { createDeployRoutes } from './deploy.js';
import type { RouteDeps, Variables } from './deps.js';

const STATE: AutoFixTestsState = { environmentId: 'env-prod', attempts: 2, lastRecordId: 'r', lastCommitSha: 's', lastTodoId: 't', lastJobId: 'j', lastStartedAt: 1 };

function appFor(perms: Record<string, boolean>, initial: Partial<Project> = {}) {
  let project = {
    id: 'p1',
    deployConfig: { environments: [
      { id: 'env-prod', name: 'production', branch: 'main', command: 'deploy', testCommand: 'pnpm test', onDeploySuccess: 'none' },
      { id: 'env-stg', name: 'staging', branch: 'main', command: 'deploy', testCommand: 'pnpm test', onDeploySuccess: 'none' },
    ] },
    autoFixTests: { ...DEFAULT_AUTO_FIX_TESTS_CONFIG },
    autoFixTestsState: null,
    ...initial,
  } as unknown as Project;
  const emitted: Project[] = [];
  const reset: string[] = [];
  const deps = {
    config: { authMode: 'token', serverId: 'ws' },
    roleService: {
      resolveAgentPermissions: () => perms,
      hasPermission: () => false,
      hasAgentPermission: () => false,
    },
    projectService: {
      get: (id: string) => (id === 'p1' ? project : null),
      setAutoFixTests: (_id: string, config: AutoFixTestsConfig) => { project = { ...project, autoFixTests: config }; },
      setAutoFixTestsState: (_id: string, state: AutoFixTestsState | null) => { project = { ...project, autoFixTestsState: state }; },
    },
    deployService: {},
    autoFixTestsService: { reset: (id: string) => { reset.push(id); return true; } },
    eventBus: { emit: (_e: string, p: Project) => { emitted.push(p); } },
  } as unknown as RouteDeps;
  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'u1');
    c.set('userName', 'Ada');
    c.set('isOwner', false);
    await next();
  });
  app.route('', createDeployRoutes(deps));
  const put = (body: unknown) =>
    app.request('/projects/p1/deploy/auto-fix', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const postReset = () => app.request('/projects/p1/deploy/auto-fix/reset', { method: 'POST' });
  return { put, postReset, emitted, reset, get project() { return project; } };
}

const DEPLOYER = { manage_project: true };

describe('PUT /projects/:id/deploy/auto-fix', () => {
  it('turns it on for an environment as the caller, with the default tries, and tells every viewer', async () => {
    const h = appFor(DEPLOYER);
    const res = await h.put({ enabled: true, environmentId: 'env-prod' });
    expect(res.status).toBe(200);
    expect(h.project.autoFixTests).toEqual({
      enabled: true, environmentId: 'env-prod', maxAttempts: 3, armedBy: { userId: 'u1', userName: 'Ada' },
    });
    expect(h.emitted).toHaveLength(1);
  });

  it('keeps the count when only the tries change; switching or moving it starts the count over', async () => {
    const on = { autoFixTests: { enabled: true, environmentId: 'env-prod', maxAttempts: 3, armedBy: null }, autoFixTestsState: STATE } as Partial<Project>;
    let h = appFor(DEPLOYER, on);
    expect((await h.put({ maxAttempts: 5 })).status).toBe(200);
    expect(h.project.autoFixTests?.maxAttempts).toBe(5);
    expect(h.project.autoFixTests?.armedBy).toEqual({ userId: 'u1', userName: 'Ada' });
    expect(h.project.autoFixTestsState).toEqual(STATE);

    h = appFor(DEPLOYER, on);
    await h.put({ environmentId: 'env-stg' });
    expect(h.project.autoFixTestsState).toBeNull();

    h = appFor(DEPLOYER, on);
    await h.put({ enabled: false });
    expect(h.project.autoFixTestsState).toBeNull();
  });

  it('refuses to turn on with no environment, or one the project does not have', async () => {
    expect((await appFor(DEPLOYER).put({ enabled: true })).status).toBe(400);
    expect((await appFor(DEPLOYER).put({ enabled: true, environmentId: 'env-nope' })).status).toBe(400);
  });

  it.each([0, 1.5, MAX_AUTO_FIX_TESTS_ATTEMPTS + 1, '3'])('refuses the tries %s', async (maxAttempts) => {
    expect((await appFor(DEPLOYER).put({ maxAttempts })).status).toBe(400);
  });

  it('refuses a caller who may not deploy', async () => {
    const h = appFor({});
    expect((await h.put({ enabled: true, environmentId: 'env-prod' })).status).toBe(403);
    expect(h.project.autoFixTests?.enabled).toBe(false);
  });
});

describe('POST /projects/:id/deploy/auto-fix/reset', () => {
  it('starts the count over', async () => {
    const h = appFor(DEPLOYER);
    expect((await h.postReset()).status).toBe(200);
    expect(h.reset).toEqual(['p1']);
  });

  it('refuses a caller who may not deploy', async () => {
    const h = appFor({});
    expect((await h.postReset()).status).toBe(403);
    expect(h.reset).toEqual([]);
  });
});
