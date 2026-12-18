/**
 * `/groups` is the backward-compatible alias of `/categories`: the same rows, the same writes. A category carries its
 * roles' permission overrides, and deleting one moves its channels into another category (other overrides) — so
 * changing categories is Manage Categories, whichever of the two paths is asked.
 */
import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { createCategoryRoutes } from './categories.js';
import type { RouteDeps, Variables } from './deps.js';

function appFor(perms: Record<string, boolean>) {
  const cat = { id: 'cat_private', serverId: 'ws_t', name: 'Private', sortOrder: 0 };
  const agentService = {
    listCategories: () => [cat],
    getCategory: (id: string) => (id === cat.id ? cat : null),
    createCategory: vi.fn((input: { name: string }) => ({ ...cat, id: 'cat_new', name: input.name })),
    updateCategory: vi.fn(() => cat),
    deleteCategory: vi.fn(() => true),
  };
  const deps = {
    config: { authMode: 'token', serverId: 'ws_t' },
    roleService: { resolveAgentPermissions: () => perms },
    agentService,
    channelService: { list: () => [], get: () => null },
  } as unknown as RouteDeps;
  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'u_member');
    c.set('isOwner', false);
    await next();
  });
  app.route('', createCategoryRoutes(deps));
  return { app, agentService };
}

const send = (app: Hono<{ Variables: Variables }>, method: string, url: string, body?: unknown) =>
  app.request(url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

describe('/groups writes', () => {
  it('refuses a member without Manage Categories, and changes nothing', async () => {
    const { app, agentService } = appFor({ view_channel: true, send_messages: true });
    expect((await send(app, 'POST', '/groups', { name: 'Mine', serverId: 'ws_t' })).status).toBe(403);
    expect((await send(app, 'PATCH', '/groups/cat_private', { name: 'Renamed' })).status).toBe(403);
    expect((await send(app, 'DELETE', '/groups/cat_private')).status).toBe(403);
    expect(agentService.createCategory).not.toHaveBeenCalled();
    expect(agentService.updateCategory).not.toHaveBeenCalled();
    expect(agentService.deleteCategory).not.toHaveBeenCalled();
  });

  it('lets a member with Manage Categories change them, as /categories does', async () => {
    const { app, agentService } = appFor({ manage_category: true });
    expect((await send(app, 'POST', '/groups', { name: 'Mine', serverId: 'ws_t' })).status).toBe(201);
    expect((await send(app, 'PATCH', '/groups/cat_private', { name: 'Renamed' })).status).toBe(200);
    expect((await send(app, 'DELETE', '/groups/cat_private')).status).toBe(200);
    expect(agentService.deleteCategory).toHaveBeenCalledWith('cat_private');
  });
});
