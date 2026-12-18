import { Hono } from 'hono';
import type { Database } from 'better-sqlite3';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';
import { TabLayoutService, type TabLayout } from '../../services/TabLayoutService.js';

/**
 * Per-user, per-project navbar tab-layout persistence.
 *
 * Every endpoint keys the layout by the authenticated user and is gated by
 * `view_channel` — anyone who can see the workspace at all. The row is nothing
 * but that one user's UI state: it is written under their own `userId` and a
 * caller can only ever read back their own, so there is no other user's data
 * here to protect and nothing to administer. The gate used to be
 * `manage_project`, which every non-admin member lacks — their GET 403'd and
 * their layout silently reset to the default on every reload. `view_channel`
 * is true in `DEFAULT_EVERYONE_PERMISSIONS`, so ordinary members keep their
 * layout while an unauthenticated caller is still refused.
 *
 * In `authMode: 'none'` boots there is no signed-in user, so we fall back to a
 * stable `'local'` id.
 */
export function createTabLayoutRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { config, roleService, db } = deps;
  const { requireServerPermission } = createPermissionHelpers(config, roleService);

  // Services in this codebase take the raw better-sqlite3 handle, which drizzle
  // exposes as `$client`.
  const sqlite = (db as unknown as { $client: Database }).$client;
  const service = new TabLayoutService(sqlite);

  // Registered BEFORE the per-project routes below, so the literal
  // `tab-layouts` can never be read as a `:projectId`. Today it could not be
  // anyway — the two paths differ in their segment COUNT — but the ordering
  // costs nothing and keeps the pair correct if either path is ever
  // reshaped.
  //
  // Every layout this caller has on this server, in one read. The per-project
  // GET is lazy by design (the client hydrates a project when you select it),
  // and a dashboard that draws a card per project needs all of them on first
  // paint: which tools each project has enabled, and the order that project's
  // cards are arranged in. Same `view_channel` gate and same `userId` scoping
  // as the per-project routes — this returns the caller's OWN rows and there
  // is no parameter with which to ask for anyone else's.
  api.get('/projects/tab-layouts', (c) => {
    const permErr = requireServerPermission(c, 'view_channel');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const userId = c.get('userId') ?? 'local';
    return c.json({ success: true, data: service.listForUser(config.serverId, userId) });
  });

  api.get('/projects/:projectId/tab-layout', (c) => {
    const permErr = requireServerPermission(c, 'view_channel');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const userId = c.get('userId') ?? 'local';
    const data = service.get(config.serverId, c.req.param('projectId'), userId);
    return c.json({ success: true, data });
  });

  api.put('/projects/:projectId/tab-layout', async (c) => {
    const permErr = requireServerPermission(c, 'view_channel');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const body = await c.req.json().catch(() => null) as Partial<TabLayout> | null;
    if (
      !body ||
      !Array.isArray(body.openTabs) ||
      !body.openTabs.every((t) => typeof t === 'string') ||
      typeof body.activeTab !== 'string'
    ) {
      return c.json({ success: false, error: 'Invalid layout' }, 400);
    }

    const userId = c.get('userId') ?? 'local';
    const saved = service.put(config.serverId, c.req.param('projectId'), userId, {
      openTabs: body.openTabs,
      activeTab: body.activeTab,
      // Passed through unread — see the note on TabLayout.selection.
      selection: body.selection,
      // The user's pane rows, strip tabs and dashboard cards, each in their
      // order; the service applies the same structural hygiene to all three
      // (`dashboardCards` holds CARD ids, so it gets no tab-alias rewrite).
      // Only arrays reach it — a client that sends none, or junk, gets
      // nothing stored for that list and applies its own defaults on read.
      //
      // EVERY list the service knows must be forwarded here: this route once
      // built the payload by hand and left `pinnedTabs` out, so every pin and
      // reorder silently reset on reload. The round trip is tested per list.
      pinnedTabs: Array.isArray(body.pinnedTabs) ? body.pinnedTabs : undefined,
      stripTabs: Array.isArray(body.stripTabs) ? body.stripTabs : undefined,
      // Whether that strip is the user's own arrangement — the mark it is read by.
      stripArranged: body.stripArranged === true ? true : undefined,
      dashboardCards: Array.isArray(body.dashboardCards) ? body.dashboardCards : undefined,
    });
    return c.json({ success: true, data: saved });
  });

  return api;
}