import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { DockerServersService } from './DockerServersService.js';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';

// Check if Docker is available for integration tests
function isDockerAvailable(): boolean {
  try {
    execSync('docker info', { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const dockerAvailable = isDockerAvailable();

describe('DockerServersService', () => {
  let service: DockerServersService;
  let testDataDir: string;

  beforeEach(() => {
    // Create a unique temp directory for each test
    testDataDir = path.join(os.tmpdir(), `dockerservers-test-${Date.now()}`);
    fs.mkdirSync(testDataDir, { recursive: true });

    service = new DockerServersService({ dataDir: testDataDir });
  });

  afterEach(() => {
    // Clean up temp directory
    if (fs.existsSync(testDataDir)) {
      fs.rmSync(testDataDir, { recursive: true });
    }
  });

  describe('Metadata Management (no Docker required)', () => {
    it('creates a default server on initialization', () => {
      const servers = service.list();
      expect(servers.length).toBeGreaterThanOrEqual(1);
      expect(servers[0].name).toBe('Default Server');
    });

    it('creates servers with unique ports', async () => {
      // Default server already exists with port 3002
      const defaultServer = service.getDefaultServer();
      expect(defaultServer.port).toBe(3002);

      // Create without auto-start to avoid Docker dependency
      const server1 = await service.create('Server 1', false);
      const server2 = await service.create('Server 2', false);
      const server3 = await service.create('Server 3', false);

      // Each new server gets the next available port
      expect(server1.port).toBe(3003);
      expect(server2.port).toBe(3004);
      expect(server3.port).toBe(3005);
    });

    it('creates a server with the correct structure', async () => {
      const server = await service.create('Test Server', false);

      expect(server.id).toMatch(/^proj_[a-z0-9]+$/);
      expect(server.name).toBe('Test Server');
      expect(server.createdAt).toBeDefined();
      expect(server.updatedAt).toBeDefined();
      expect(server.containerName).toMatch(/^runhq-srv-[a-z0-9]+$/);
      expect(server.volumeName).toMatch(/^runhq-data-[a-z0-9]+$/);
      expect(server.port).toBeGreaterThanOrEqual(3002);
      expect(server.status).toBe('stopped'); // Not started because autoStart=false
    });

    it('lists all servers sorted by updatedAt descending', async () => {
      const server1 = await service.create('Server 1', false);
      // Wait a tiny bit to ensure different timestamps
      await new Promise(resolve => setTimeout(resolve, 10));
      const server2 = await service.create('Server 2', false);

      const servers = service.list();
      // The last created server should be first (most recently updated)
      expect(servers[0].id).toBe(server2.id);
      expect(servers[1].id).toBe(server1.id);
    });

    it('gets a server by ID', async () => {
      const created = await service.create('Get Test', false);
      const retrieved = service.get(created.id);

      expect(retrieved).toBeDefined();
      expect(retrieved!.id).toBe(created.id);
      expect(retrieved!.name).toBe('Get Test');
    });

    it('returns undefined for non-existent server', () => {
      const result = service.get('proj_nonexistent');
      expect(result).toBeUndefined();
    });

    it('updates a server name', async () => {
      const server = await service.create('Original Name', false);
      // Wait a tiny bit to ensure different timestamps
      await new Promise(resolve => setTimeout(resolve, 10));
      const updated = service.update(server.id, { name: 'Updated Name' });

      expect(updated).toBeDefined();
      expect(updated!.name).toBe('Updated Name');
      expect(new Date(updated!.updatedAt).getTime()).toBeGreaterThanOrEqual(
        new Date(server.updatedAt).getTime()
      );
    });

    it('prevents deleting the last server', async () => {
      // Get the default server
      const servers = service.list();
      expect(servers.length).toBe(1);

      // Try to delete it - should fail
      const result = service.delete(servers[0].id);
      expect(result).toBe(false);

      // Verify it still exists
      expect(service.list().length).toBe(1);
    });

    it('deletes a server', async () => {
      const server = await service.create('To Delete', false);

      // Verify it exists first
      expect(service.get(server.id)).toBeDefined();

      // Delete
      const result = service.delete(server.id);
      expect(result).toBe(true);

      // Verify it's gone
      expect(service.get(server.id)).toBeUndefined();
    });

    it('persists servers to disk and reloads them', async () => {
      // Create a server
      const server = await service.create('Persistent Server', false);

      // Create a new service instance pointing to the same directory
      const newService = new DockerServersService({ dataDir: testDataDir });

      // Verify the server was loaded
      const retrieved = newService.get(server.id);
      expect(retrieved).toBeDefined();
      expect(retrieved!.name).toBe('Persistent Server');
      expect(retrieved!.port).toBe(server.port);
    });

    it('returns correct server URL for server', async () => {
      const server = await service.create('URL Test', false);

      const url = service.getServerUrl(server.id);
      expect(url).toBe(`http://localhost:${server.port}`);
    });

    it('returns null server URL for non-existent server', () => {
      const url = service.getServerUrl('proj_nonexistent');
      expect(url).toBeNull();
    });

    it('checkDocker returns availability status', () => {
      const status = service.checkDocker();
      expect(typeof status.available).toBe('boolean');
      if (!status.available) {
        expect(status.error).toBeDefined();
      }
    });

    it('getDefaultServer returns the first server', async () => {
      const defaultServer = service.getDefaultServer();
      expect(defaultServer).toBeDefined();
      expect(defaultServer.name).toBe('Default Server');
    });

    it('reuses ports when servers are deleted', async () => {
      // Default server has port 3002
      const defaultServer = service.getDefaultServer();
      expect(defaultServer.port).toBe(3002);

      // Create servers
      const server1 = await service.create('Server 1', false);
      const server2 = await service.create('Server 2', false);
      const server3 = await service.create('Server 3', false);

      expect(server1.port).toBe(3003);
      expect(server2.port).toBe(3004);
      expect(server3.port).toBe(3005);

      // Delete server 2
      service.delete(server2.id);

      // Create new server - should get port 3004 (reused from deleted server2)
      const server4 = await service.create('Server 4', false);
      expect(server4.port).toBe(3004);
    });
  });

  // Integration tests that require Docker
  describe.skipIf(!dockerAvailable)('Docker Integration', () => {
    // Note: These tests actually start/stop Docker containers
    // They require:
    // 1. Docker to be running
    // 2. The runhq/server image to exist (or build time)

    it('checks Docker availability', () => {
      const status = service.checkDocker();
      expect(status.available).toBe(true);
    });

    // Skipping actual container tests by default as they're slow
    // and require the Docker image to be built
    it.skip('starts a server container', async () => {
      const server = await service.create('Docker Test', false);

      // Start the container
      const started = await service.start(server.id);
      expect(started.status).toBe('running');
      expect(started.containerId).toBeDefined();

      // Clean up
      service.stop(server.id);
      service.delete(server.id);
    }, 60000); // 60s timeout for container operations

    it.skip('stops a server container', async () => {
      const server = await service.create('Stop Test', true);

      // Wait for container to be running
      await new Promise(resolve => setTimeout(resolve, 5000));

      // Stop the container
      const stopped = service.stop(server.id);
      expect(stopped.status).toBe('stopped');

      // Clean up
      service.delete(server.id);
    }, 60000);

    it.skip('restarts a server container', async () => {
      const server = await service.create('Restart Test', true);

      // Wait for container to be running
      await new Promise(resolve => setTimeout(resolve, 5000));

      // Restart
      const restarted = await service.restart(server.id);
      expect(restarted.status).toBe('running');

      // Clean up
      service.stop(server.id);
      service.delete(server.id);
    }, 120000);

    it.skip('gets container logs', async () => {
      const server = await service.create('Logs Test', true);

      // Wait for container to start and produce logs
      await new Promise(resolve => setTimeout(resolve, 10000));

      const logs = service.getLogs(server.id, 50);
      expect(typeof logs).toBe('string');

      // Clean up
      service.stop(server.id);
      service.delete(server.id);
    }, 60000);
  });

  describe('Error Handling', () => {
    it('throws when starting non-existent server', async () => {
      await expect(service.start('proj_nonexistent')).rejects.toThrow('Server not found');
    });

    it('throws when stopping non-existent server', () => {
      expect(() => service.stop('proj_nonexistent')).toThrow('Server not found');
    });

    it('throws when getting logs for non-existent server', () => {
      expect(() => service.getLogs('proj_nonexistent')).toThrow('Server not found');
    });
  });
});
