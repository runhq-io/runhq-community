/**
 * MCP Client Manager
 *
 * Spawns MCP server subprocesses, discovers tools, and bridges tool calls
 * between peonbot's tool loop and MCP servers.
 *
 * Env: Non-sensitive env vars come from MCPServerConfig.env. Server-scoped
 * Secret Variables (from ServerSecretsService) are injected into every spawned
 * MCP server's env, read fresh from the server `.env` at spawn time.
 *
 * Tool naming convention: mcp__{serverName}__{toolName}
 * This prevents collisions with built-in tools.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Tool } from '@runhq/server-runtime';
import type { ServerSecretsService } from './secrets/ServerSecretsService.js';
import type { MCPServerConfig } from '@runhq/server-protocol';
import { getSafeProcessEnv, isLoaderEnvName, loaderEnvNames } from '../utils/safeEnv.js';
import { asWorkload } from './workloadPriority.js';
import { toolPrincipal } from './principals/Principal.js';
import { currentIsolation } from './principals/isolationRegistry.js';

interface MCPConnection {
  client: Client;
  transport: StdioClientTransport;
  tools: Tool[];
}

export interface MCPClientManagerDeps {
  serverSecretsService: ServerSecretsService;
}

export class MCPClientManager {
  /** agentId -> Map<serverName, MCPConnection> */
  private connections = new Map<string, Map<string, MCPConnection>>();

  constructor(private deps: MCPClientManagerDeps) {}

  /**
   * Ensure MCP servers are running for an agent.
   * Resolves credentials, starts servers, returns all MCP tools.
   */
  async ensureServers(agentId: string, mcpServers: Record<string, MCPServerConfig>): Promise<Tool[]> {
    let agentConns = this.connections.get(agentId);
    if (!agentConns) {
      agentConns = new Map();
      this.connections.set(agentId, agentConns);
    }

    const allTools: Tool[] = [];
    for (const [name, config] of Object.entries(mcpServers)) {
      // Reuse existing connection
      let conn = agentConns.get(name);
      if (conn) {
        allTools.push(...conn.tools);
        continue;
      }

      try {
        conn = await this.spawnServer(agentId, name, config);
        agentConns.set(name, conn);
        allTools.push(...conn.tools);
        console.log(`[MCPClientManager] Connected to ${name} for ${agentId} (${conn.tools.length} tools)`);
      } catch (err) {
        console.error(`[MCPClientManager] Failed to connect to ${name} for ${agentId}:`, err);
      }
    }
    return allTools;
  }

  /**
   * Build the env for a spawned MCP server: safe subset of process.env +
   * config.env + server Secret Variables.
   *
   * Whitelist approach: only pass vars MCP servers legitimately need. The
   * process-env whitelist excludes server infra secrets (SERVER_TOKEN,
   * FLY_API_TOKEN, TUNNEL_TOKEN, etc.) — only the operator-defined server
   * Secret Variables are injected into every spawned MCP server's env.
   */
  buildSpawnEnv(config: MCPServerConfig): Record<string, string> {
    // A server configured to preload code (LD_PRELOAD, GCONV_PATH, …) is refused: no MCP server needs it, and it is
    // how a configured env would reach a privileged process's dynamic loader.
    const refused = loaderEnvNames(config.env ?? {});
    if (refused.length > 0) {
      throw new Error(`This MCP server's environment sets ${refused.join(', ')}, which makes programs load code from a path; remove it from the server's configuration.`);
    }
    const safeEnv = getSafeProcessEnv();
    const env: Record<string, string> = { ...safeEnv, ...config.env };

    if (this.deps.serverSecretsService) {
      // Workspace secrets named like a loader variable are never handed over (one bad secret must not stop every server).
      for (const [k, v] of Object.entries(this.deps.serverSecretsService.asEnv())) {
        if (!isLoaderEnvName(k)) env[k] = v;
      }
    }

    return env;
  }

  /**
   * How an MCP server is spawned: its command, args and env. When Isolate jobs is on, routed through a `tool`
   * principal (an account of its own, in no shared group) so the operator-/user-configured command never runs as
   * root alongside private browser jobs — a root MCP server would read any job's tokens and files.
   * Off, exactly as before.
   */
  resolveSpawn(agentId: string, name: string, config: MCPServerConfig): { command: string; args: string[]; env: Record<string, string> } {
    const env = this.buildSpawnEnv(config);
    const args = config.args || [];
    const isolation = currentIsolation();
    if (isolation?.active()) {
      const launch = asWorkload(config.command, args, env, { principal: toolPrincipal('mcp', agentId, name) });
      return { command: launch.command, args: launch.args, env: launch.env };
    }
    return { command: config.command, args, env };
  }

  private async spawnServer(agentId: string, name: string, config: MCPServerConfig): Promise<MCPConnection> {
    const transport = new StdioClientTransport(this.resolveSpawn(agentId, name, config));

    const client = new Client({ name: 'runhq-agent', version: '1.0.0' });
    await client.connect(transport);

    const { tools: mcpTools } = await client.listTools();
    const tools = mcpTools.map(t => this.convertMCPToolToAnthropicTool(name, t));
    return { client, transport, tools };
  }

  /** Convert MCP tool schema to Anthropic tool format (used by peonbot) */
  convertMCPToolToAnthropicTool(
    serverName: string,
    mcpTool: { name: string; description?: string; inputSchema?: any },
  ): Tool {
    return {
      name: `mcp__${serverName}__${mcpTool.name}`,
      description: `${mcpTool.description || mcpTool.name} [MCP: ${serverName}]`,
      input_schema: {
        type: 'object',
        properties: mcpTool.inputSchema?.properties ?? {},
        required: mcpTool.inputSchema?.required,
      },
    };
  }

  /** Check if a tool call is an MCP tool */
  isMCPToolCall(toolName: string): boolean {
    return toolName.startsWith('mcp__');
  }

  /** Parse an MCP tool name into server name and original tool name */
  parseMCPToolName(toolName: string): { serverName: string; toolName: string } | null {
    if (!toolName.startsWith('mcp__')) return null;
    const rest = toolName.slice(5); // remove "mcp__"
    const idx = rest.indexOf('__');
    if (idx === -1) return null;
    return { serverName: rest.slice(0, idx), toolName: rest.slice(idx + 2) };
  }

  /** Execute an MCP tool call and return the result as a string */
  async executeTool(agentId: string, toolName: string, input: Record<string, unknown>): Promise<string> {
    const parsed = this.parseMCPToolName(toolName);
    if (!parsed) throw new Error(`Invalid MCP tool name: ${toolName}`);

    const conn = this.connections.get(agentId)?.get(parsed.serverName);
    if (!conn) throw new Error(`MCP server "${parsed.serverName}" not connected for ${agentId}`);

    const result = await conn.client.callTool({ name: parsed.toolName, arguments: input });

    if (Array.isArray(result.content)) {
      return result.content
        .map(c => (c as any).type === 'text' ? (c as any).text : JSON.stringify(c))
        .join('\n');
    }
    return typeof result.content === 'string' ? result.content : JSON.stringify(result.content);
  }

  /** Shut down all MCP connections for an agent */
  async closeAgent(agentId: string): Promise<void> {
    const conns = this.connections.get(agentId);
    if (!conns) return;
    for (const [name, conn] of conns) {
      try {
        await conn.client.close();
        console.log(`[MCPClientManager] Closed ${name} for ${agentId}`);
      } catch (err) {
        console.error(`[MCPClientManager] Error closing ${name} for ${agentId}:`, err);
      }
    }
    this.connections.delete(agentId);
  }

  /** Shut down all connections */
  async closeAll(): Promise<void> {
    for (const agentId of this.connections.keys()) {
      await this.closeAgent(agentId);
    }
  }
}
