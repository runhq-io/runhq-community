/**
 * The latest outcome of reconciling a project's LOCAL base branch with GitHub.
 *
 * The workspace broadcasts each outcome as `base-branch:synced`, but a
 * broadcast only reaches whoever is connected at that instant — not a browser
 * that is still reconnecting to a workspace that just booted, and not one whose
 * WebSocket dropped for a moment. The client reads this when it opens a project
 * and after every reconnect, so a refused fast-forward (the checkout the preview
 * serves from is still stale) is never lost in the gap.
 */
import { Hono } from 'hono';
import { isBaseSyncFailure } from '@runhq/server-protocol';
import type { RouteDeps, Variables } from './deps.js';

export function createBaseBranchSyncRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { baseBranchSyncRegistry, baseSyncRecheck } = deps;

  api.get('/projects/:projectId/base-branch-sync', async (c) => {
    const projectId = c.req.param('projectId');
    const latest = baseBranchSyncRegistry?.get(projectId) ?? null;
    // The registry holds the last VERDICT, not the checkout's state now. The
    // recheck normally ends a fixed failure the moment the checkout changes;
    // re-measuring here too covers a change it could not watch (out of
    // inotify watches). When the failure is over the recheck announces it —
    // every viewer's chip clears, not only this one's.
    if (latest && isBaseSyncFailure(latest.sync) && baseSyncRecheck) {
      await baseSyncRecheck.recheck(projectId).catch(() => undefined);
      // Answer from the registry as it is NOW, whatever this recheck found: a
      // concurrent request's recheck may have cleared the record while this one
      // read the refs, and this reader — reconnecting, so likely to have missed
      // that broadcast — must not be handed the failure back.
      return c.json({ success: true, data: baseBranchSyncRegistry?.get(projectId) ?? null });
    }
    return c.json({ success: true, data: latest });
  });

  return api;
}
