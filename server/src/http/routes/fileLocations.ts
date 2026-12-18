import { Hono } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import { normalizeLocationPath } from '../../services/FileLocationVisitsService.js';

/**
 * The signed-in user's recent Files locations, which the Files path bar offers
 * as suggestions (see FileLocationVisitsService).
 *
 * Personal, like `/me/ui-preferences`: the identity comes from the session
 * (`c.get('userId')`), never from the request, so one person can neither read
 * nor add to another's list. `authMode: 'none'` boots fall back to the same
 * stable `'local'` id the other per-user routes use.
 */
export function createFileLocationRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { config, fileLocationVisitsService: service } = deps;

  /** This person's suggestions, best first. */
  api.get('/me/file-locations', (c) => {
    const userId = c.get('userId') ?? 'local';
    return c.json({ success: true, data: { locations: service.list(config.serverId, userId) } });
  });

  /** Count a visit to `{ path, isDirectory }`; answers with the suggestions afterwards. */
  api.post('/me/file-locations/visits', async (c) => {
    const body = (await c.req.json().catch(() => null)) as { path?: unknown; isDirectory?: unknown } | null;
    const path = normalizeLocationPath(body?.path);
    if (!path || typeof body?.isDirectory !== 'boolean') {
      return c.json({ success: false, error: 'Expected an absolute path and isDirectory' }, 400);
    }
    const userId = c.get('userId') ?? 'local';
    const locations = service.recordVisit(config.serverId, userId, { path, isDirectory: body.isDirectory });
    return c.json({ success: true, data: { locations } });
  });

  /** Forget `?path=`; answers with the suggestions afterwards. */
  api.delete('/me/file-locations', (c) => {
    const path = normalizeLocationPath(c.req.query('path'));
    if (!path) return c.json({ success: false, error: 'Expected an absolute path' }, 400);
    const userId = c.get('userId') ?? 'local';
    return c.json({ success: true, data: { locations: service.forget(config.serverId, userId, path) } });
  });

  return api;
}
