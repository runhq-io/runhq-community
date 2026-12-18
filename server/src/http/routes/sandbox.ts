/**
 * Per-project filesystem sandbox HTTP routes.
 *
 * Wires {@link ProjectSandboxService} (DB CRUD over sandbox state + allowlist)
 * and {@link SandboxMigrationScanner} (heuristics that suggest paths to add)
 * into the HTTP API. URL prefix follows the project routing convention used
 * elsewhere on the server: projects are exposed as `/api/tanks/:id/...`.
 *
 * State-mutation endpoints emit `project:sandbox-changed` on the event bus
 * so server.ts can translate it to a WebSocket broadcast for live UI updates.
 */
import { Hono } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';

export function createSandboxRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const { config, roleService, projectService, projectSandboxService, sandboxSpawnService, sandboxMigrationScanner, eventBus } = deps;
  const api = new Hono<{ Variables: Variables }>();
  const { requireServerPermission } = createPermissionHelpers(config, roleService);

  api.get('/tanks/:id/sandbox', (c) => {
    if (!projectSandboxService) return c.json({ success: false, error: 'Sandbox service not available' }, 503);
    const id = c.req.param('id');
    try {
      // `hostCapable` is the honest answer to "is this sandbox actually doing
      // anything?". A ticked "Enable sandbox" box on a host where bwrap can't
      // confine used to mean ZERO protection with no signal; spawns now fail
      // closed instead, so the UI must be able to say why.
      const hostCapable = sandboxSpawnService ? sandboxSpawnService.mode() !== 'none' : true;
      return c.json({ success: true, data: { ...projectSandboxService.getState(id), hostCapable } });
    } catch (err) {
      return c.json({ success: false, error: (err as Error).message }, 404);
    }
  });

  api.patch('/tanks/:id/sandbox', async (c) => {
    if (!projectSandboxService) return c.json({ success: false, error: 'Sandbox service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const id = c.req.param('id');
    const body = await c.req.json() as { enabled?: boolean; trusted?: boolean };
    try {
      if (typeof body.enabled === 'boolean') projectSandboxService.setEnabled(id, body.enabled);
      if (typeof body.trusted === 'boolean') projectSandboxService.setTrusted(id, body.trusted);
      const state = projectSandboxService.getState(id);
      eventBus?.emit('project:sandbox-changed', state);
      return c.json({ success: true, data: state });
    } catch (err) {
      return c.json({ success: false, error: (err as Error).message }, 400);
    }
  });

  api.post('/tanks/:id/sandbox/allowlist', async (c) => {
    if (!projectSandboxService) return c.json({ success: false, error: 'Sandbox service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const id = c.req.param('id');
    const body = await c.req.json() as {
      hostPath?: string;
      sandboxPath?: string;
      mode?: 'ro' | 'rw';
      tier?: 2 | 3;
    };
    if (!body.hostPath || !body.sandboxPath || (body.mode !== 'ro' && body.mode !== 'rw') || (body.tier !== 2 && body.tier !== 3)) {
      return c.json({ success: false, error: 'hostPath, sandboxPath, mode (ro|rw), and tier (2|3) are required' }, 400);
    }
    const userId = c.get('userId') ?? 'unknown';
    try {
      const entry = projectSandboxService.addEntry(
        id,
        { hostPath: body.hostPath, sandboxPath: body.sandboxPath, mode: body.mode, tier: body.tier },
        userId,
      );
      const state = projectSandboxService.getState(id);
      eventBus?.emit('project:sandbox-changed', state);
      return c.json({ success: true, data: entry }, 201);
    } catch (err) {
      return c.json({ success: false, error: (err as Error).message }, 400);
    }
  });

  api.delete('/tanks/:id/sandbox/allowlist/:entryId', (c) => {
    if (!projectSandboxService) return c.json({ success: false, error: 'Sandbox service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_project');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const id = c.req.param('id');
    const entryId = Number(c.req.param('entryId'));
    if (!Number.isFinite(entryId)) return c.json({ success: false, error: 'invalid entryId' }, 400);
    projectSandboxService.removeEntry(entryId);
    try {
      const state = projectSandboxService.getState(id);
      eventBus?.emit('project:sandbox-changed', state);
    } catch {
      // Project may have been deleted concurrently; the entry is gone either way.
    }
    return c.json({ success: true });
  });

  api.post('/tanks/:id/sandbox/scan', (c) => {
    if (!projectService) return c.json({ success: false, error: 'Project service not available' }, 503);
    if (!sandboxMigrationScanner) return c.json({ success: false, error: 'Sandbox scanner not available' }, 503);
    const id = c.req.param('id');
    const project = projectService.get(id);
    if (!project) return c.json({ success: false, error: 'Project not found' }, 404);
    if (!project.startingFolder) return c.json({ success: true, data: { suggestions: [] } });
    return c.json({ success: true, data: sandboxMigrationScanner.scan(project.startingFolder) });
  });

  return api;
}
