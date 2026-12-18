// server/src/http/routes/secrets.ts
import { Hono } from 'hono';
import { z } from 'zod';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';
import { EnvSecretsError, SECRET_NAME_RE } from '../../services/secrets/EnvSecretsStore.js';
import { NoProjectFolderError } from '../../services/secrets/ProjectSecretsService.js';

const secretsSchema = z.object({
  secrets: z.array(z.object({
    name: z.string().regex(SECRET_NAME_RE, 'name must be UPPER_SNAKE_CASE'),
    value: z.string(),
  })),
});

export function createSecretsRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { config, roleService, projectSecretsService, serverSecretsService } = deps;
  const { requireServerPermission } = createPermissionHelpers(config, roleService);

  // ── Project-scoped ────────────────────────────────────────────────────────
  api.get('/projects/:projectId/secrets', (c) => {
    if (!projectSecretsService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'administrator');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    try {
      return c.json({ success: true, data: projectSecretsService.read(c.req.param('projectId')) });
    } catch (err) {
      if (err instanceof NoProjectFolderError) return c.json({ success: false, error: err.message }, 409);
      throw err;
    }
  });

  api.put('/projects/:projectId/secrets', async (c) => {
    if (!projectSecretsService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'administrator');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json().catch(() => null);
    const parsed = secretsSchema.safeParse(body);
    if (!parsed.success) return c.json({ success: false, error: parsed.error.errors.map(e => e.message).join('; ') }, 400);
    try {
      projectSecretsService.replace(c.req.param('projectId'), parsed.data.secrets);
      return c.json({ success: true });
    } catch (err) {
      if (err instanceof NoProjectFolderError) return c.json({ success: false, error: err.message }, 409);
      if (err instanceof EnvSecretsError) return c.json({ success: false, error: err.message }, 400);
      throw err;
    }
  });

  // ── Server-scoped ─────────────────────────────────────────────────────────
  api.get('/server-secrets', (c) => {
    if (!serverSecretsService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'administrator');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    return c.json({ success: true, data: serverSecretsService.read() });
  });

  api.put('/server-secrets', async (c) => {
    if (!serverSecretsService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'administrator');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json().catch(() => null);
    const parsed = secretsSchema.safeParse(body);
    if (!parsed.success) return c.json({ success: false, error: parsed.error.errors.map(e => e.message).join('; ') }, 400);
    try {
      serverSecretsService.replace(parsed.data.secrets);
      return c.json({ success: true });
    } catch (err) {
      if (err instanceof EnvSecretsError) return c.json({ success: false, error: err.message }, 400);
      throw err;
    }
  });

  return api;
}
