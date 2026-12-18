import { Hono } from 'hono';
import { isFormDraftKind } from '@runhq/server-protocol';
import type { RouteDeps, Variables } from './deps.js';
import { isValidFormDraftRecord } from '../../services/FormDraftService.js';

/**
 * The signed-in user's own unsent New Job / New Task forms.
 *
 * Personal, like `/me/ui-preferences`: the identity comes from the session
 * (`c.get('userId')`), never from the request, so one person can neither read
 * nor overwrite another's draft. `authMode: 'none'` boots fall back to the
 * same stable `'local'` id the other per-user routes use.
 */
export function createFormDraftRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { config, formDraftService: service } = deps;

  /** The stored draft for one kind; `null` when this person never wrote one. */
  api.get('/me/form-drafts/:kind', (c) => {
    const kind = c.req.param('kind');
    if (!isFormDraftKind(kind)) return c.json({ success: false, error: 'Unknown draft kind' }, 404);
    const userId = c.get('userId') ?? 'local';
    return c.json({ success: true, data: { record: service.get(config.serverId, userId, kind) } });
  });

  /**
   * Write a draft (or a `draft: null` clear). Answers with the row as it
   * stands afterwards, which is a LATER record than the one sent when another
   * browser already wrote past it — the caller adopts that one.
   */
  api.put('/me/form-drafts/:kind', async (c) => {
    const kind = c.req.param('kind');
    if (!isFormDraftKind(kind)) return c.json({ success: false, error: 'Unknown draft kind' }, 404);
    const body = await c.req.json().catch(() => null);
    if (!isValidFormDraftRecord(body)) {
      return c.json({ success: false, error: 'Invalid form draft' }, 400);
    }
    const userId = c.get('userId') ?? 'local';
    const record = service.put(config.serverId, userId, kind, { draft: body.draft, updatedAt: body.updatedAt });
    return c.json({ success: true, data: { record } });
  });

  return api;
}
