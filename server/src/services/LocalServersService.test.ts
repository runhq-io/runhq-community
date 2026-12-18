import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { LocalServersService } from './LocalServersService.js';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

describe('LocalServersService', () => {
  let service: LocalServersService;
  let testDataDir: string;

  beforeEach(() => {
    // Create a unique temp directory for each test
    testDataDir = path.join(os.tmpdir(), `localservers-test-${Date.now()}`);
    fs.mkdirSync(testDataDir, { recursive: true });

    service = new LocalServersService({ dataDir: testDataDir });
  });

  afterEach(() => {
    // Clean up temp directory
    if (fs.existsSync(testDataDir)) {
      fs.rmSync(testDataDir, { recursive: true });
    }
  });

  it('creates a default server on initialization', () => {
    const servers = service.list();
    expect(servers.length).toBeGreaterThanOrEqual(1);
    expect(servers[0].name).toBe('Default Server');
  });

  it('creates a new server with the correct structure', () => {
    const server = service.create('Test Server');

    expect(server.id).toMatch(/^proj_[a-z0-9]+$/);
    expect(server.name).toBe('Test Server');
    expect(server.createdAt).toBeDefined();
    expect(server.updatedAt).toBeDefined();

    // Verify server directory was created
    const serverDir = service.getServerDir(server.id);
    expect(fs.existsSync(serverDir)).toBe(true);

    // Verify agents subdirectory was created
    const agentsDir = path.join(serverDir, 'agents');
    expect(fs.existsSync(agentsDir)).toBe(true);
  });

  it('lists all servers sorted by updatedAt descending', async () => {
    const server1 = service.create('Server 1');
    // Wait a tiny bit to ensure different timestamps
    await new Promise(resolve => setTimeout(resolve, 10));
    const server2 = service.create('Server 2');

    const servers = service.list();

    // Find the indices of our test servers
    const server1Index = servers.findIndex(s => s.id === server1.id);
    const server2Index = servers.findIndex(s => s.id === server2.id);

    // Both should be found
    expect(server1Index).toBeGreaterThanOrEqual(0);
    expect(server2Index).toBeGreaterThanOrEqual(0);

    // The last created server (server2) should come before server1 in the sorted list
    expect(server2Index).toBeLessThan(server1Index);
  });

  it('gets a server by ID', () => {
    const created = service.create('Get Test');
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
    const server = service.create('Original Name');
    // Wait a tiny bit to ensure different timestamps
    await new Promise(resolve => setTimeout(resolve, 10));
    const updated = service.update(server.id, { name: 'Updated Name' });

    expect(updated).toBeDefined();
    expect(updated!.name).toBe('Updated Name');
    expect(new Date(updated!.updatedAt).getTime()).toBeGreaterThanOrEqual(
      new Date(server.updatedAt).getTime()
    );
  });

  it('deletes a server and its directory', () => {
    const server = service.create('To Delete');
    const serverDir = service.getServerDir(server.id);

    // Verify it exists first
    expect(fs.existsSync(serverDir)).toBe(true);
    expect(service.get(server.id)).toBeDefined();

    // Delete
    const result = service.delete(server.id);
    expect(result).toBe(true);

    // Verify it's gone
    expect(service.get(server.id)).toBeUndefined();
    expect(fs.existsSync(serverDir)).toBe(false);
  });

  it('prevents deleting the last server', () => {
    // Get the default server
    const servers = service.list();
    expect(servers.length).toBe(1);

    // Try to delete it - should fail
    const result = service.delete(servers[0].id);
    expect(result).toBe(false);

    // Verify it still exists
    expect(service.list().length).toBe(1);
  });

  it('persists servers to disk and reloads them', () => {
    // Create a server
    const server = service.create('Persistent Server');

    // Create a new service instance pointing to the same directory
    const newService = new LocalServersService({ dataDir: testDataDir });

    // Verify the server was loaded
    const retrieved = newService.get(server.id);
    expect(retrieved).toBeDefined();
    expect(retrieved!.name).toBe('Persistent Server');
  });

  it('returns correct paths for server directory and database', () => {
    const server = service.create('Path Test');

    expect(service.getServerDir(server.id)).toBe(
      path.join(testDataDir, 'projects', server.id)
    );
    expect(service.getServerDbPath(server.id)).toBe(
      path.join(testDataDir, 'projects', server.id, 'server.db')
    );
  });

  it('getDefaultServer returns the first server', () => {
    const defaultServer = service.getDefaultServer();
    expect(defaultServer).toBeDefined();
    expect(defaultServer.name).toBe('Default Server');
  });
});
