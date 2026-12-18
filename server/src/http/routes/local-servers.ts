import { Hono } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';

export function createLocalServerRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { localServersService, dockerServersService, config, roleService } = deps;
  const { requireServerPermission } = createPermissionHelpers(config, roleService);

  // Helper to map container status to serverStatus
  const mapServerStatus = (status: string): string => {
    switch (status) {
      case 'running': return 'online';
      case 'stopped': return 'offline';
      case 'creating': return 'provisioning';
      case 'error': return 'error';
      default: return 'offline';
    }
  };

  // Docker-based servers (new implementation with real isolation)
  if (dockerServersService) {
    // Check Docker availability
    api.get('/local-servers/docker-status', (c) => {
      const permErr = requireServerPermission(c, 'administrator');
      if (permErr) return c.json({ success: false, error: permErr }, 403);

      const status = dockerServersService.checkDocker();
      return c.json({ success: true, ...status });
    });

    // List all local servers
    api.get('/local-servers', (c) => {
      const permErr = requireServerPermission(c, 'administrator');
      if (permErr) return c.json({ success: false, error: permErr }, 403);

      const servers = dockerServersService.list();
      // Map to Cloud API format for compatibility
      const mapped = servers.map((s) => ({
        id: s.id,
        name: s.name,
        deploymentType: 'local',
        serverStatus: mapServerStatus(s.status),
        serverUrl: `http://localhost:${s.port}`,
        port: s.port,
        containerStatus: s.status,
        containerId: s.containerId,
        lastError: s.lastError,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        memberCount: 1,
      }));
      return c.json({ success: true, data: mapped });
    });

    // Get a single local server
    api.get('/local-servers/:id', (c) => {
      const permErr = requireServerPermission(c, 'administrator');
      if (permErr) return c.json({ success: false, error: permErr }, 403);

      const server = dockerServersService.get(c.req.param('id'));
      if (!server) {
        return c.json({ success: false, error: 'Server not found' }, 404);
      }
      return c.json({
        success: true,
        server: {
          id: server.id,
          name: server.name,
          deploymentType: 'local',
          serverStatus: mapServerStatus(server.status),
          serverUrl: `http://localhost:${server.port}`,
          port: server.port,
          containerStatus: server.status,
          containerId: server.containerId,
          lastError: server.lastError,
          createdAt: server.createdAt,
          updatedAt: server.updatedAt,
        },
      });
    });

    // Create a new local server (creates and starts Docker container)
    api.post('/local-servers', async (c) => {
      const permErr = requireServerPermission(c, 'administrator');
      if (permErr) return c.json({ success: false, error: permErr }, 403);

      const body = await c.req.json();
      if (!body.name || typeof body.name !== 'string') {
        return c.json({ success: false, error: 'Name is required' }, 400);
      }

      try {
        const server = await dockerServersService.create(body.name.trim());
        return c.json({
          success: true,
          server: {
            id: server.id,
            name: server.name,
            deploymentType: 'local',
            serverStatus: mapServerStatus(server.status),
            serverUrl: `http://localhost:${server.port}`,
            port: server.port,
            containerStatus: server.status,
            containerId: server.containerId,
            createdAt: server.createdAt,
            updatedAt: server.updatedAt,
          },
        }, 201);
      } catch (err) {
        return c.json({ success: false, error: String(err) }, 500);
      }
    });

    // Update a local server
    api.patch('/local-servers/:id', async (c) => {
      const permErr = requireServerPermission(c, 'administrator');
      if (permErr) return c.json({ success: false, error: permErr }, 403);

      const body = await c.req.json();
      const server = dockerServersService.update(c.req.param('id'), {
        name: body.name,
      });
      if (!server) {
        return c.json({ success: false, error: 'Server not found' }, 404);
      }
      return c.json({
        success: true,
        server: {
          id: server.id,
          name: server.name,
          deploymentType: 'local',
          serverStatus: mapServerStatus(server.status),
          serverUrl: `http://localhost:${server.port}`,
          port: server.port,
          containerStatus: server.status,
          containerId: server.containerId,
          createdAt: server.createdAt,
          updatedAt: server.updatedAt,
        },
      });
    });

    // Delete a local server (stops and removes container + volume)
    api.delete('/local-servers/:id', (c) => {
      const permErr = requireServerPermission(c, 'administrator');
      if (permErr) return c.json({ success: false, error: permErr }, 403);

      const deleted = dockerServersService.delete(c.req.param('id'));
      if (!deleted) {
        return c.json({ success: false, error: 'Server not found or cannot be deleted' }, 404);
      }
      return c.json({ success: true });
    });

    // Start a server's container
    api.post('/local-servers/:id/start', async (c) => {
      const permErr = requireServerPermission(c, 'administrator');
      if (permErr) return c.json({ success: false, error: permErr }, 403);

      try {
        const server = await dockerServersService.start(c.req.param('id'));
        return c.json({
          success: true,
          server: {
            id: server.id,
            name: server.name,
            serverStatus: mapServerStatus(server.status),
            serverUrl: `http://localhost:${server.port}`,
            port: server.port,
            containerStatus: server.status,
            containerId: server.containerId,
          },
        });
      } catch (err) {
        return c.json({ success: false, error: String(err) }, 500);
      }
    });

    // Stop a server's container
    api.post('/local-servers/:id/stop', (c) => {
      const permErr = requireServerPermission(c, 'administrator');
      if (permErr) return c.json({ success: false, error: permErr }, 403);

      try {
        const server = dockerServersService.stop(c.req.param('id'));
        return c.json({
          success: true,
          server: {
            id: server.id,
            name: server.name,
            serverStatus: mapServerStatus(server.status),
            serverUrl: `http://localhost:${server.port}`,
            port: server.port,
            containerStatus: server.status,
          },
        });
      } catch (err) {
        return c.json({ success: false, error: String(err) }, 500);
      }
    });

    // Restart a server's container
    api.post('/local-servers/:id/restart', async (c) => {
      const permErr = requireServerPermission(c, 'administrator');
      if (permErr) return c.json({ success: false, error: permErr }, 403);

      try {
        const server = await dockerServersService.restart(c.req.param('id'));
        return c.json({
          success: true,
          server: {
            id: server.id,
            name: server.name,
            serverStatus: mapServerStatus(server.status),
            serverUrl: `http://localhost:${server.port}`,
            port: server.port,
            containerStatus: server.status,
            containerId: server.containerId,
          },
        });
      } catch (err) {
        return c.json({ success: false, error: String(err) }, 500);
      }
    });

    // Get container logs
    api.get('/local-servers/:id/logs', (c) => {
      const permErr = requireServerPermission(c, 'administrator');
      if (permErr) return c.json({ success: false, error: permErr }, 403);

      const tail = parseInt(c.req.query('tail') || '100', 10);
      try {
        const logs = dockerServersService.getLogs(c.req.param('id'), tail);
        return c.json({ success: true, logs });
      } catch (err) {
        return c.json({ success: false, error: String(err) }, 500);
      }
    });
  } else if (localServersService) {
    // Legacy: non-Docker local servers (all share one server instance)
    // List all local servers
    api.get('/local-servers', (c) => {
      const permErr = requireServerPermission(c, 'administrator');
      if (permErr) return c.json({ success: false, error: permErr }, 403);

      const servers = localServersService.list();
      // Map to Cloud API format for compatibility
      const mapped = servers.map((s) => ({
        id: s.id,
        name: s.name,
        deploymentType: 'local',
        serverStatus: 'online',
        serverUrl: `http://localhost:${config.port}`,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        memberCount: 1,
      }));
      return c.json({ success: true, data: mapped });
    });

    // Get a single local server
    api.get('/local-servers/:id', (c) => {
      const permErr = requireServerPermission(c, 'administrator');
      if (permErr) return c.json({ success: false, error: permErr }, 403);

      const server = localServersService.get(c.req.param('id'));
      if (!server) {
        return c.json({ success: false, error: 'Server not found' }, 404);
      }
      return c.json({
        success: true,
        server: {
          id: server.id,
          name: server.name,
          deploymentType: 'local',
          serverStatus: 'online',
          serverUrl: `http://localhost:${config.port}`,
          createdAt: server.createdAt,
          updatedAt: server.updatedAt,
        },
      });
    });

    // Create a new local server
    api.post('/local-servers', async (c) => {
      const permErr = requireServerPermission(c, 'administrator');
      if (permErr) return c.json({ success: false, error: permErr }, 403);

      const body = await c.req.json();
      if (!body.name || typeof body.name !== 'string') {
        return c.json({ success: false, error: 'Name is required' }, 400);
      }

      const server = localServersService.create(body.name.trim());
      return c.json({
        success: true,
        server: {
          id: server.id,
          name: server.name,
          deploymentType: 'local',
          serverStatus: 'online',
          serverUrl: `http://localhost:${config.port}`,
          createdAt: server.createdAt,
          updatedAt: server.updatedAt,
        },
      }, 201);
    });

    // Update a local server
    api.patch('/local-servers/:id', async (c) => {
      const permErr = requireServerPermission(c, 'administrator');
      if (permErr) return c.json({ success: false, error: permErr }, 403);

      const body = await c.req.json();
      const server = localServersService.update(c.req.param('id'), {
        name: body.name,
      });
      if (!server) {
        return c.json({ success: false, error: 'Server not found' }, 404);
      }
      return c.json({
        success: true,
        server: {
          id: server.id,
          name: server.name,
          deploymentType: 'local',
          serverStatus: 'online',
          serverUrl: `http://localhost:${config.port}`,
          createdAt: server.createdAt,
          updatedAt: server.updatedAt,
        },
      });
    });

    // Delete a local server
    api.delete('/local-servers/:id', (c) => {
      const permErr = requireServerPermission(c, 'administrator');
      if (permErr) return c.json({ success: false, error: permErr }, 403);

      const deleted = localServersService.delete(c.req.param('id'));
      if (!deleted) {
        return c.json({ success: false, error: 'Server not found or cannot be deleted' }, 404);
      }
      return c.json({ success: true });
    });
  }

  return api;
}
