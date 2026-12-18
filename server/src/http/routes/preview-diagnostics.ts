/**
 * Preview boot diagnostics.
 *
 * Surfaces the preview pipeline's last boot report (`PreviewBootReporter`)
 * for the settings UI's diagnostics card. Gated on `manage_project` — the
 * same operator surface as the deploy routes.
 */
import { Hono } from 'hono';
import type { PreviewDiagnosticsReport, EmptyPreviewBootReport } from '@runhq/server-protocol';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';

function emptyReport(projectId: string): EmptyPreviewBootReport {
  return { projectId, kind: null, startedAt: null, finishedAt: null, ok: null, stages: [] };
}

export function createPreviewDiagnosticsRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { config, roleService, previewBootReporter } = deps;
  const { requireServerPermission } = createPermissionHelpers(config, roleService);

  const unavailable = { success: false, error: 'Preview diagnostics are not enabled on this server' } as const;

  api.get('/projects/:projectId/preview/diagnostics', (c) => {
    if (!previewBootReporter) return c.json(unavailable, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const projectId = c.req.param('projectId');
    const report: PreviewDiagnosticsReport = previewBootReporter.latest(projectId) ?? emptyReport(projectId);
    return c.json({ success: true, data: report });
  });

  return api;
}
