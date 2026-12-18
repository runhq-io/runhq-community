/**
 * Per-project worktree access rules HTTP routes.
 *
 * Wires {@link ProjectWorktreeRulesService} (DB CRUD over the deny-glob
 * masking config) into the HTTP API. URL prefix follows the project routing
 * convention used elsewhere on the server: projects are exposed as
 * `/api/tanks/:id/...`.
 *
 * The state-mutation endpoint emits `project:worktree-rules-changed` on the
 * event bus so server.ts can translate it to a WebSocket broadcast for live
 * UI updates.
 */
import { Hono } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';

export function createWorktreeRulesRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const { config, roleService, projectWorktreeRulesService, eventBus } = deps;
  const api = new Hono<{ Variables: Variables }>();
  const { requireServerPermission } = createPermissionHelpers(config, roleService);

  api.get('/tanks/:id/worktree-rules', (c) => {
    if (!projectWorktreeRulesService) return c.json({ success: false, error: 'Worktree rules service not available' }, 503);
    const id = c.req.param('id');
    try {
      return c.json({ success: true, data: projectWorktreeRulesService.getState(id) });
    } catch (err) {
      return c.json({ success: false, error: (err as Error).message }, 404);
    }
  });

  api.put('/tanks/:id/worktree-rules', async (c) => {
    if (!projectWorktreeRulesService) return c.json({ success: false, error: 'Worktree rules service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const id = c.req.param('id');
    const body = await c.req.json() as { enabled?: boolean; deniedGlobs?: string[] };
    try {
      if (typeof body.enabled === 'boolean') projectWorktreeRulesService.setEnabled(id, body.enabled);
      if (Array.isArray(body.deniedGlobs)) projectWorktreeRulesService.setDeniedGlobs(id, body.deniedGlobs);
      const state = projectWorktreeRulesService.getState(id);
      eventBus?.emit('project:worktree-rules-changed', state);
      return c.json({ success: true, data: state });
    } catch (err) {
      return c.json({ success: false, error: (err as Error).message }, 400);
    }
  });

  return api;
}
