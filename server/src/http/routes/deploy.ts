import { Hono, type Context } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';
import type { DeployTicketKind } from '@runhq/server-protocol';
import {
  isValidAutoDeployDelay,
  isValidAutoFixTestsMaxAttempts,
  deployFixLoopReadiness,
  DEPLOY_FIX_LOOP_NOT_READY,
  MAX_AUTO_DEPLOY_DELAY_MS,
  MAX_AUTO_FIX_TESTS_ATTEMPTS,
} from '@runhq/server-protocol';
import { DeployError } from '../../services/DeployService.js';

/**
 * Deploy tab routes.
 *
 * - GET  /projects/:projectId/deploy/history            → past runs (read).
 * - GET  /projects/:projectId/deploy/pending             → staged tickets the next
 *                                                          deploy would promote (read-only preview).
 * - POST /projects/:projectId/deploy                     → trigger a run (manage_project).
 * - PUT  /projects/:projectId/deploy/queue/:envId        → queue a deploy behind the run in flight
 *                                                          there; it starts when that run ends (manage_project).
 * - DELETE /projects/:projectId/deploy/queue/:envId      → drop the queued deploy (manage_project).
 * - POST /projects/:projectId/deploy/:recordId/interrupt → halt a running run (manage_project).
 * - PUT/DELETE /projects/:projectId/deploy/:recordId/audits/:auditId/skip → untick / tick back an
 *                                                          audit the running run has not reached (manage_project).
 * - PUT  /projects/:projectId/deploy/:recordId/tickets/:kind → remember the ticket filed
 *                                                          from a run's failure panel (manage_project).
 * - PUT  /projects/:projectId/deploy/auto                → deploy after merging: on/off, which
 *                                                          environment, how long to wait (manage_project).
 * - DELETE /projects/:projectId/deploy/scheduled         → cancel the deploy merges scheduled (manage_project).
 * - PUT  /projects/:projectId/deploy/auto-fix            → fix failed deploys: on/off, which
 *                                                          environment, how many tries (manage_project).
 * - POST /projects/:projectId/deploy/auto-fix/reset      → start counting tries again (manage_project).
 * - PUT  /projects/:projectId/deploy/fix-loop/:envId     → deploy until it works: arm it on a task (manage_project).
 * - PUT/DELETE /projects/:projectId/deploy/fix-loop/:envId/pause → pause / resume it (manage_project).
 * - DELETE /projects/:projectId/deploy/fix-loop/:envId   → stop it, or dismiss its note (manage_project).
 * - GET  /projects/:projectId/deploy/environments/:environmentId/changes → an environment's change
 *                                                          history: who changed which field (manage_project).
 *
 * The per-environment deploy *config* is part of the project record and is
 * read/written through the existing project GET / PATCH endpoints — there is no
 * separate config endpoint here.
 */
