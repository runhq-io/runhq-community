/**
 * DockerServersService - Manages local servers as Docker containers
 *
 * Each local server runs in its own Docker container with:
 * - A unique port mapping (e.g., 3002, 3003, etc.)
 * - Its own persistent volume for data
 * - Full isolation matching the Fly.io architecture
 *
 * This replaces the old LocalServersService which shared a single server instance.
 */

import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { randomUUID } from 'crypto';
import { execSync, spawn, type ChildProcess } from 'child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Container name prefix for all managed containers
const CONTAINER_PREFIX = 'runhq-srv-';

// Docker image name
const SERVER_IMAGE = 'runhq/server';

// Port range for server containers
const PORT_RANGE_START = 3002;
const PORT_RANGE_END = 3099;

export interface DockerServer {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  containerId?: string;
  containerName: string;
  port: number;
  volumeName: string;
  status: 'running' | 'stopped' | 'error' | 'creating';
  lastError?: string;
}

export interface DockerServersConfig {
  dataDir: string;
  // Optional: path to docker-compose context for building images
  dockerContext?: string;
}

export class DockerServersService {
  private dataDir: string;
  // Points to "docker-projects.json" on disk for backward compat with existing data
  private serversFile: string;
  private servers: Map<string, DockerServer> = new Map();
  private dockerContext?: string;

  constructor(config: DockerServersConfig) {
    this.dataDir = config.dataDir;
    this.dockerContext = config.dockerContext;
    this.serversFile = path.join(this.dataDir, 'docker-projects.json');
    this.load();
    // Sync container status on startup
    this.syncContainerStatus();
  }

  // =========================================================================
  // Private: Persistence
  // =========================================================================

  private load(): void {
    // Ensure data directory exists
    if (!fs.existsSync(this.dataDir)) {
      fs.mkdirSync(this.dataDir, { recursive: true });
    }

    // Load docker-projects.json if it exists (filename kept for backward compat)
    if (fs.existsSync(this.serversFile)) {
      try {
        const data = JSON.parse(fs.readFileSync(this.serversFile, 'utf-8'));
        if (Array.isArray(data.projects)) {
          for (const server of data.projects) {
            this.servers.set(server.id, server);
          }
        }
      } catch (err) {
        console.error('[DockerServersService] Failed to load docker-projects.json:', err);
      }
    }

    // If no servers exist, create a default one
    if (this.servers.size === 0) {
      const defaultServer = this.createInternal('Default Server');
      console.log(`[DockerServersService] Created default server: ${defaultServer.id}`);
    }
  }

  private save(): void {
    const data = {
      version: 1,
      projects: Array.from(this.servers.values()),
    };
    fs.writeFileSync(this.serversFile, JSON.stringify(data, null, 2));
  }

  // =========================================================================
  // Private: Docker Operations
  // =========================================================================

