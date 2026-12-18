/**
 * LocalServersService - Manages multiple local servers
 *
 * This service is used in development mode to allow creating and managing
 * multiple local servers without needing the Cloud API.
 *
 * Each server is stored as a subdirectory in the data directory with:
 * - server.db: SQLite database for the server
 * - agents/: Agent server files
 *
 * Note: The on-disk file is still named "projects.json" for backward
 * compatibility with existing data directories. The variable has been
 * renamed to `serversFile` but points to the same filename.
 */

import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';

export interface LocalServer {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export interface LocalServersConfig {
  dataDir: string;
}

export class LocalServersService {
  private dataDir: string;
  // Points to "projects.json" on disk for backward compat with existing data
  private serversFile: string;
  private servers: Map<string, LocalServer> = new Map();

  constructor(config: LocalServersConfig) {
    this.dataDir = config.dataDir;
    this.serversFile = path.join(this.dataDir, 'projects.json');
    this.load();
  }

  /**
   * Load servers from disk
   */
  private load(): void {
    // Ensure data directory exists
    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true });
    }

    // Load projects.json if it exists (filename kept for backward compat)
    if (fs.existsSync(this.serversFile)) {
      try {
        const data = JSON.parse(fs.readFileSync(this.serversFile, 'utf-8'));
        if (Array.isArray(data.projects)) {
          for (const server of data.projects) {
            this.servers.set(server.id, server);
          }
        }
      } catch (err) {
        console.error('[LocalServersService] Failed to load projects.json:', err);
      }
    }

    // If no servers exist, create a default one
    if (this.servers.size === 0) {
      const defaultServer = this.createInternal('Default Server');
      console.log(`[LocalServersService] Created default server: ${defaultServer.id}`);
    }
  }

  /**
   * Save servers to disk
   */
  private save(): void {
    const data = {
      version: 1,
      projects: Array.from(this.servers.values()),
    };
    fs.writeFileSync(this.serversFile, JSON.stringify(data, null, 2));
  }

  /**
   * Get path to a server's directory
   */
  getServerDir(serverId: string): string {
    return path.join(this.dataDir, 'projects', serverId);
  }

  /**
   * Get path to a server's database file
   */
  getServerDbPath(serverId: string): string {
    return path.join(this.getServerDir(serverId), 'server.db');
  }

  /**
   * List all servers
   */
  list(): LocalServer[] {
    return Array.from(this.servers.values())
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  }

  /**
   * Get a server by ID
   */
  get(serverId: string): LocalServer | undefined {
    return this.servers.get(serverId);
  }

  /**
   * Create a new server (internal, no side effects)
   */
  private createInternal(name: string): LocalServer {
    const now = new Date().toISOString();
    const server: LocalServer = {
      id: `proj_${randomUUID().replace(/-/g, '').substring(0, 16)}`,
      name,
      createdAt: now,
      updatedAt: now,
    };
    this.servers.set(server.id, server);
    this.save();
    return server;
  }

  /**
   * Create a new server
   */
  create(name: string): LocalServer {
    const server = this.createInternal(name);

    // Create server directory
    const serverDir = this.getServerDir(server.id);
    if (!fs.existsSync(serverDir)) {
      fs.mkdirSync(serverDir, { recursive: true });
    }

    // Create agents subdirectory
    const agentsDir = path.join(serverDir, 'agents');
    if (!fs.existsSync(agentsDir)) {
      fs.mkdirSync(agentsDir, { recursive: true });
    }

    console.log(`[LocalServersService] Created server: ${server.id} (${server.name})`);
    return server;
  }

  /**
   * Update a server
   */
  update(serverId: string, updates: Partial<Pick<LocalServer, 'name'>>): LocalServer | undefined {
    const server = this.servers.get(serverId);
    if (!server) return undefined;

    if (updates.name !== undefined) {
      server.name = updates.name;
    }
    server.updatedAt = new Date().toISOString();

    this.servers.set(serverId, server);
    this.save();
    return server;
  }

  /**
   * Delete a server
   */
  delete(serverId: string): boolean {
    const server = this.servers.get(serverId);
    if (!server) return false;

    // Don't allow deleting the last server
    if (this.servers.size <= 1) {
      console.warn('[LocalServersService] Cannot delete the last server');
      return false;
    }

    // Delete server directory
    const serverDir = this.getServerDir(serverId);
    if (fs.existsSync(serverDir)) {
      try {
        fs.rmSync(serverDir, { recursive: true });
      } catch (err) {
        console.error(`[LocalServersService] Failed to delete server directory: ${err}`);
        // Continue with deletion from registry anyway
      }
    }

    this.servers.delete(serverId);
    this.save();
    console.log(`[LocalServersService] Deleted server: ${serverId}`);
    return true;
  }

  /**
   * Get the first/default server (useful for single-server mode)
   */
  getDefaultServer(): LocalServer {
    const servers = this.list();
    if (servers.length === 0) {
      return this.create('Default Server');
    }
    return servers[0];
  }
}
