import { Hono } from 'hono';
import type {
  StorageOrphanRemoveRequest, StorageOrphanRemoveResult, StorageReclaimResult, StorageState,
  StorageWorktreeRef, StorageWorktreeRemoveRequest, StorageWorktreeRemoveResult,
} from '@runhq/server-protocol';
import { isStorageCacheId } from '@runhq/server-protocol';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';
import { StorageActionError } from '../../services/StorageService.js';
import { ProjectHasNoRepoError } from '../../services/ProjectWorktreeRemoval.js';

/**
 * Storage routes — what is using the disk, and reclaiming it. Every endpoint
 * requires the `administrator` server permission (the same gate as
 * Migrations): the survey names every project's worktrees at once, and the
 * actions delete things.
 *
 * The survey is a background job: `POST /storage/survey` starts (or joins)
 * one and answers 202 at once; the result is announced as `storage:changed`
 * and read back with `GET /storage`. Every mutation answers with a fresh
 * `volume` reading so the page's bar moves without a re-survey.
 */
export function createStorageRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { config, roleService, storageService, projectWorktreeRemoval } = deps;
  const { requireServerPermission } = createPermissionHelpers(config, roleService);

  api.get('/storage', (c) => {
    if (!storageService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'administrator');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const state: StorageState = storageService.state();
    return c.json({ success: true, data: state });
  });

  api.post('/storage/survey', (c) => {
    if (!storageService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'administrator');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    // Fire and forget: the survey announces itself when done. A rejection is
    // impossible by construction (every part is best-effort), but a surprise
    // must not become an unhandled rejection.
    storageService.survey().catch((err) => console.error('[storage] survey failed:', err));
    return c.json({ success: true, data: { surveying: true } }, 202);
  });

  // Remove worktrees across projects. `safe` re-proves each tree at removal
  // time and removes unforced; `force` is the explicit, confirmed discard.
  api.delete('/storage/worktrees', async (c) => {
    if (!storageService || !projectWorktreeRemoval) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'administrator');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    let body: Partial<StorageWorktreeRemoveRequest>;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ success: false, error: 'Invalid request body' }, 400);
    }
    const mode = body.mode;
    if (mode !== 'safe' && mode !== 'force') return c.json({ success: false, error: 'mode must be "safe" or "force"' }, 400);
    const refs = Array.isArray(body.worktrees)
      ? body.worktrees.filter((r): r is StorageWorktreeRef =>
        !!r && typeof r === 'object' && typeof r.projectId === 'string' && r.projectId.length > 0
        && typeof r.worktreePath === 'string' && r.worktreePath.length > 0)
      : [];
    if (refs.length === 0) return c.json({ success: false, error: 'No worktrees specified' }, 400);

    const actorId = c.get('userId');
    const actor = actorId ? { userId: actorId, name: c.get('userName') } : undefined;

    // One removal per project: the listing, the base and the gc are per repo.
    const byProject = new Map<string, string[]>();
    for (const ref of refs) {
      const paths = byProject.get(ref.projectId) ?? [];
      if (!paths.includes(ref.worktreePath)) paths.push(ref.worktreePath);
      byProject.set(ref.projectId, paths);
    }
    const deleted: StorageWorktreeRef[] = [];
    const failed: StorageWorktreeRemoveResult['failed'] = [];
    for (const [projectId, paths] of byProject) {
      try {
        const outcome = await projectWorktreeRemoval.removeAt(projectId, paths, { mode, actor });
        for (const worktreePath of outcome.deleted) deleted.push({ projectId, worktreePath });
        for (const f of outcome.failed) failed.push({ projectId, worktreePath: f.worktreePath, error: f.error });
      } catch (err) {
        const error = err instanceof ProjectHasNoRepoError
          ? 'The project has no linked repository'
          : err instanceof Error ? err.message : 'Failed to remove worktrees';
        for (const worktreePath of paths) failed.push({ projectId, worktreePath, error });
      }
    }
    storageService.forgetWorktrees(deleted);
    const result: StorageWorktreeRemoveResult = { deleted, failed, volume: storageService.volume() };
    return c.json({ success: true, data: result });
  });

  api.delete('/storage/orphans', async (c) => {
    if (!storageService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'administrator');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    let body: Partial<StorageOrphanRemoveRequest>;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ success: false, error: 'Invalid request body' }, 400);
    }
    const paths = Array.isArray(body.paths) ? body.paths.filter((p): p is string => typeof p === 'string' && p.length > 0) : [];
    if (paths.length === 0) return c.json({ success: false, error: 'No folders specified' }, 400);
    const result: StorageOrphanRemoveResult = await storageService.removeOrphans(paths);
    return c.json({ success: true, data: result });
  });

  api.post('/storage/caches/:id/clean', async (c) => {
    if (!storageService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'administrator');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const id = c.req.param('id');
    if (!isStorageCacheId(id)) return c.json({ success: false, error: 'Unknown cache' }, 404);
    try {
      const result: StorageReclaimResult = await storageService.cleanCache(id);
      return c.json({ success: true, data: result });
    } catch (err) {
      if (err instanceof StorageActionError) return c.json({ success: false, error: err.message }, err.status);
      throw err;
    }
  });

  api.post('/storage/docker/prune', async (c) => {
    if (!storageService) return c.json({ success: false, error: 'Service not available' }, 503);
    const permErr = requireServerPermission(c, 'administrator');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    try {
      const result: StorageReclaimResult = await storageService.pruneDocker();
      return c.json({ success: true, data: result });
    } catch (err) {
      if (err instanceof StorageActionError) return c.json({ success: false, error: err.message }, err.status);
      throw err;
    }
  });

  return api;
}
