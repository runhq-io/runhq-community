import { Hono } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';
import { ProjectSetupError } from '../../services/ProjectSetupService.js';

/**
 * The wand routes — everything that reads a project's CODE and proposes
 * something from it.
 *
 * - POST /projects/:projectId/setup/analyze-preview → suggest local run config.
 * - POST /projects/:projectId/setup/analyze-deploy  → suggest deploy config.
 *
 * Both investigate the project's working folder and RETURN a proposal; neither
 * writes to the project. The user reviews the result and saves it through the
 * project PATCH.
 *
 * Gated on `manage_project`, the capability that edits what they propose.
 */
export function createProjectSetupRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { config, roleService, projectSetupService } = deps;
  const { requireServerPermission } = createPermissionHelpers(config, roleService);

  api.post('/projects/:projectId/setup/analyze-preview', async (c) => {
    if (!projectSetupService) return c.json({ success: false, error: 'Automatic setup is not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    try {
      const suggestion = await projectSetupService.analyzePreview(c.req.param('projectId'));
      return c.json({ success: true, data: suggestion });
    } catch (err) {
      if (err instanceof ProjectSetupError) return c.json({ success: false, error: err.message, ...(err.code ? { code: err.code } : {}) }, err.status as 400);
      return c.json({ success: false, error: err instanceof Error ? err.message : 'Setup analysis failed' }, 500);
    }
  });

  api.post('/projects/:projectId/setup/analyze-deploy', async (c) => {
    if (!projectSetupService) return c.json({ success: false, error: 'Automatic setup is not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    try {
      const suggestion = await projectSetupService.analyzeDeploy(c.req.param('projectId'));
      return c.json({ success: true, data: suggestion });
    } catch (err) {
      if (err instanceof ProjectSetupError) return c.json({ success: false, error: err.message, ...(err.code ? { code: err.code } : {}) }, err.status as 400);
      return c.json({ success: false, error: err instanceof Error ? err.message : 'Setup analysis failed' }, 500);
    }
  });

  return api;
}