export function createDeployRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { config, roleService, deployService, autoDeployService, autoFixTestsService, deployFixLoopService, projectService, eventBus, deployEnvironmentChangeLog } = deps;
  const { requireServerPermission } = createPermissionHelpers(config, roleService);

  api.get('/projects/:projectId/deploy/history', (c) => {
    if (!deployService) return c.json({ success: false, error: 'Deploy not available' }, 503);
    // Deploy history exposes deploy commands, branches, and captured output —
    // gate it on the same capability that can trigger a deploy. Members who
    // can't deploy don't get to inspect the deploy log either.
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const history = deployService.listHistory(c.req.param('projectId'));
    return c.json({ success: true, data: history });
  });

  // An environment's audit trail (DeployEnvironmentChangeLog): every save that
  // changed it, by a person, the assistant or a job's coder, newest first. Same
  // gate as history: it carries the commands, before and after.
  api.get('/projects/:projectId/deploy/environments/:environmentId/changes', (c) => {
    if (!deployEnvironmentChangeLog) return c.json({ success: false, error: 'Deploy environment history not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const changes = deployEnvironmentChangeLog.listForEnvironment(c.req.param('projectId'), c.req.param('environmentId'));
    return c.json({ success: true, data: changes });
  });

  // Read-only preview of the tickets the next deploy to an environment would
  // promote (merged/staged set). Same gate as history — it exposes branch/ticket
  // detail only deployers should see.
  api.get('/projects/:projectId/deploy/pending', async (c) => {
    if (!deployService) return c.json({ success: false, error: 'Deploy not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const environmentId = c.req.query('environmentId') ?? '';
    if (!environmentId) return c.json({ success: false, error: 'environmentId is required' }, 400);
    try {
      const data = await deployService.previewDeployTickets(c.req.param('projectId'), environmentId);
      return c.json({ success: true, data });
    } catch (err) {
      if (err instanceof DeployError) return c.json({ success: false, error: err.message }, err.status as 400);
      throw err;
    }
  });

  api.post('/projects/:projectId/deploy', async (c) => {
    if (!deployService) return c.json({ success: false, error: 'Deploy not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const body = await c.req.json().catch(() => ({}));
    const environmentId = typeof body?.environmentId === 'string' ? body.environmentId : '';
    const skipTests = body?.skipTests === true;
    if (!environmentId) return c.json({ success: false, error: 'environmentId is required' }, 400);
    // Absent = the environment's default audits; an array = exactly those (empty: none).
    let auditIds: string[] | null = null;
    if (body?.auditIds !== undefined && body?.auditIds !== null) {
      if (!Array.isArray(body.auditIds) || !body.auditIds.every((id: unknown) => typeof id === 'string')) {
        return c.json({ success: false, error: 'auditIds must be a list of audit ids' }, 400);
      }
      auditIds = body.auditIds as string[];
    }

    try {
      const record = await deployService.trigger({
        projectId: c.req.param('projectId'),
        environmentId,
        userId: c.get('userId'),
        userName: c.get('userName'),
        skipTests,
        auditIds,
      });
      return c.json({ success: true, data: record });
    } catch (err) {
      if (err instanceof DeployError) return c.json({ success: false, error: err.message }, err.status as 400);
      throw err;
    }
  });

  // Queue a deploy behind the run in flight: the same gate as pressing Deploy,
  // since it is that press, made now and carried out when the run ends.
  api.put('/projects/:projectId/deploy/queue/:environmentId', async (c) => {
    if (!deployService) return c.json({ success: false, error: 'Deploy not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const userId = c.get('userId');
    if (!userId) return c.json({ success: false, error: 'Sign in to queue a deploy: it runs as you' }, 401);

    const body = await c.req.json().catch(() => ({}));
    if (!Array.isArray(body?.auditIds) || !body.auditIds.every((id: unknown) => typeof id === 'string')) {
      return c.json({ success: false, error: 'auditIds must be a list of audit ids' }, 400);
    }
    try {
      const project = deployService.queue({
        projectId: c.req.param('projectId'),
        environmentId: c.req.param('environmentId'),
        userId,
        userName: c.get('userName') || userId,
        skipTests: body?.skipTests === true,
        auditIds: body.auditIds as string[],
      });
      return c.json({ success: true, data: project });
    } catch (err) {
      if (err instanceof DeployError) return c.json({ success: false, error: err.message }, err.status as 400);
      throw err;
    }
  });

  api.delete('/projects/:projectId/deploy/queue/:environmentId', (c) => {
    if (!deployService || !projectService) return c.json({ success: false, error: 'Deploy not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const projectId = c.req.param('projectId');
    try {
      // Nothing queued (it already started, or someone else cancelled it) is
      // not an error: the project returned shows how things stand.
      const project = deployService.cancelQueued(projectId, c.req.param('environmentId')) ?? projectService.get(projectId);
      return c.json({ success: true, data: project });
    } catch (err) {
      if (err instanceof DeployError) return c.json({ success: false, error: err.message }, err.status as 400);
      throw err;
    }
  });

  api.post('/projects/:projectId/deploy/:recordId/interrupt', (c) => {
    if (!deployService) return c.json({ success: false, error: 'Deploy not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    try {
      const record = deployService.interrupt({
        projectId: c.req.param('projectId'),
        recordId: c.req.param('recordId'),
        userId: c.get('userId'),
      });
      return c.json({ success: true, data: record });
    } catch (err) {
      if (err instanceof DeployError) return c.json({ success: false, error: err.message }, err.status as 400);
      throw err;
    }
  });

  // Untick (PUT) or tick back (DELETE) an audit of a running deploy before the
  // run reaches it. Same gate as Stop: it changes what the run does.
  const setAuditSkipped = (skipped: boolean) => (c: Context<{ Variables: Variables }>) => {
    if (!deployService) return c.json({ success: false, error: 'Deploy not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    try {
      const record = deployService.setAuditSkipped({
        projectId: c.req.param('projectId')!,
        recordId: c.req.param('recordId')!,
        auditId: c.req.param('auditId')!,
        skipped,
        userId: c.get('userId'),
        userName: c.get('userName'),
      });
      return c.json({ success: true, data: record });
    } catch (err) {
      if (err instanceof DeployError) return c.json({ success: false, error: err.message }, err.status as 400);
      throw err;
    }
  };
  api.put('/projects/:projectId/deploy/:recordId/audits/:auditId/skip', setAuditSkipped(true));
  api.delete('/projects/:projectId/deploy/:recordId/audits/:auditId/skip', setAuditSkipped(false));

  api.put('/projects/:projectId/deploy/:recordId/tickets/:kind', async (c) => {
    if (!deployService) return c.json({ success: false, error: 'Deploy not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const body = await c.req.json().catch(() => ({}));
    const todoId = typeof body?.todoId === 'string' ? body.todoId : '';
    if (!todoId) return c.json({ success: false, error: 'todoId is required' }, 400);

    try {
      const record = await deployService.linkTicket({
        projectId: c.req.param('projectId'),
        recordId: c.req.param('recordId'),
        kind: c.req.param('kind') as DeployTicketKind,
        todoId,
      });
      return c.json({ success: true, data: record });
    } catch (err) {
      if (err instanceof DeployError) return c.json({ success: false, error: err.message }, err.status as 400);
      throw err;
    }
  });

  // Deploy after merging. The same gate as pressing Deploy: it decides when a
  // deploy runs, and anyone who may deploy may already run one whenever they like.
  api.put('/projects/:projectId/deploy/auto', async (c) => {
    if (!projectService || !autoDeployService) return c.json({ success: false, error: 'Deploy not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const projectId = c.req.param('projectId');
    const project = projectService.get(projectId);
    if (!project) return c.json({ success: false, error: 'Project not found' }, 404);

    const body = await c.req.json().catch(() => ({}));
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      return c.json({ success: false, error: '`enabled` must be a boolean' }, 400);
    }
    if (body.environmentId !== undefined && body.environmentId !== null && typeof body.environmentId !== 'string') {
      return c.json({ success: false, error: '`environmentId` must be an environment id or null' }, 400);
    }
    if (body.delayMs !== undefined && !isValidAutoDeployDelay(body.delayMs)) {
      return c.json({ success: false, error: `\`delayMs\` must be a whole number of milliseconds from 0 to ${MAX_AUTO_DEPLOY_DELAY_MS}` }, 400);
    }
    if (body.enabled === undefined && body.environmentId === undefined && body.delayMs === undefined) {
      return c.json({ success: false, error: 'Nothing to change' }, 400);
    }

    const current = project.autoDeploy!;
    const next = {
      enabled: body.enabled ?? current.enabled,
      environmentId: body.environmentId !== undefined ? (body.environmentId || null) : current.environmentId,
      delayMs: body.delayMs ?? current.delayMs,
    };
    const environments = project.deployConfig?.environments ?? [];
    if (body.environmentId && !environments.some((e) => e.id === body.environmentId)) {
      return c.json({ success: false, error: 'That deploy environment does not exist' }, 400);
    }
    if (next.enabled && !next.environmentId) {
      return c.json({ success: false, error: 'Choose the environment to deploy' }, 400);
    }

    projectService.setAutoDeploy(projectId, next);
    const updated = projectService.get(projectId)!;
    // Every viewer's project carries it — and AutoDeployService re-reads a
    // scheduled deploy against it (switched off drops it; a new wait re-times it).
    eventBus?.emit('project:change', updated, 'updated');
    return c.json({ success: true, data: updated });
  });

  api.delete('/projects/:projectId/deploy/scheduled', (c) => {
    if (!projectService || !autoDeployService) return c.json({ success: false, error: 'Deploy not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const projectId = c.req.param('projectId');
    if (!projectService.get(projectId)) return c.json({ success: false, error: 'Project not found' }, 404);
    autoDeployService.cancel(projectId);
    return c.json({ success: true, data: projectService.get(projectId) });
  });

  // Fix failed deploys. The same gate as Deploy after merging: it starts jobs
  // about deploys, as the person who changed it — which is why every change
  // re-arms it as them.
  api.put('/projects/:projectId/deploy/auto-fix', async (c) => {
    if (!projectService || !autoFixTestsService) return c.json({ success: false, error: 'Deploy not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const projectId = c.req.param('projectId');
    const project = projectService.get(projectId);
    if (!project) return c.json({ success: false, error: 'Project not found' }, 404);
    const userId = c.get('userId');
    if (!userId) return c.json({ success: false, error: 'Sign in to change this: fix jobs are started as the person who sets it up' }, 401);

    const body = await c.req.json().catch(() => ({}));
    if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
      return c.json({ success: false, error: '`enabled` must be a boolean' }, 400);
    }
    if (body.environmentId !== undefined && body.environmentId !== null && typeof body.environmentId !== 'string') {
      return c.json({ success: false, error: '`environmentId` must be an environment id or null' }, 400);
    }
    if (body.maxAttempts !== undefined && !isValidAutoFixTestsMaxAttempts(body.maxAttempts)) {
      return c.json({ success: false, error: `\`maxAttempts\` must be a whole number from 1 to ${MAX_AUTO_FIX_TESTS_ATTEMPTS}` }, 400);
    }
    if (body.enabled === undefined && body.environmentId === undefined && body.maxAttempts === undefined) {
      return c.json({ success: false, error: 'Nothing to change' }, 400);
    }

    const current = project.autoFixTests!;
    const next = {
      enabled: body.enabled ?? current.enabled,
      environmentId: body.environmentId !== undefined ? (body.environmentId || null) : current.environmentId,
      maxAttempts: body.maxAttempts ?? current.maxAttempts,
      armedBy: { userId, userName: c.get('userName') || userId },
    };
    const environments = project.deployConfig?.environments ?? [];
    if (body.environmentId && !environments.some((e) => e.id === body.environmentId)) {
      return c.json({ success: false, error: 'That deploy environment does not exist' }, 400);
    }
    if (next.enabled && !next.environmentId) {
      return c.json({ success: false, error: 'Choose the environment whose failed deploys to fix' }, 400);
    }

    projectService.setAutoFixTests(projectId, next);
    // Switched on or off, or pointed at another environment: the count of
    // tries belonged to the loop that was running, not to this one.
    if (next.enabled !== current.enabled || next.environmentId !== current.environmentId) {
      projectService.setAutoFixTestsState(projectId, null);
    }
    const updated = projectService.get(projectId)!;
    eventBus?.emit('project:change', updated, 'updated');
    return c.json({ success: true, data: updated });
  });

  api.post('/projects/:projectId/deploy/auto-fix/reset', (c) => {
    if (!projectService || !autoFixTestsService) return c.json({ success: false, error: 'Deploy not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const projectId = c.req.param('projectId');
    if (!projectService.get(projectId)) return c.json({ success: false, error: 'Project not found' }, 404);
    autoFixTestsService.reset(projectId);
    return c.json({ success: true, data: projectService.get(projectId) });
  });

  // Deploy until it works: the New job dialog's box. The same gate as pressing
  // Deploy, since it deploys, and it acts on that person's authority from then on.
  api.put('/projects/:projectId/deploy/fix-loop/:environmentId', async (c) => {
    if (!projectService || !deployFixLoopService) return c.json({ success: false, error: 'Deploy not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const projectId = c.req.param('projectId');
    const environmentId = c.req.param('environmentId');
    const project = projectService.get(projectId);
    if (!project) return c.json({ success: false, error: 'Project not found' }, 404);
    const userId = c.get('userId');
    if (!userId) return c.json({ success: false, error: 'Sign in to do this: failures go back to the job on your authority' }, 401);
    const body = await c.req.json().catch(() => ({}));
    const todoId = typeof body?.todoId === 'string' ? body.todoId : '';
    if (!todoId) return c.json({ success: false, error: 'todoId is required' }, 400);
    const readiness = deployFixLoopReadiness(project, environmentId);
    if (readiness.state !== 'ready') return c.json({ success: false, error: DEPLOY_FIX_LOOP_NOT_READY[readiness.state] }, 400);
    const updated = deployFixLoopService.arm({ projectId, environmentId, todoId, actor: { userId, userName: c.get('userName') || userId } });
    return c.json({ success: true, data: updated });
  });

  // Pause (PUT) / resume (DELETE): the same gate as stopping it. Resuming acts on
  // the authority of whoever armed it, as before; who paused it is only named.
  const FIX_LOOP_PAUSE = '/projects/:projectId/deploy/fix-loop/:environmentId/pause';
  const setPaused = (paused: boolean) => (c: Context<{ Variables: Variables }, typeof FIX_LOOP_PAUSE>) => {
    if (!projectService || !deployFixLoopService) return c.json({ success: false, error: 'Deploy not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const projectId = c.req.param('projectId');
    const environmentId = c.req.param('environmentId');
    if (!projectService.get(projectId)) return c.json({ success: false, error: 'Project not found' }, 404);
    const by = c.get('userName') || c.get('userId') || 'Someone';
    const updated = paused
      ? deployFixLoopService.pause({ projectId, environmentId, by })
      : deployFixLoopService.resume({ projectId, environmentId, by });
    if (!updated) return c.json({ success: false, error: paused ? 'Deploy until it works is not running for that environment' : 'Deploy until it works is not paused for that environment' }, 409);
    return c.json({ success: true, data: updated });
  };
  api.put(FIX_LOOP_PAUSE, setPaused(true));
  api.delete(FIX_LOOP_PAUSE, setPaused(false));

  api.delete('/projects/:projectId/deploy/fix-loop/:environmentId', (c) => {
    if (!projectService || !deployFixLoopService) return c.json({ success: false, error: 'Deploy not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const projectId = c.req.param('projectId');
    if (!projectService.get(projectId)) return c.json({ success: false, error: 'Project not found' }, 404);
    const updated = deployFixLoopService.remove(projectId, c.req.param('environmentId'));
    return c.json({ success: true, data: updated });
  });

  return api;
}
