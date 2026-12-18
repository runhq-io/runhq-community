import { Hono } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';

export function createRoleRoutes(deps: RouteDeps): { apiRoutes: Hono<{ Variables: Variables }>; publicRoutes: Hono<{ Variables: Variables }> } {
  const apiRoutes = new Hono<{ Variables: Variables }>();
  const publicRoutes = new Hono<{ Variables: Variables }>();
  const { roleService, eventBus, config } = deps;
  const { requireServerPermission } = createPermissionHelpers(config, roleService);

  apiRoutes.get('/roles', (c) => {
    const roles = roleService.listRoles(config.serverId);
    const userRoleAssignments = roleService.getAllUserRoleAssignments(config.serverId);
    return c.json({ success: true, data: { roles, userRoles: userRoleAssignments } });
  });

  apiRoutes.post('/roles', async (c) => {
    const permErr = requireServerPermission(c, 'manage_roles');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    try {
      const role = roleService.createRole(config.serverId, body);
      eventBus?.emit('role:change',role, 'created');
      return c.json({ success: true, data: role }, 201);
    } catch (error) {
      return c.json({ success: false, error: error instanceof Error ? error.message : 'Failed' }, 400);
    }
  });

  apiRoutes.patch('/roles/:roleId', async (c) => {
    const permErr = requireServerPermission(c, 'manage_roles');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const roleId = c.req.param('roleId');
    const body = await c.req.json();
    try {
      const role = roleService.updateRole(roleId, body);
      if (!role) return c.json({ success: false, error: 'Role not found' }, 404);
      eventBus?.emit('role:change', role, 'updated');
      return c.json({ success: true, data: role });
    } catch (error) {
      return c.json({ success: false, error: error instanceof Error ? error.message : 'Failed' }, 400);
    }
  });

  apiRoutes.delete('/roles/:roleId', (c) => {
    const permErr = requireServerPermission(c, 'manage_roles');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const roleId = c.req.param('roleId');
    try {
      const role = roleService.getRole(roleId);
      if (!role) return c.json({ success: false, error: 'Role not found' }, 404);
      roleService.deleteRole(roleId);
      eventBus?.emit('role:change',role, 'deleted');
      return c.json({ success: true });
    } catch (error) {
      return c.json({ success: false, error: error instanceof Error ? error.message : 'Failed' }, 400);
    }
  });

  apiRoutes.post('/roles/reorder', async (c) => {
    const permErr = requireServerPermission(c, 'manage_roles');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    const { roleIds } = body as { roleIds: string[] };
    if (!Array.isArray(roleIds)) return c.json({ success: false, error: 'roleIds must be an array' }, 400);
    roleService.reorderRoles(config.serverId, roleIds);
    return c.json({ success: true });
  });

  // Role member assignment
  apiRoutes.post('/roles/:roleId/members/:userId', (c) => {
    const permErr = requireServerPermission(c, 'manage_roles');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const roleId = c.req.param('roleId');
    const userId = c.req.param('userId');
    try {
      roleService.assignRole(config.serverId, userId, roleId);
      eventBus?.emit('role:assignment',userId, roleId, 'assigned');
      return c.json({ success: true });
    } catch (error) {
      return c.json({ success: false, error: error instanceof Error ? error.message : 'Failed' }, 400);
    }
  });

  apiRoutes.delete('/roles/:roleId/members/:userId', (c) => {
    const permErr = requireServerPermission(c, 'manage_roles');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const roleId = c.req.param('roleId');
    const userId = c.req.param('userId');
    const removed = roleService.unassignRole(config.serverId, userId, roleId);
    if (!removed) return c.json({ success: false, error: 'Assignment not found' }, 404);
    eventBus?.emit('role:assignment',userId, roleId, 'unassigned');
    return c.json({ success: true });
  });

  // Roles granted to someone invited by email, before they have signed in.
  // They become real assignments on that person's first sign-in (see
  // RoleService.redeemPendingRoleGrants). The list holds invitees' emails, so
  // reading it needs manage_roles too.
  apiRoutes.get('/roles/pending', (c) => {
    const permErr = requireServerPermission(c, 'manage_roles');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    return c.json({ success: true, data: { grants: roleService.listPendingRoleGrants(config.serverId) } });
  });

  apiRoutes.post('/roles/pending/:email/:roleId', (c) => {
    const permErr = requireServerPermission(c, 'manage_roles');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const email = c.req.param('email');
    if (!email.includes('@')) return c.json({ success: false, error: 'A valid email is required' }, 400);
    try {
      roleService.grantPendingRole(config.serverId, email, c.req.param('roleId'));
      eventBus?.emit('role:pending-change');
      return c.json({ success: true });
    } catch (error) {
      return c.json({ success: false, error: error instanceof Error ? error.message : 'Failed' }, 400);
    }
  });

  apiRoutes.delete('/roles/pending/:email/:roleId', (c) => {
    const permErr = requireServerPermission(c, 'manage_roles');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const removed = roleService.revokePendingRole(config.serverId, c.req.param('email'), c.req.param('roleId'));
    if (!removed) return c.json({ success: false, error: 'Grant not found' }, 404);
    eventBus?.emit('role:pending-change');
    return c.json({ success: true });
  });

  // Every grant waiting on an email — its invite was cancelled.
  apiRoutes.delete('/roles/pending/:email', (c) => {
    const permErr = requireServerPermission(c, 'manage_roles');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const removed = roleService.clearPendingRoles(config.serverId, c.req.param('email'));
    if (removed > 0) eventBus?.emit('role:pending-change');
    return c.json({ success: true, data: { removed } });
  });

  // Leave server: strip local roles, then proxy membership removal to cloud API
  apiRoutes.post('/leave', async (c) => {
    const userId = c.get('userId');
    if (!userId) return c.json({ success: false, error: 'Not authenticated' }, 401);

    // Strip all local role assignments
    const removed = roleService.removeAllUserRoles(config.serverId, userId);
    if (removed > 0) {
      eventBus?.emit('role:assignment', userId, '*', 'unassigned');
    }

    // Proxy membership removal to cloud API
    if (!config.cloudApiUrl || !config.serverToken) {
      return c.json({ success: false, error: 'Cloud API not configured' }, 501);
    }

    // Forward the user's session JWT as X-Actor-Token so BE can verify the
    // requesting identity in addition to the server token. This prevents a
    // leaked server token alone from being able to remove arbitrary members.
    const authHeader = c.req.header('Authorization') || '';
    const actorToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    if (!actorToken) {
      return c.json({ success: false, error: 'Missing actor token' }, 401);
    }

    try {
      const res = await fetch(`${config.cloudApiUrl}/api/servers/${config.serverId}/members/${userId}`, {
        method: 'DELETE',
        headers: {
          'X-Server-Token': config.serverToken,
          'X-Actor-Token': actorToken,
        },
      });
      const data = await res.json() as { success: boolean; error?: string };
      if (!res.ok || !data.success) {
        return c.json({ success: false, error: data.error || `Cloud API error: ${res.status}` }, res.status as any);
      }
      return c.json({ success: true });
    } catch (error) {
      console.error('[Leave] Cloud API proxy failed:', error);
      return c.json({ success: false, error: 'Failed to leave server: cloud API unavailable' }, 502);
    }
  });

  // =========================================================================
  // Invite Links
  // =========================================================================

  apiRoutes.post('/invite-links', async (c) => {
    const userId = c.get('userId');
    const isOwner = c.get('isOwner');

    // Check local permission: owner, administrator role, or manage_roles permission
    if (config.authMode !== 'none' && !isOwner) {
      if (!userId) return c.json({ success: false, error: 'Permission denied' }, 403);
      const perms = roleService.resolveAgentPermissions(config.serverId, userId, '', undefined, false);
      if (!perms.administrator && !perms.manage_roles) {
        return c.json({ success: false, error: 'Permission denied: requires administrator or manage_roles permission' }, 403);
      }
    }

    const body = await c.req.json().catch(() => ({}));
    const { expiresIn, maxUses } = body as { expiresIn?: number; maxUses?: number };

    if (!config.cloudApiUrl || !config.serverToken) {
      return c.json({ success: false, error: 'Invite links require cloud API configuration' }, 501);
    }

    try {
      const res = await fetch(`${config.cloudApiUrl}/api/servers/${config.serverId}/invite-links`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Server-Token': config.serverToken,
        },
        body: JSON.stringify({ expiresIn, maxUses, createdBy: userId, serverToken: config.serverToken }),
      });
      const data = await res.json() as Record<string, unknown>;
      if (!res.ok) {
        return c.json({ success: false, error: data.error || `Cloud API error: ${res.status}` }, res.status as any);
      }
      return c.json(data, 201);
    } catch (error) {
      console.error('[InviteLinks] Cloud API proxy failed:', error);
      return c.json({ success: false, error: 'Failed to create invite link: cloud API unavailable' }, 502);
    }
  });

  apiRoutes.get('/invite-links', async (c) => {
    const permErr = requireServerPermission(c, 'manage_roles');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    if (!config.cloudApiUrl || !config.serverToken) {
      return c.json({ success: false, error: 'Invite links require cloud API configuration' }, 501);
    }

    try {
      const res = await fetch(`${config.cloudApiUrl}/api/servers/${config.serverId}/invite-links?serverToken=${encodeURIComponent(config.serverToken)}`, {
        headers: { 'X-Server-Token': config.serverToken },
      });
      const data = await res.json();
      if (res.ok) return c.json(data);
      return c.json({ success: false, error: data.error || `Cloud API error: ${res.status}` }, res.status as any);
    } catch (error) {
      console.error('[InviteLinks] Cloud API list failed:', error);
      return c.json({ success: false, error: 'Failed to list invite links: cloud API unavailable' }, 502);
    }
  });

  apiRoutes.delete('/invite-links/:linkId', async (c) => {
    const permErr = requireServerPermission(c, 'manage_roles');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const linkId = c.req.param('linkId');

    if (!config.cloudApiUrl || !config.serverToken) {
      return c.json({ success: false, error: 'Invite links require cloud API configuration' }, 501);
    }

    try {
      const res = await fetch(`${config.cloudApiUrl}/api/servers/${config.serverId}/invite-links/${linkId}?serverToken=${encodeURIComponent(config.serverToken)}`, {
        method: 'DELETE',
        headers: { 'X-Server-Token': config.serverToken },
      });
      const data = await res.json();
      if (res.ok) return c.json(data);
      return c.json({ success: false, error: data.error || `Cloud API error: ${res.status}` }, res.status as any);
    } catch (error) {
      console.error('[InviteLinks] Cloud API revoke failed:', error);
      return c.json({ success: false, error: 'Failed to revoke invite link: cloud API unavailable' }, 502);
    }
  });

  return { apiRoutes, publicRoutes };
}
