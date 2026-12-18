/**
 * Categories CRUD + permission overrides,
 * Groups backward-compat CRUD,
 * and Agent permission overrides.
 */
import { Hono } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';

export function createCategoryRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const {
    config,
    agentService,
    roleService,
    channelService,
    eventBus,
  } = deps;

  const api = new Hono<{ Variables: Variables }>();

  const { requireServerPermission } = createPermissionHelpers(config, roleService);

  // =========================================================================
  // Categories (unified sidebar organization)
  // =========================================================================

  api.get('/categories', (c) => {
    const serverId = c.req.query('serverId') || config.serverId;
    const cats = agentService.listCategories(serverId);
    return c.json({ success: true, data: cats });
  });

  api.get('/categories/:id', (c) => {
    const cat = agentService.getCategory(c.req.param('id'));
    if (!cat) return c.json({ success: false, error: 'Category not found' }, 404);
    return c.json({ success: true, data: cat });
  });

  api.post('/categories', async (c) => {
    const permErr = requireServerPermission(c, 'manage_category');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    if (!body.name) return c.json({ success: false, error: 'Name is required' }, 400);
    body.serverId = body.serverId || config.serverId;

    const cat = agentService.createCategory(body);
    eventBus?.emit('category:change',cat, 'created');
    eventBus?.emit('group:change',cat, 'created'); // Backward compat
    return c.json({ success: true, data: cat }, 201);
  });

  api.patch('/categories/:id', async (c) => {
    const permErr = requireServerPermission(c, 'manage_category');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    const cat = agentService.updateCategory(c.req.param('id'), body);
    if (!cat) return c.json({ success: false, error: 'Category not found' }, 404);

    eventBus?.emit('category:change',cat, 'updated');
    eventBus?.emit('group:change',cat, 'updated');
    return c.json({ success: true, data: cat });
  });

  api.delete('/categories/:id', (c) => {
    const permErr = requireServerPermission(c, 'manage_category');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const catId = c.req.param('id');
    const cat = agentService.getCategory(catId);
    if (!cat) return c.json({ success: false, error: 'Category not found' }, 404);

    // Find channels that will be reassigned before deletion
    const affectedChannels = channelService.list(cat.serverId).filter(ch => ch.categoryId === catId);

    const deleted = agentService.deleteCategory(catId);
    if (!deleted) return c.json({ success: false, error: 'Cannot delete the last category' }, 400);

    eventBus?.emit('category:change',cat, 'deleted');
    eventBus?.emit('group:change',cat, 'deleted');

    // Broadcast updated channels (they've been reassigned to a new category)
    for (const ch of affectedChannels) {
      const updated = channelService.get(ch.id);
      if (updated) eventBus?.emit('channel:change',updated, 'updated');
    }

    return c.json({ success: true });
  });

  // Category permission overrides
  api.get('/categories/:id/permissions', (c) => {
    const overrides = roleService.getCategoryOverrides(c.req.param('id'));
    return c.json({ success: true, data: overrides });
  });

  api.put('/categories/:id/permissions/:roleId', async (c) => {
    const permErr = requireServerPermission(c, 'manage_roles');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    const override = roleService.setCategoryOverride(c.req.param('id'), {
      roleId: c.req.param('roleId'),
      allow: body.allow,
      deny: body.deny,
    });
    return c.json({ success: true, data: override });
  });

  api.delete('/categories/:id/permissions/:roleId', (c) => {
    const permErr = requireServerPermission(c, 'manage_roles');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    roleService.removeCategoryOverride(c.req.param('id'), c.req.param('roleId'));
    return c.json({ success: true });
  });

  // Agent permission overrides
  api.get('/agents/:id/permissions', (c) => {
    const overrides = roleService.getAgentOverrides(c.req.param('id'));
    return c.json({ success: true, data: overrides });
  });

  api.put('/agents/:id/permissions/:roleId', async (c) => {
    const permErr = requireServerPermission(c, 'manage_roles');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    const override = roleService.setAgentOverride(c.req.param('id'), {
      roleId: c.req.param('roleId'),
      allow: body.allow,
      deny: body.deny,
    });
    return c.json({ success: true, data: override });
  });

  api.delete('/agents/:id/permissions/:roleId', (c) => {
    const permErr = requireServerPermission(c, 'manage_roles');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    roleService.removeAgentOverride(c.req.param('id'), c.req.param('roleId'));
    return c.json({ success: true });
  });

  // =========================================================================
  // Groups (backward compatible, delegates to categories): the same rows, so the same Manage Categories gate on writes
  // =========================================================================

  api.get('/groups', (c) => {
    const serverId = c.req.query('serverId') || config.serverId;
    const cats = agentService.listCategories(serverId);
    return c.json({ success: true, data: cats });
  });

  api.get('/groups/:id', (c) => {
    const cat = agentService.getCategory(c.req.param('id'));
    if (!cat) return c.json({ success: false, error: 'Group not found' }, 404);
    return c.json({ success: true, data: cat });
  });

  api.post('/groups', async (c) => {
    const permErr = requireServerPermission(c, 'manage_category');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    if (!body.name || !body.serverId) return c.json({ success: false, error: 'Name and serverId are required' }, 400);
    const cat = agentService.createCategory(body);
    eventBus?.emit('category:change',cat, 'created');
    eventBus?.emit('group:change',cat, 'created');
    return c.json({ success: true, data: cat }, 201);
  });

  api.patch('/groups/:id', async (c) => {
    const permErr = requireServerPermission(c, 'manage_category');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    const cat = agentService.updateCategory(c.req.param('id'), body);
    if (!cat) return c.json({ success: false, error: 'Group not found' }, 404);
    eventBus?.emit('category:change',cat, 'updated');
    eventBus?.emit('group:change',cat, 'updated');
    return c.json({ success: true, data: cat });
  });

  api.delete('/groups/:id', (c) => {
    const permErr = requireServerPermission(c, 'manage_category');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const cat = agentService.getCategory(c.req.param('id'));
    if (!cat) return c.json({ success: false, error: 'Group not found' }, 404);
    agentService.deleteCategory(c.req.param('id'));
    eventBus?.emit('category:change',cat, 'deleted');
    eventBus?.emit('group:change',cat, 'deleted');
    return c.json({ success: true });
  });

  return api;
}
