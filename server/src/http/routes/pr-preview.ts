/**
 * PR-preview routes — owner-facing controls for the workspace's single live
 * PR preview (PreviewSlotService). Project+branch scoped because the Pull
 * Requests tab only knows the PR's headRef; the service resolves the job.
 */
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';
import type { PreviewActor } from '../../services/prPreview/PreviewSlotService.js';

export function createPrPreviewRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const { config, roleService, prPreviewService, previewNotificationService } = deps;
  const api = new Hono<{ Variables: Variables }>();
  const { requireServerPermission } = createPermissionHelpers(config, roleService);

  /**
   * The authenticated user behind this request, for slot attribution and
   * notification targeting. Only called after requireServerPermission passed,
   * which guarantees a userId; null covers the theoretical gap defensively.
   */
  const actorFrom = (c: Context<{ Variables: Variables }>): PreviewActor | undefined => {
    const userId = c.get('userId');
    if (!userId) return undefined;
    return { userId, name: c.get('userName') ?? c.get('userEmail') ?? null };
  };

  api.get('/projects/:projectId/pr-preview', (c) => {
    if (!prPreviewService) return c.json({ success: false, error: 'PR preview not available' }, 503);
    return c.json({ success: true, data: prPreviewService.getState(c.req.param('projectId')) });
  });

  api.post('/projects/:projectId/pr-preview/start', async (c) => {
    if (!prPreviewService) return c.json({ success: false, error: 'PR preview not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    let body: { branch?: unknown };
    try { body = await c.req.json(); } catch { body = {}; }
    if (!body.branch || typeof body.branch !== 'string') {
      return c.json({ success: false, error: 'branch is required' }, 400);
    }

    const result = await prPreviewService.start(c.req.param('projectId'), body.branch, {
      startedBy: actorFrom(c),
    });
    if (!result.ok) {
      const status = result.code === 'job_not_found' || result.code === 'project_not_found' ? 404 : 409;
      return c.json({ success: false, error: result.error, code: result.code }, status);
    }
    return c.json({ success: true, data: result.state });
  });

  // Stop. `branch` is optional for backward compatibility with an older client
  // that sent no body — but when supplied the stop is scoped to it. The single
  // slot spans the whole workspace and the whole team, so between the client
  // rendering a Stop button and this request landing, someone else may have
  // taken the slot; an unconditional stop would silently kill THEIR preview.
  api.post('/projects/:projectId/pr-preview/stop', async (c) => {
    if (!prPreviewService) return c.json({ success: false, error: 'PR preview not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    let body: { branch?: unknown; force?: unknown };
    try { body = await c.req.json(); } catch { body = {}; }

    // `force` is the deliberate override: stop whatever holds the slot. Offered
    // to the user only AFTER a scoped stop was refused, so taking a teammate's
    // slot is always an explicit second decision — never the default.
    if (body.force === true) {
      prPreviewService.stop(c.req.param('projectId'), 'manual', actorFrom(c));
      // Report the LIVE slot, not null: in slot mode stopping a worktree
      // synchronously restores the main occupant, so `null` would tell a
      // reconnecting client the project has no preview when it already does.
      return c.json({
        success: true,
        data: { stopped: true, state: prPreviewService.getState(c.req.param('projectId')) },
      });
    }

    if (typeof body.branch === 'string' && body.branch) {
      const stopped = prPreviewService.stopIfCurrent(c.req.param('projectId'), body.branch, 'manual', actorFrom(c));
      // On refusal, hand back who actually holds the slot. The caller asked to
      // stop something it believed was its own, so its view is out of date;
      // returning the live slot lets it correct itself and explain the no-op
      // instead of leaving a button that silently does nothing.
      // Always hand back the live slot. On a refusal it names who really holds
      // it; on success it names whatever auto-restore just installed.
      return c.json({
        success: true,
        data: { stopped, state: prPreviewService.getState(c.req.param('projectId')) },
      });
    }
    prPreviewService.stop(c.req.param('projectId'), 'manual', actorFrom(c));
    return c.json({ success: true, data: prPreviewService.getState(c.req.param('projectId')) });
  });

  // ── "Notify me when the slot is free" watches ──────────────────────────────
  // The watched resource is the workspace-wide worktree-preview capacity (one
  // at a time), so a user has at most one pending watch; the projectId in the
  // path records where they asked from (the notification deep-links back).
  // Same permission as start/stop: watching feeds the same feature.

  api.get('/projects/:projectId/pr-preview/watch', (c) => {
    if (!previewNotificationService) return c.json({ success: false, error: 'Preview notifications not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const userId = c.get('userId');
    if (!userId) return c.json({ success: false, error: 'Permission denied' }, 403);
    return c.json({ success: true, data: { watching: previewNotificationService.isWatching(userId) } });
  });

  api.post('/projects/:projectId/pr-preview/watch', async (c) => {
    if (!previewNotificationService || !prPreviewService) {
      return c.json({ success: false, error: 'Preview notifications not available' }, 503);
    }
    const permErr = requireServerPermission(c, 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const userId = c.get('userId');
    if (!userId) return c.json({ success: false, error: 'Permission denied' }, 403);

    // Body is parsed BEFORE the occupancy check: the check and the insert must
    // have no await between them, or the slot can free while the body is being
    // read and the watch lands already-stale — parked until some unrelated
    // future preview cycles the slot.
    let body: { jobId?: unknown };
    try { body = await c.req.json(); } catch { body = {}; }
    const jobId = typeof body.jobId === 'string' && body.jobId ? body.jobId : null;

    // Nothing to wait for — tell the caller instead of parking a watch that
    // can only fire on some LATER preview's teardown.
    const occupant = prPreviewService.currentWorktreeOccupant();
    if (!occupant) {
      return c.json({ success: true, data: { watching: false, alreadyFree: true } });
    }
    const { created } = previewNotificationService.watch(
      userId,
      c.req.param('projectId'),
      jobId,
      c.get('userName') ?? c.get('userEmail') ?? null,
    );
    // The queue size rides every state payload — refresh it for onlookers.
    prPreviewService.emitWatchersChanged();
    // A NEW watcher is news to whoever is being waited on (never for a mere
    // re-point, and never when they'd be pinged about themselves).
    if (created && occupant.startedByUserId && occupant.startedByUserId !== userId) {
      previewNotificationService.previewWaiting({
        userId: occupant.startedByUserId,
        watcherUserId: userId,
        watcherName: c.get('userName') ?? c.get('userEmail') ?? null,
        // One ping per watcher per OCCUPANCY — bell-toggling must not spam.
        occupancyKey: `${occupant.jobId ?? occupant.branch}#${occupant.startedAt}`,
        count: previewNotificationService.watchCount(),
        projectId: occupant.projectId,
        jobId: occupant.jobId,
        branch: occupant.branch ?? 'this',
      });
    }
    return c.json({ success: true, data: { watching: true, alreadyFree: false } });
  });

  api.delete('/projects/:projectId/pr-preview/watch', (c) => {
    if (!previewNotificationService) return c.json({ success: false, error: 'Preview notifications not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const userId = c.get('userId');
    if (!userId) return c.json({ success: false, error: 'Permission denied' }, 403);
    previewNotificationService.unwatch(userId);
    prPreviewService?.emitWatchersChanged();
    return c.json({ success: true, data: { watching: false } });
  });

  // ── Slot mode: the main checkout as an explicit occupant ───────────────────
  // Only meaningful when the project's previewMode is 'slot'; in split mode the
  // main checkout is started by the Preview tab's own path instead.

  api.post('/projects/:projectId/preview-slot/main/start', async (c) => {
    if (!prPreviewService) return c.json({ success: false, error: 'Preview slot not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const result = await prPreviewService.startMain(c.req.param('projectId'), actorFrom(c));
    if (!result.ok) {
      const status = result.code === 'project_not_found' ? 404 : 409;
      return c.json({ success: false, error: result.error, code: result.code }, status);
    }
    return c.json({ success: true, data: result.state });
  });

  // Stopping MAIN is a statement that nothing should run: it persists
  // previewMainDisabled, so a later worktree teardown leaves the slot empty
  // rather than bringing main back.
  api.post('/projects/:projectId/preview-slot/main/stop', (c) => {
    if (!prPreviewService) return c.json({ success: false, error: 'Preview slot not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    prPreviewService.stopMain(c.req.param('projectId'));
    return c.json({ success: true, data: null });
  });

  return api;
}
