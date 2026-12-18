import { spawn, ChildProcess } from 'child_process';
import path from 'path';
import fs from 'fs/promises';
import type { AgentMCPConfig, MCPServerConfig } from '@runhq/server-protocol';
import { getSafeProcessEnv } from '../utils/safeEnv.js';
import { asWorkload } from './workloadPriority.js';
import { toolPrincipal } from './principals/Principal.js';
import { currentIsolation } from './principals/isolationRegistry.js';

interface OpenClawInstance {
  process: ChildProcess;
  port: number;
  agentId: string;
  status: 'starting' | 'running' | 'stopped' | 'error';
  startedAt: Date;
}

/**
 * MCP configuration file format for OpenClaw
 */
interface MCPConfigFile {
  mcpServers: Record<string, {
    command: string;
    args?: string[];
    env?: Record<string, string>;
  }>;
}

interface OpenClawManagerConfig {
  dataDir: string; // Base directory for agent data
  basePort: number; // Starting port for Gateway allocation
  maxAgents: number; // Maximum concurrent OpenClaw agents
  openclawBinary?: string; // Path to openclaw binary (defaults to 'openclaw')
  /** MCP servers an agent gets when its config names none — the edition's (ServerEdition.openClawDefaultMcpServers). */
  defaultMcpServers?: Readonly<Record<string, MCPServerConfig>>;
}

const DEFAULT_CONFIG: OpenClawManagerConfig = {
  dataDir: './data/sessions',
  basePort: 18789,
  maxAgents: 100,
  openclawBinary: 'npx',  // Use npx to run openclaw
};

export class OpenClawManager {
  private instances = new Map<string, OpenClawInstance>();
  private portPool: number[] = [];
  private config: OpenClawManagerConfig;

  constructor(config: Partial<OpenClawManagerConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };

