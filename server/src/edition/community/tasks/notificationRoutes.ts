import type { Context, Hono } from 'hono';
import type { NotificationEventType } from '@runhq/server-protocol';
import type { LocalNotificationSink, NotificationArchiveScope } from './LocalNotificationSink.js';
import { DEFAULT_NOTIFICATION_PAGE, MAX_NOTIFICATION_PAGE } from './LocalNotificationSink.js';

// ---------------------------------------------------------------------------
// The notification inbox, served by the workspace server in Community (the
// cloud serves the same API from RunHQ's API). Same paths, bodies and answers
// as the cloud's notification REST endpoints, so
// the client's notificationsStore works unchanged against either:
//
//   GET   /notifications?limit=&before=   { notifications, has_more, unread_count }
//   PATCH /notifications/:id              { read?, archived? }            → { ok }
//   POST  /notifications/mark-read        { ids: string[] }               → { ok }
//   POST  /notifications/mark-all-read                                    → { ok }
//   POST  /notifications/archive          { through, server_id?, event_types?, unread_only? } → { ok }
//
// Every route acts for the authenticated caller (`c.get('userId')`) on their own
// notifications only. Routes are relative: mount on the authenticated `/api`
// sub-app (http/server.ts), like the other route modules.
// ---------------------------------------------------------------------------

export interface LocalNotificationRouteDeps {
  sink: Pick<LocalNotificationSink, 'list' | 'setState' | 'markRead' | 'markAllRead' | 'archive'>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The client holds at most a page's worth, so it never names more. */
const MAX_IDS = MAX_NOTIFICATION_PAGE;

const EVENT_TYPES: ReadonlySet<NotificationEventType> = new Set<NotificationEventType>([
  'need_help', 'completed', 'preview_freed', 'preview_taken', 'preview_waiting', 'chat_mention',
  'deploy_succeeded', 'deploy_failed', 'marketing_post_scheduled', 'support_agent_down',
  'browser_needs_you', 'job_needs_you', 'widget_ticket',
]);

/** `GET /notifications`'s query, or null when malformed (cloud: parseListQuery). */
export function parseNotificationListQuery(
  limit: string | undefined,
  before: string | undefined,
): { limit: number; before?: string } | null {
  const n = limit === undefined ? DEFAULT_NOTIFICATION_PAGE : Number(limit);
  if (!Number.isInteger(n) || n < 1) return null;
  if (before !== undefined && !UUID_RE.test(before)) return null;
  return { limit: Math.min(n, MAX_NOTIFICATION_PAGE), ...(before !== undefined ? { before } : {}) };
}

/** `POST /notifications/mark-read`'s ids, or null when malformed (cloud: parseMarkReadIds). */
export function parseMarkReadIds(body: unknown): string[] | null {
  const ids = (body as { ids?: unknown } | null)?.ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_IDS) return null;
  if (!ids.every((id) => typeof id === 'string' && UUID_RE.test(id))) return null;
  return ids as string[];
}

/** `POST /notifications/archive`'s scope, or null when malformed (cloud: parseArchiveScope). */
export function parseArchiveScope(body: unknown): NotificationArchiveScope | null {
  const b = body as Record<string, unknown> | null;
  if (!b || typeof b !== 'object' || typeof b.through !== 'string' || !UUID_RE.test(b.through)) return null;
  const scope: NotificationArchiveScope = { through: b.through };
  if (b.server_id !== undefined) {
    if (typeof b.server_id !== 'string' || !b.server_id) return null;
    scope.serverId = b.server_id;
  }
  if (b.event_types !== undefined) {
    const types = b.event_types;
    if (!Array.isArray(types) || types.length === 0
      || !types.every((t) => typeof t === 'string' && EVENT_TYPES.has(t as NotificationEventType))) return null;
    scope.eventTypes = types as NotificationEventType[];
  }
  if (b.unread_only !== undefined) {
    if (typeof b.unread_only !== 'boolean') return null;
    scope.unreadOnly = b.unread_only;
  }
  return scope;
}

function callerOf(c: Context): string | null {
  const userId = c.get('userId') as string | null | undefined;
  return typeof userId === 'string' && userId ? userId : null;
}

export function registerLocalNotificationRoutes(app: Hono<any>, deps: LocalNotificationRouteDeps): void {
  app.get('/notifications', (c) => {
    const userId = callerOf(c);
    if (!userId) return c.json({ error: 'Unauthorized' }, 401);
    const query = parseNotificationListQuery(c.req.query('limit'), c.req.query('before'));
    if (!query) return c.json({ error: 'invalid_query' }, 400);
    return c.json(deps.sink.list(userId, query));
  });

  app.post('/notifications/mark-read', async (c) => {
    const userId = callerOf(c);
    if (!userId) return c.json({ error: 'Unauthorized' }, 401);
    const ids = parseMarkReadIds(await c.req.json().catch(() => null));
    if (!ids) return c.json({ error: 'invalid_ids' }, 400);
    deps.sink.markRead(userId, ids);
    return c.json({ ok: true });
  });

  app.post('/notifications/mark-all-read', (c) => {
    const userId = callerOf(c);
    if (!userId) return c.json({ error: 'Unauthorized' }, 401);
    deps.sink.markAllRead(userId);
    return c.json({ ok: true });
  });

  app.post('/notifications/archive', async (c) => {
    const userId = callerOf(c);
    if (!userId) return c.json({ error: 'Unauthorized' }, 401);
    const scope = parseArchiveScope(await c.req.json().catch(() => null));
    if (!scope) return c.json({ error: 'invalid_scope' }, 400);
    deps.sink.archive(userId, scope);
    return c.json({ ok: true });
  });

  // Constrained to a UUID so it never shadows the static sibling routes above.
  app.patch('/notifications/:id{[0-9a-fA-F-]{36}}', async (c) => {
    const userId = callerOf(c);
    if (!userId) return c.json({ error: 'Unauthorized' }, 401);
    const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
    const patch = {
      ...(typeof body?.read === 'boolean' ? { read: body.read } : {}),
      ...(typeof body?.archived === 'boolean' ? { archived: body.archived } : {}),
    };
    if (Object.keys(patch).length === 0) return c.json({ error: 'no_fields' }, 400);
    // Someone else's id (or an unknown one) changes nothing and, as in the cloud, still answers ok:
    // the answer must not tell a caller which ids exist.
    deps.sink.setState(userId, c.req.param('id'), patch);
    return c.json({ ok: true });
  });
}
