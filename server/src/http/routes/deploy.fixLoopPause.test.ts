/**
 * Deploy until it works — Pause / Resume. Gated like stopping it
 * (`manage_project`); the service decides whether there is anything to pause.
 */
import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import type { DeployFixLoop, Project } from '@runhq/server-protocol';
import { DeployFixLoopService } from '../../services/DeployFixLoopService.js';
import { createDeployRoutes } from './deploy.js';
import type { RouteDeps, Variables } from './deps.js';

const LOOP: DeployFixLoop = {
  environmentId: 'env-patch', todoId: 't', armedBy: { userId: 'u0', userName: 'Ana' }, startedAt: 1, failures: 2,
  lastRecordId: null, lastFailureAt: null, landedAt: null, branch: null,
};

function appFor(perms: Record<string, boolean>) {
  let project = { id: 'p1', deployFixLoops: [LOOP] } as unknown as Project;
  const notes: string[] = [];
  const projectService = {
    get: (id: string) => (id === 'p1' ? project : null),
    setDeployFixLoops: (_id: string, loops: DeployFixLoop[]) => { project = { ...project, deployFixLoops: loops }; },
  };
  const deployFixLoopService = new DeployFixLoopService({
    projectService,
    eventBus: { on: () => undefined, emit: () => undefined },
    mayAct: () => true,
    todoIdOfBranch: () => null,
    sendToJob: async () => null,
    noteToJob: ({ note }) => { notes.push(note); },
    linkTicket: async () => undefined,
    jobOfTask: () => null,
    nothingToLand: async () => false,
    isRunning: () => false,
    redeploy: async () => undefined,
    listProjects: () => [project],
    latestRun: () => null,
  });
  const deps = {
    config: { authMode: 'token', serverId: 'ws' },
    roleService: { resolveAgentPermissions: () => perms, hasPermission: () => false, hasAgentPermission: () => false },
    projectService,
    deployService: {},
    deployFixLoopService,
    eventBus: { emit: () => undefined },
  } as unknown as RouteDeps;
  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'u1');
    c.set('userName', 'Ada');
    c.set('isOwner', false);
    await next();
  });
  app.route('', createDeployRoutes(deps));
  const call = (method: 'PUT' | 'DELETE', env = 'env-patch') => app.request(`/projects/p1/deploy/fix-loop/${env}/pause`, { method });
  return { call, notes, get loop() { return project.deployFixLoops?.[0]; } };
}

describe('PUT/DELETE /projects/:id/deploy/fix-loop/:env/pause', () => {
  it('pauses, naming who did, keeps the count, and resumes', async () => {
    const h = appFor({ manage_project: true });
    const paused = await h.call('PUT');
    expect(paused.status).toBe(200);
    expect(h.loop).toMatchObject({ pausedBy: 'Ada', failures: 2, todoId: 't' });
    expect(h.loop?.pausedAt).toBeTruthy();
    expect(h.notes[0]).toContain('Ada paused Deploy until it works');

    expect((await h.call('DELETE')).status).toBe(200);
    expect(h.loop).toMatchObject({ pausedAt: null, pausedBy: null, failures: 2 });
  });

  it('refuses without manage_project', async () => {
    const h = appFor({});
    expect((await h.call('PUT')).status).toBe(403);
    expect(h.loop?.pausedAt).toBeFalsy();
  });

  it('409s when there is nothing to pause or resume', async () => {
    const h = appFor({ manage_project: true });
    expect((await h.call('DELETE')).status).toBe(409);
    expect((await h.call('PUT', 'env-other')).status).toBe(409);
  });
});
