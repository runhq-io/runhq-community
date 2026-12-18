/**
 * The inbox routes, served the way the cloud serves them (paths, bodies,
 * answers, error codes), always for the authenticated caller only.
 */
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalNotificationSink } from './LocalNotificationSink.js';
import {
  parseArchiveScope,
  parseMarkReadIds,
  parseNotificationListQuery,
  registerLocalNotificationRoutes,
} from './notificationRoutes.js';

let sqlite: Database.Database;
let sink: LocalNotificationSink;
let app: Hono;
let clock = Date.parse('2026-12-01T09:00:00.000Z');

beforeEach(() => {
  sqlite = new Database(':memory:');
  sink = new LocalNotificationSink({
    sqlite,
    server: { serverId: 'srv-1', serverName: () => 'Studio' },
    members: { isMember: () => true, memberIds: () => ['ada', 'bea'] },
    now: () => (clock += 1000),
  });
  // Stands in for the /api sub-app's auth middleware: the caller comes from a header here.
  app = new Hono();
  const api = new Hono<{ Variables: { userId: string } }>();
  api.use('*', async (c, next) => {
    const who = c.req.header('x-test-user');
    if (who) c.set('userId', who);
    await next();
  });
  registerLocalNotificationRoutes(api, { sink });
  app.route('/api', api);
});
afterEach(() => sqlite.close());

const as = (user: string | null, method: string, url: string, body?: unknown) =>
  app.request(`/api${url}`, {
    method,
    headers: { ...(user ? { 'x-test-user': user } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });

async function seed(userId: string, title: string): Promise<string> {
  await sink.emitJobNeedsYouNotification({ userId, title, projectId: '', projectName: '', jobId: 'job-1' });
  return sink.list(userId, { limit: 1 }).notifications[0].id;
}

describe('notification routes', () => {
  it('refuses a caller without a user on every route', async () => {
    const id = '00000000-0000-4000-8000-000000000000';
    for (const [m, u, b] of [
      ['GET', '/notifications', undefined], ['POST', '/notifications/mark-read', { ids: [id] }],
      ['POST', '/notifications/mark-all-read', undefined], ['POST', '/notifications/archive', { through: id }],
      ['PATCH', `/notifications/${id}`, { read: true }],
    ] as const) {
      expect((await as(null, m, u, b)).status).toBe(401);
    }
  });

  it('GET lists the caller’s page with has_more and pages with before', async () => {
    await seed('ada', 'one');
    await seed('ada', 'two');
    await seed('bea', 'not yours');
    const res = await as('ada', 'GET', '/notifications?limit=1');
    expect(res.status).toBe(200);
    const page = await res.json() as { notifications: Array<{ id: string; task_title: string }>; has_more: boolean; unread_count: number };
    expect(page.notifications.map((n) => n.task_title)).toEqual(['two']);
    expect(page).toMatchObject({ has_more: true, unread_count: 2 });
    const next = await (await as('ada', 'GET', `/notifications?limit=1&before=${page.notifications[0].id}`)).json() as typeof page;
    expect(next.notifications.map((n) => n.task_title)).toEqual(['one']);
    expect(next.has_more).toBe(false);
    expect((await as('ada', 'GET', '/notifications?limit=0')).status).toBe(400);
    expect(await (await as('ada', 'GET', '/notifications?before=nope')).json()).toEqual({ error: 'invalid_query' });
  });

  it('PATCH marks one read or archived; someone else’s id answers ok and changes nothing', async () => {
    const mine = await seed('ada', 'mine');
    const theirs = await seed('bea', 'theirs');
    expect(await (await as('ada', 'PATCH', `/notifications/${mine}`, { read: true })).json()).toEqual({ ok: true });
    expect((await as('ada', 'PATCH', `/notifications/${theirs}`, { archived: true })).status).toBe(200);
    expect(sink.list('ada').unread_count).toBe(0);
    expect(sink.list('bea').notifications).toHaveLength(1);
    expect(await (await as('ada', 'PATCH', `/notifications/${mine}`, { read: 'yes' })).json()).toEqual({ error: 'no_fields' });
    await as('ada', 'PATCH', `/notifications/${mine}`, { archived: true });
    expect(sink.list('ada').notifications).toEqual([]);
  });

  it('POST mark-read / mark-all-read', async () => {
    const a = await seed('ada', 'a');
    await seed('ada', 'b');
    expect((await as('ada', 'POST', '/notifications/mark-read', { ids: [a] })).status).toBe(200);
    expect(sink.list('ada').unread_count).toBe(1);
    expect(await (await as('ada', 'POST', '/notifications/mark-read', { ids: [] })).json()).toEqual({ error: 'invalid_ids' });
    expect((await as('ada', 'POST', '/notifications/mark-read', 'not json')).status).toBe(400);
    expect((await as('ada', 'POST', '/notifications/mark-all-read')).status).toBe(200);
    expect(sink.list('ada').unread_count).toBe(0);
  });

  it('POST archive clears through the newest seen, within the scope', async () => {
    const first = await seed('ada', 'first');
    await seed('ada', 'later');
    expect(await (await as('ada', 'POST', '/notifications/archive', { through: first, event_types: ['job_needs_you'] })).json()).toEqual({ ok: true });
    expect(sink.list('ada').notifications.map((n) => n.task_title)).toEqual(['later']);
    expect(await (await as('ada', 'POST', '/notifications/archive', { through: 'x' })).json()).toEqual({ error: 'invalid_scope' });
  });

  it('does not route an unknown verb-path to the id handler', async () => {
    expect((await as('ada', 'PATCH', '/notifications/mark-read', { read: true })).status).toBe(404);
  });
});

describe('parsers (same rules as the cloud)', () => {
  const id = '0e00000f-0000-4000-8000-000000000000';
  it('list query', () => {
    expect(parseNotificationListQuery(undefined, undefined)).toEqual({ limit: 200 });
    expect(parseNotificationListQuery('9999', id)).toEqual({ limit: 500, before: id });
    expect(parseNotificationListQuery('1.5', undefined)).toBeNull();
    expect(parseNotificationListQuery('-1', undefined)).toBeNull();
  });
  it('mark-read ids', () => {
    expect(parseMarkReadIds({ ids: [id] })).toEqual([id]);
    expect(parseMarkReadIds({ ids: ['x'] })).toBeNull();
    expect(parseMarkReadIds({ ids: Array(501).fill(id) })).toBeNull();
    expect(parseMarkReadIds(null)).toBeNull();
  });
  it('archive scope', () => {
    expect(parseArchiveScope({ through: id, server_id: 'srv-1', event_types: ['completed'], unread_only: true }))
      .toEqual({ through: id, serverId: 'srv-1', eventTypes: ['completed'], unreadOnly: true });
    expect(parseArchiveScope({ through: id, event_types: ['made_up'] })).toBeNull();
    expect(parseArchiveScope({ through: id, event_types: [] })).toBeNull();
    expect(parseArchiveScope({ through: id, server_id: '' })).toBeNull();
    expect(parseArchiveScope({ through: id, unread_only: 'yes' })).toBeNull();
  });
});
