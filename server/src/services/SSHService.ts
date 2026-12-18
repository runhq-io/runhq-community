/**
 * SSH Service
 *
 * Manages SSH connections and command execution for agents.
 * Uses the ssh2 library for programmatic SSH access.
 */

import type { ToolResult } from '@runhq/server-runtime';

// ============================================================================
// Types
// ============================================================================

export interface SSHCredential {
  password?: string;
  privateKey?: string;
  passphrase?: string;
}

export interface SSHConnection {
  host: string;
  username: string;
  port: number;
  client: any; // ssh2 Client
  connectedAt: number;
}

export interface SSHRunResult {
  output: string;
  stderr: string;
  exitCode: number;
}

export interface SSHServiceConfig {
  defaultTimeout?: number;
  credentialLookup?: (host: string, username: string) => Promise<SSHCredential | null>;
}

// ============================================================================
// SSH Service
// ============================================================================

export class SSHService {
  private connections = new Map<string, SSHConnection>();
  private config: SSHServiceConfig;
  private Client: any = null;

  constructor(config: SSHServiceConfig = {}) {
    this.config = {
      defaultTimeout: config.defaultTimeout ?? 30000,
      credentialLookup: config.credentialLookup,
    };
  }

  /**
   * Lazy load ssh2 module.
   */
  private async getSSH2Client(): Promise<any> {
    if (!this.Client) {
      const ssh2 = await import('ssh2');
      this.Client = ssh2.Client;
    }
    return this.Client;
  }

  /**
   * Connect to an SSH server.
   */
  async connect(
    agentId: string,
    host: string,
    username: string,
    port: number = 22
  ): Promise<ToolResult> {
    // Check if already connected
    const existing = this.connections.get(agentId);
    if (existing && existing.host === host && existing.username === username) {
      return {
        success: true,
        message: `Already connected to ${username}@${host}:${port}`,
      };
    }

    // Disconnect existing connection if different host
    if (existing) {
      await this.disconnect(agentId);
    }

    // Look up credentials
    let credential: SSHCredential | null = null;
    if (this.config.credentialLookup) {
      credential = await this.config.credentialLookup(host, username);
    }

    if (!credential) {
      return {
        success: false,
        needsCredentials: true,
        error: `No credentials found for ${username}@${host}. Provide credentials in the call args.`,
      };
    }

    try {
      const Client = await this.getSSH2Client();
      const client = new Client();

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          client.end();
          reject(new Error(`Connection timeout to ${host}:${port}`));
        }, this.config.defaultTimeout);

        client.on('ready', () => {
          clearTimeout(timeout);
          resolve();
        });

        client.on('error', (err: Error) => {
          clearTimeout(timeout);
          reject(err);
        });

        const connectConfig: any = {
          host,
          port,
          username,
          readyTimeout: this.config.defaultTimeout,
        };

        if (credential.privateKey) {
          connectConfig.privateKey = credential.privateKey;
          if (credential.passphrase) {
            connectConfig.passphrase = credential.passphrase;
          }
        } else if (credential.password) {
          connectConfig.password = credential.password;
        }

        client.connect(connectConfig);
      });

      this.connections.set(agentId, {
        host,
        username,
        port,
        client,
        connectedAt: Date.now(),
      });

      return {
        success: true,
        message: `Connected to ${username}@${host}:${port}`,
      };
    } catch (error) {
      return {
        success: false,
        error: `SSH connection failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * Run a command on the connected SSH server.
   */
  async run(
    agentId: string,
    command: string,
    timeout?: number
  ): Promise<SSHRunResult> {
    const connection = this.connections.get(agentId);
    if (!connection) {
      return {
        output: '',
        stderr: 'Not connected to SSH server. Call ssh_connect first.',
        exitCode: 1,
      };
    }

    const timeoutMs = timeout ?? this.config.defaultTimeout;

    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let exitCode = 0;
      let finished = false;

      const timer = setTimeout(() => {
        if (!finished) {
          finished = true;
          resolve({
            output: stdout,
            stderr: stderr + '\n(Command timed out)',
            exitCode: 124,
          });
        }
      }, timeoutMs);

      connection.client.exec(command, (err: Error | undefined, stream: any) => {
        if (err) {
          clearTimeout(timer);
          resolve({
            output: '',
            stderr: err.message,
            exitCode: 1,
          });
          return;
        }

        stream.on('close', (code: number) => {
          if (!finished) {
            finished = true;
            clearTimeout(timer);
            exitCode = code;
            resolve({
              output: stdout.trim(),
              stderr: stderr.trim(),
              exitCode,
            });
          }
        });

        stream.on('data', (data: Buffer) => {
          stdout += data.toString();
        });

        stream.stderr.on('data', (data: Buffer) => {
          stderr += data.toString();
        });
      });
    });
  }

  /**
   * Disconnect from the SSH server.
   */
  async disconnect(agentId: string): Promise<void> {
    const connection = this.connections.get(agentId);
    if (!connection) return;

    try {
      connection.client.end();
    } catch (error) {
      console.error(`[SSHService] Error disconnecting:`, error);
    }

    this.connections.delete(agentId);
    console.log(`[SSHService] Disconnected: ${agentId}`);
  }

  /**
   * Disconnect all connections.
   */
  async disconnectAll(): Promise<void> {
    const agentIds = Array.from(this.connections.keys());
    await Promise.all(agentIds.map(id => this.disconnect(id)));
  }

  /**
   * Check if connected.
   */
  isConnected(agentId: string): boolean {
    return this.connections.has(agentId);
  }

  /**
   * Get connection info.
   */
  getConnectionInfo(agentId: string): { host: string; username: string; port: number } | null {
    const connection = this.connections.get(agentId);
    if (!connection) return null;

    return {
      host: connection.host,
      username: connection.username,
      port: connection.port,
    };
  }

  /**
   * Get stats about active connections.
   */
  getStats(): { activeConnections: number; agentIds: string[] } {
    return {
      activeConnections: this.connections.size,
      agentIds: Array.from(this.connections.keys()),
    };
  }
}