    // Initialize port pool
    for (let i = 0; i < this.config.maxAgents; i++) {
      this.portPool.push(this.config.basePort + i);
    }
  }

  private allocatePort(): number {
    const port = this.portPool.shift();
    if (!port) {
      throw new Error('No available ports. Maximum agent limit reached.');
    }
    return port;
  }

  private releasePort(port: number): void {
    if (!this.portPool.includes(port)) {
      this.portPool.push(port);
      this.portPool.sort((a, b) => a - b);
    }
  }

  /**
   * Get the data directory for an agent
   */
  getAgentDataDir(agentId: string): string {
    return path.join(this.config.dataDir, agentId);
  }

  /**
   * Write MCP configuration file for an agent
   */
  async writeMCPConfig(agentId: string, mcpConfig?: AgentMCPConfig): Promise<void> {
    const dataDir = this.getAgentDataDir(agentId);
    const configPath = path.join(dataDir, 'mcp.json');

    // The agent's own servers, else the edition's defaults (none in Community).
    const servers = mcpConfig?.servers ?? this.config.defaultMcpServers ?? {};

    // Filter to enabled servers and build config file
    const mcpFile: MCPConfigFile = {
      mcpServers: {},
    };

    for (const [name, config] of Object.entries(servers)) {
      if (config.enabled !== false) {
        mcpFile.mcpServers[name] = {
          command: config.command,
          args: config.args,
          env: config.env,
        };
      }
    }

    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(configPath, JSON.stringify(mcpFile, null, 2));
    console.log(`[OpenClaw:${agentId}] Wrote MCP config with ${Object.keys(mcpFile.mcpServers).length} servers`);
  }

  /**
   * Spawn a new OpenClaw Gateway for an agent
   */
  async spawnAgent(agentId: string, mcpConfig?: AgentMCPConfig): Promise<{ port: number; pid: number }> {
    // Check if already running
    const existing = this.instances.get(agentId);
    if (existing && existing.status === 'running') {
      return { port: existing.port, pid: existing.process.pid! };
    }

    // Pre-flight check: ANTHROPIC_API_KEY is required for OpenClaw Gateway
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new Error('ANTHROPIC_API_KEY environment variable is required for OpenClaw agents. Please configure this in your server environment.');
    }

    const port = this.allocatePort();
    const dataDir = this.getAgentDataDir(agentId);

    // Create data directory if not exists
    await fs.mkdir(dataDir, { recursive: true });

    // Write MCP configuration
    await this.writeMCPConfig(agentId, mcpConfig);

    // Spawn Gateway process
    // Set OPENCLAW_STATE_DIR to ensure sessions persist to our data directory
    // Handle both npx (needs 'openclaw' as first arg) and direct binary (no prefix needed)
    const isNpx = this.config.openclawBinary === 'npx';
    const args = isNpx
      ? ['openclaw', 'gateway', '--port', String(port), '--data-dir', dataDir]
      : ['gateway', '--port', String(port), '--data-dir', dataDir];
    // Whitelist safe env vars — OpenClaw is third-party code and must not
    // receive server secrets (SERVER_TOKEN, FLY_API_TOKEN, TUNNEL_TOKEN, etc.).
    // ANTHROPIC_API_KEY is explicitly passed since OpenClaw needs it to function.
    const safeEnv = getSafeProcessEnv();
    const spawnEnv: Record<string, string> = {
      ...safeEnv,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || '',
      OPENCLAW_STATE_DIR: dataDir,
    };
    // The gateway is third-party code fetched by npx. When Isolate jobs is on it must not run as root beside private
    // browser jobs (it would read their tokens and files): route it through a `tool` principal — an account of its
    // own, in no shared group. Off, exactly as before.
    const isolation = currentIsolation();
    const launch = isolation?.active()
      ? asWorkload(this.config.openclawBinary!, args, spawnEnv, {
          principal: toolPrincipal('openclaw', agentId),
          // The one server secret the gateway needs, by name; the isolation strips every other.
          passSecrets: ['ANTHROPIC_API_KEY'],
        })
      : { command: this.config.openclawBinary!, args, env: spawnEnv };
    const proc = spawn(launch.command, launch.args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
      env: launch.env,
    });

    const instance: OpenClawInstance = {
      process: proc,
      port,
      agentId,
      status: 'starting',
      startedAt: new Date(),
    };

    this.instances.set(agentId, instance);

    // Handle process output
    proc.stdout?.on('data', (data) => {
      const output = data.toString();
      console.log(`[OpenClaw:${agentId}] ${output}`);

      // Detect when Gateway is ready
      if (output.includes('Gateway ready') || output.includes('listening')) {
        instance.status = 'running';
      }
    });

    // Collect stderr for error reporting
    let stderrOutput = '';
    proc.stderr?.on('data', (data) => {
      const output = data.toString();
      stderrOutput += output;
      console.error(`[OpenClaw:${agentId}] ERROR: ${output}`);
    });

    // Track if process exited early (before becoming healthy)
    let exitedEarly = false;
    let exitCode: number | null = null;

    proc.on('error', (err) => {
      console.error(`[OpenClaw:${agentId}] Process error:`, err);
      instance.status = 'error';
      exitedEarly = true;
    });

    proc.on('exit', (code) => {
      console.log(`[OpenClaw:${agentId}] Gateway exited with code ${code}`);
      instance.status = 'stopped';
      exitCode = code;
      exitedEarly = true;
      this.releasePort(port);
    });

    // Wait for Gateway to be ready (with early exit detection)
    try {
      await this.waitForHealthy(port, 30000, () => exitedEarly); // 30 second timeout
      instance.status = 'running';
    } catch (err) {
      // Clean up the instance since it failed to start
      this.instances.delete(agentId);
      this.releasePort(port);

      // Try to kill the process if it's still running
      if (!proc.killed) {
        proc.kill('SIGKILL');
      }

      // Provide a helpful error message
      if (exitedEarly) {
        const errorDetails = stderrOutput.trim() || `Process exited with code ${exitCode}`;
        throw new Error(`OpenClaw Gateway failed to start: ${errorDetails}`);
      }
      throw err;
    }

    return { port, pid: proc.pid! };
  }

  /**
   * Stop an OpenClaw Gateway
   */
  async stopAgent(agentId: string): Promise<void> {
    const instance = this.instances.get(agentId);
    if (!instance) {
      return; // Not running
    }

    // Kill the process
    instance.process.kill('SIGTERM');

    // Wait a bit for graceful shutdown
    await new Promise((resolve) => setTimeout(resolve, 1000));

    // Force kill if still running
    if (!instance.process.killed) {
      instance.process.kill('SIGKILL');
    }

    this.releasePort(instance.port);
    this.instances.delete(agentId);
  }

  /**
   * Get the Control UI URL for an agent
   */
  getControlUIUrl(agentId: string): string | null {
    const instance = this.instances.get(agentId);
    if (!instance) {
      return null;
    }
    return `http://localhost:${instance.port}`;
  }

  /**
   * Check if a Gateway is healthy
   */
  async isHealthy(port: number): Promise<boolean> {
    try {
      const response = await fetch(`http://localhost:${port}/health`, {
        signal: AbortSignal.timeout(2000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /**
   * Wait for a Gateway to become healthy
   * @param port - Port to check
   * @param timeoutMs - Timeout in milliseconds (default 30 seconds)
   * @param shouldAbort - Optional callback that returns true if we should abort early
   */
  private async waitForHealthy(port: number, timeoutMs = 30000, shouldAbort?: () => boolean): Promise<void> {
    const startTime = Date.now();

    while (Date.now() - startTime < timeoutMs) {
      // Check if we should abort early (e.g., process exited)
      if (shouldAbort?.()) {
        throw new Error('Gateway process terminated before becoming healthy');
      }
      if (await this.isHealthy(port)) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    throw new Error(`Gateway on port ${port} failed to become healthy within ${timeoutMs}ms`);
  }

  /**
   * Get the status of an agent's Gateway
   */
  getStatus(agentId: string): 'running' | 'stopped' | 'error' | 'unknown' {
    const instance = this.instances.get(agentId);
    if (!instance) {
      return 'stopped';
    }
    if (instance.status === 'starting' || instance.status === 'running') {
      return 'running';
    }
    return instance.status;
  }

  /**
   * Get info about a running agent
   */
  getAgentInfo(agentId: string): { port: number; pid: number; status: string } | null {
    const instance = this.instances.get(agentId);
    if (!instance) {
      return null;
    }
    return {
      port: instance.port,
      pid: instance.process.pid!,
      status: instance.status,
    };
  }

  /**
   * Delete agent data directory
   */
  async deleteAgentData(agentId: string): Promise<void> {
    // Make sure agent is stopped first
    await this.stopAgent(agentId);

    const dataDir = this.getAgentDataDir(agentId);
    try {
      await fs.rm(dataDir, { recursive: true, force: true });
    } catch (err) {
      console.error(`[OpenClaw:${agentId}] Failed to delete data directory:`, err);
    }
  }

  /**
   * Shutdown all running Gateways
   */
  async shutdown(): Promise<void> {
    const stopPromises = Array.from(this.instances.keys()).map((agentId) => this.stopAgent(agentId));
    await Promise.all(stopPromises);
  }
}

// Singleton instance
let instance: OpenClawManager | null = null;

export function getOpenClawManager(config?: Partial<OpenClawManagerConfig>): OpenClawManager {
  if (!instance) {
    instance = new OpenClawManager(config);
  }
  return instance;
}
