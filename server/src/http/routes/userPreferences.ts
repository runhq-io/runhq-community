import { Hono } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import {
  isValidPreferenceKey,
  isValidPreferenceValue,
} from '../../services/UserUiPreferencesService.js';

/**
 * The signed-in user's own UI preferences.
 *
 * These are personal, not project- or channel-scoped, so there is no
 * permission to check beyond being authenticated — which every `/api/*` route
 * already is (see the bearer middleware in http/server.ts). The identity comes
 * from the session (`c.get('userId')`) and NEVER from the request, so one user
 * cannot read or write another's preferences by naming them.
 *
 * In `authMode: 'none'` boots there is no signed-in user, so we fall back to a
 * stable `'local'` id — the same convention the tab-layout routes use.
 */
export function createUserPreferenceRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { config, userUiPreferencesService: service } = deps;

  /**
   * All of the caller's preferences in one response. The client hydrates once
   * per session, so a second preference must not cost a second round trip.
   */
  api.get('/me/ui-preferences', (c) => {
    const userId = c.get('userId') ?? 'local';
    return c.json({ success: true, data: { preferences: service.getAll(config.serverId, userId) } });
  });

  /** Write through one preference on an explicit user choice. */
  api.put('/me/ui-preferences/:key', async (c) => {
    const key = c.req.param('key');
    if (!isValidPreferenceKey(key)) {
      return c.json({ success: false, error: 'Invalid preference key' }, 400);
    }
    const body = (await c.req.json().catch(() => null)) as { value?: unknown } | null;
    if (!body || !isValidPreferenceValue(body.value)) {
      return c.json({ success: false, error: 'Invalid preference value' }, 400);
    }
    const userId = c.get('userId') ?? 'local';
    const value = service.set(config.serverId, userId, key, body.value);
    return c.json({ success: true, data: { key, value } });
  });

  return api;
}
