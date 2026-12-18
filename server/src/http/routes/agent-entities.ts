import { Hono } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';

export function createAgentEntityRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const { config, roleService, agentEntityService, eventBus } = deps;
  const api = new Hono<{ Variables: Variables }>();
  const { requireServerPermission } = createPermissionHelpers(config, roleService);

  api.get('/agent-entities', (c) => {
    if (!agentEntityService) return c.json({ success: false, error: 'Agent entity service not available' }, 503);
    const serverId = c.req.query('serverId') || config.serverId;
    const entities = agentEntityService.list(serverId);
    return c.json({ success: true, data: entities });
  });

  api.get('/agent-entities/:id', (c) => {
    if (!agentEntityService) return c.json({ success: false, error: 'Agent entity service not available' }, 503);
    const entity = agentEntityService.get(c.req.param('id'));
    if (!entity) return c.json({ success: false, error: 'Agent entity not found' }, 404);
    return c.json({ success: true, data: entity });
  });

  api.post('/agent-entities', async (c) => {
    if (!agentEntityService) return c.json({ success: false, error: 'Agent entity service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    if (!body.name) return c.json({ success: false, error: 'Name is required' }, 400);
    body.serverId = body.serverId || config.serverId;
    const userId = c.get('userId') ?? undefined;
    const userName = c.get('userName') ?? undefined;
    const entity = agentEntityService.create(body, userId, userName);
    eventBus?.emit('agent-entity:change', entity, 'created');
    return c.json({ success: true, data: entity }, 201);
  });

  api.patch('/agent-entities/:id', async (c) => {
    if (!agentEntityService) return c.json({ success: false, error: 'Agent entity service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    const entity = agentEntityService.update(c.req.param('id'), body);
    if (!entity) return c.json({ success: false, error: 'Agent entity not found' }, 404);
    eventBus?.emit('agent-entity:change', entity, 'updated');
    return c.json({ success: true, data: entity });
  });

  api.delete('/agent-entities/:id', (c) => {
    if (!agentEntityService) return c.json({ success: false, error: 'Agent entity service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const entity = agentEntityService.get(c.req.param('id'));
    if (!entity) return c.json({ success: false, error: 'Agent entity not found' }, 404);
    if (!agentEntityService.delete(entity.id)) {
      return c.json({ success: false, error: 'Cannot delete this agent' }, 400);
    }
    eventBus?.emit('agent-entity:change', entity, 'deleted');
    return c.json({ success: true });
  });

  api.post('/agent-entities/:id/clone', (c) => {
    if (!agentEntityService) return c.json({ success: false, error: 'Agent entity service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const userId = c.get('userId') ?? undefined;
    const userName = c.get('userName') ?? undefined;
    const entity = agentEntityService.clone(c.req.param('id'), userId, userName);
    if (!entity) return c.json({ success: false, error: 'Agent entity not found' }, 404);
    eventBus?.emit('agent-entity:change', entity, 'created');
    return c.json({ success: true, data: entity }, 201);
  });

  api.patch('/agent-entities/:id/memory', async (c) => {
    if (!agentEntityService) return c.json({ success: false, error: 'Agent entity service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    if (!body.memory || typeof body.memory !== 'object') {
      return c.json({ success: false, error: 'memory object is required' }, 400);
    }
    const entity = agentEntityService.updateMemory(c.req.param('id'), body.memory);
    if (!entity) return c.json({ success: false, error: 'Agent entity not found' }, 404);
    eventBus?.emit('agent-entity:change', entity, 'updated');
    return c.json({ success: true, data: entity });
  });

  return api;
}