  /**
   * Check if Docker is available
   */
  private isDockerAvailable(): boolean {
    try {
      execSync('docker info', { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Check if the server image exists locally
   */
  private imageExists(): boolean {
    try {
      const result = execSync(`docker images -q ${SERVER_IMAGE}`, { encoding: 'utf-8' });
      return result.trim().length > 0;
    } catch {
      return false;
    }
  }

  /**
   * Build the server image if it doesn't exist
   */
  async buildImage(): Promise<void> {
    if (this.imageExists()) {
      console.log(`[DockerServersService] Image ${SERVER_IMAGE} already exists`);
      return;
    }

    console.log(`[DockerServersService] Building image ${SERVER_IMAGE}...`);

    // Determine build context
    // __dirname is server/src/services (or server/dist/services when compiled),
    // so going up 3 levels reaches the project root
    const context = this.dockerContext || path.resolve(__dirname, '..', '..', '..');
    const dockerfile = path.join(context, 'server', 'Dockerfile');

    if (!fs.existsSync(dockerfile)) {
      throw new Error(`Dockerfile not found at ${dockerfile}. Please build the image manually.`);
    }

    return new Promise((resolve, reject) => {
      const build = spawn('docker', [
        'build',
        '-t', SERVER_IMAGE,
        '-f', dockerfile,
        context,
      ], { stdio: 'inherit' });

      build.on('close', (code) => {
        if (code === 0) {
          console.log(`[DockerServersService] Image ${SERVER_IMAGE} built successfully`);
          resolve();
        } else {
          reject(new Error(`Docker build failed with code ${code}`));
        }
      });

      build.on('error', reject);
    });
  }

  /**
   * Find an available port in the allowed range
   */
  private findAvailablePort(): number {
    const usedPorts = new Set(
      Array.from(this.servers.values()).map((s) => s.port)
    );

    for (let port = PORT_RANGE_START; port <= PORT_RANGE_END; port++) {
      if (!usedPorts.has(port)) {
        return port;
      }
    }

    throw new Error('No available ports in range');
  }

  /**
   * Get container status from Docker
   */
  private getContainerStatus(containerName: string): 'running' | 'stopped' | 'error' | 'not_found' {
    try {
      const result = execSync(`docker inspect -f "{{.State.Status}}" ${containerName}`, {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      }).trim();

      if (result === 'running') return 'running';
      if (result === 'exited' || result === 'created') return 'stopped';
      return 'error';
    } catch {
      return 'not_found';
    }
  }

  /**
   * Sync container status with actual Docker state
   */
  private syncContainerStatus(): void {
    if (!this.isDockerAvailable()) {
      console.warn('[DockerServersService] Docker not available, skipping status sync');
      return;
    }

    let changed = false;
    for (const server of this.servers.values()) {
      const actualStatus = this.getContainerStatus(server.containerName);
      const newStatus = actualStatus === 'not_found' ? 'stopped' : actualStatus;

      if (server.status !== newStatus && server.status !== 'creating') {
        server.status = newStatus;
        changed = true;
      }
    }

    if (changed) {
      this.save();
    }
  }

  /**
   * Create and start a container for a server
   */
  private async startContainer(server: DockerServer): Promise<string> {
    // Ensure image exists
    await this.buildImage();

    const volumeName = server.volumeName;
    const containerName = server.containerName;

    // Create volume if it doesn't exist
    try {
      execSync(`docker volume create ${volumeName}`, { stdio: 'ignore' });
    } catch {
      // Volume might already exist
    }

    // Remove existing container if it exists (but stopped/failed)
    try {
      execSync(`docker rm -f ${containerName}`, { stdio: 'ignore' });
    } catch {
      // Container might not exist
    }

    // Forward API-related env vars so containers can forward agent requests
    // API_URL: routes agent prompts through the byework API (which holds the Anthropic key)
    // CLOUD_API_URL: needed for cloud auth mode
    // Replace localhost with host.docker.internal so containers can reach host services
    const apiEnvVars = ['API_URL', 'CLOUD_API_URL']
      .filter(key => process.env[key])
      .map(key => `-e ${key}=${process.env[key]!.replace('localhost', 'host.docker.internal')}`)
      .join(' ');

    // In dev mode, bind-mount local server dist and packages so changes
    // take effect without rebuilding the Docker image (just rebuild TypeScript)
    const projectRoot = path.resolve(__dirname, '..', '..', '..');
    const devMounts = process.env.NODE_ENV !== 'production'
      ? `-v ${projectRoot}/server/dist:/app/server/dist:ro ` +
        `-v ${projectRoot}/packages/runtime/dist:/app/packages/runtime/dist:ro ` +
        `-v ${projectRoot}/packages/protocol/dist:/app/packages/protocol/dist:ro ` +
        `-v ${projectRoot}/packages/shared/dist:/app/packages/shared/dist:ro `
      : '';

    // In dev mode, override CMD to use node --watch so the container
    // auto-restarts when tsc --watch recompiles the volume-mounted dist/
    const devCmd = process.env.NODE_ENV !== 'production'
      ? ' node --watch dist/index.js'
      : '';

    // Start the container
    const containerId = execSync(
      `docker run -d ` +
      `--name ${containerName} ` +
      `-p ${server.port}:3001 ` +
      `--add-host=host.docker.internal:host-gateway ` +
      `-e PORT=3001 ` +
      `-e HOST=0.0.0.0 ` +
      `-e NODE_ENV=${process.env.NODE_ENV || 'production'} ` +
      `-e AUTH_MODE=none ` +
      `-e SERVER_ID=${server.id} ` +
      `-e SERVER_ID=box_${server.id.replace('proj_', '')} ` +
      `-e DATA_DIR=/app/data ` +
      `-e DATABASE_PATH=/app/data/server.db ` +
      `${apiEnvVars ? apiEnvVars + ' ' : ''}` +
      `${devMounts}` +
      `-v ${volumeName}:/app/data ` +
      `--restart unless-stopped ` +
      `${SERVER_IMAGE}${devCmd}`,
      { encoding: 'utf-8' }
    ).trim();

    // Wait for the server inside the container to be ready
    await this.waitForHealthy(server.port);

    return containerId;
  }

  /**
   * Wait for a container's health endpoint to respond
   */
  private async waitForHealthy(port: number, timeoutMs: number = 30000): Promise<void> {
    const start = Date.now();
    const pollInterval = 500;
    const url = `http://localhost:${port}/health`;

    console.log(`[DockerServersService] Waiting for container on port ${port} to be healthy...`);

    while (Date.now() - start < timeoutMs) {
      try {
        const res = await fetch(url);
        if (res.ok) {
          console.log(`[DockerServersService] Container on port ${port} is healthy`);
          return;
        }
      } catch {
        // Connection refused — server not ready yet
      }
      await new Promise((resolve) => setTimeout(resolve, pollInterval));
    }

    console.warn(`[DockerServersService] Timeout waiting for container on port ${port} to be healthy after ${timeoutMs}ms`);
  }

  /**
   * Stop a container
   */
  private stopContainer(containerName: string): void {
    try {
      execSync(`docker stop ${containerName}`, { stdio: 'ignore', timeout: 30000 });
    } catch {
      // Container might not be running
    }
  }

  /**
   * Remove a container and its volume
   */
  private removeContainer(containerName: string, volumeName: string): void {
    try {
      execSync(`docker rm -f ${containerName}`, { stdio: 'ignore' });
    } catch {
      // Container might not exist
    }

    try {
      execSync(`docker volume rm ${volumeName}`, { stdio: 'ignore' });
    } catch {
      // Volume might not exist or be in use
    }
  }

  // =========================================================================
  // Public API
  // =========================================================================

  /**
   * List all servers
   */
  list(): DockerServer[] {
    // Refresh status before listing
    this.syncContainerStatus();

    return Array.from(this.servers.values())
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  }

  /**
   * Get a server by ID
   */
  get(serverId: string): DockerServer | undefined {
    const server = this.servers.get(serverId);
    if (server) {
      // Refresh status
      const status = this.getContainerStatus(server.containerName);
      if (status !== 'not_found' && server.status !== status && server.status !== 'creating') {
        server.status = status;
        this.save();
      }
    }
    return server;
  }

  /**
   * Create a new server (internal, no container yet)
   */
  private createInternal(name: string): DockerServer {
    const now = new Date().toISOString();
    const id = `proj_${randomUUID().replace(/-/g, '').substring(0, 16)}`;
    const port = this.findAvailablePort();

    const server: DockerServer = {
      id,
      name,
      createdAt: now,
      updatedAt: now,
      containerName: `${CONTAINER_PREFIX}${id.replace('proj_', '')}`,
      port,
      volumeName: `runhq-data-${id.replace('proj_', '')}`,
      status: 'stopped',
    };

    this.servers.set(server.id, server);
    this.save();
    return server;
  }

  /**
   * Create a new server and optionally start its container
   */
  async create(name: string, autoStart: boolean = true): Promise<DockerServer> {
    const server = this.createInternal(name);
    console.log(`[DockerServersService] Created server: ${server.id} (${server.name}) on port ${server.port}`);

    if (autoStart && this.isDockerAvailable()) {
      try {
        server.status = 'creating';
        this.save();

        const containerId = await this.startContainer(server);
        server.containerId = containerId;
        server.status = 'running';
        server.lastError = undefined;
        this.save();
        console.log(`[DockerServersService] Started container ${server.containerName} (${containerId.substring(0, 12)})`);
      } catch (err) {
        server.status = 'error';
        server.lastError = String(err);
        this.save();
        console.error(`[DockerServersService] Failed to start container for ${server.id}:`, err);
      }
    }

    return server;
  }

  /**
   * Update a server
   */
  update(serverId: string, updates: Partial<Pick<DockerServer, 'name'>>): DockerServer | undefined {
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
   * Delete a server and its container/volume
   */
  delete(serverId: string): boolean {
    const server = this.servers.get(serverId);
    if (!server) return false;

    // Don't allow deleting the last server
    if (this.servers.size <= 1) {
      console.warn('[DockerServersService] Cannot delete the last server');
      return false;
    }

    // Remove container and volume
    this.removeContainer(server.containerName, server.volumeName);

    this.servers.delete(serverId);
    this.save();
    console.log(`[DockerServersService] Deleted server: ${serverId}`);
    return true;
  }

  /**
   * Start a server's container
   */
  async start(serverId: string): Promise<DockerServer> {
    const server = this.servers.get(serverId);
    if (!server) {
      throw new Error('Server not found');
    }

    if (!this.isDockerAvailable()) {
      throw new Error('Docker is not available');
    }

    if (server.status === 'running') {
      return server;
    }

    try {
      server.status = 'creating';
      this.save();

      // Try to start existing container first
      try {
        execSync(`docker start ${server.containerName}`, { stdio: 'ignore' });
        server.status = 'running';
      } catch {
        // Container doesn't exist, create new one
        const containerId = await this.startContainer(server);
        server.containerId = containerId;
        server.status = 'running';
      }

      server.lastError = undefined;
      server.updatedAt = new Date().toISOString();
      this.save();
      console.log(`[DockerServersService] Started server ${serverId}`);
      return server;
    } catch (err) {
      server.status = 'error';
      server.lastError = String(err);
      this.save();
      throw err;
    }
  }

  /**
   * Stop a server's container
   */
  stop(serverId: string): DockerServer {
    const server = this.servers.get(serverId);
    if (!server) {
      throw new Error('Server not found');
    }

    this.stopContainer(server.containerName);
    server.status = 'stopped';
    server.updatedAt = new Date().toISOString();
    this.save();
    console.log(`[DockerServersService] Stopped server ${serverId}`);
    return server;
  }

  /**
   * Restart a server's container
   */
  async restart(serverId: string): Promise<DockerServer> {
    this.stop(serverId);
    return this.start(serverId);
  }

  /**
   * Get container logs
   */
  getLogs(serverId: string, tail: number = 100): string {
    const server = this.servers.get(serverId);
    if (!server) {
      throw new Error('Server not found');
    }

    try {
      return execSync(`docker logs --tail ${tail} ${server.containerName}`, {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err: any) {
      return err.stderr || err.message || 'Failed to get logs';
    }
  }

  /**
   * Get the server URL for a server
   */
  getServerUrl(serverId: string): string | null {
    const server = this.servers.get(serverId);
    if (!server) return null;
    return `http://localhost:${server.port}`;
  }

  /**
   * Check if Docker is available
   */
  checkDocker(): { available: boolean; error?: string } {
    try {
      execSync('docker info', { stdio: 'ignore' });
      return { available: true };
    } catch (err) {
      return {
        available: false,
        error: 'Docker is not running. Please start Docker Desktop or the Docker daemon.',
      };
    }
  }

  /**
   * Get the first/default server (useful for single-server mode)
   */
  getDefaultServer(): DockerServer {
    const servers = this.list();
    if (servers.length === 0) {
      // This shouldn't happen due to load() creating default, but just in case
      throw new Error('No servers exist');
    }
    return servers[0];
  }

  /**
   * Shutdown all containers (for graceful server shutdown)
   */
  async shutdown(): Promise<void> {
    console.log('[DockerServersService] Shutting down...');
    // Note: We don't stop containers on shutdown because they're meant to persist
    // The containers have --restart unless-stopped so they'll restart with Docker
  }
}
