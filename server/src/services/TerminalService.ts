/**
 * Terminal Service
 *
 * Executes shell commands for agents.
 * Provides safe command execution with timeouts and output capture.
 */

import { spawn } from 'child_process';
import { cwdForJob } from './principals/isolationRegistry.js';
import { jobPrincipal } from './principals/Principal.js';
import { stripServerSecrets } from '../utils/safeEnv.js';
import { asWorkload } from './workloadPriority.js';

export interface TerminalResult {
  output: string;
  exitCode: number;
}

export interface TerminalServiceConfig {
  defaultTimeout?: number;
  maxOutputLength?: number;
  shell?: string;
}

export class TerminalService {
  private config: Required<TerminalServiceConfig>;

  constructor(config: TerminalServiceConfig = {}) {
    this.config = {
      defaultTimeout: config.defaultTimeout ?? 30000,
      maxOutputLength: config.maxOutputLength ?? 1024 * 1024, // 1MB
      shell: config.shell ?? (process.platform === 'win32' ? 'powershell.exe' : '/bin/bash'),
    };
  }

  /**
   * Run a shell command and return the output.
   */
  /**
   * `jobId`: the job this command runs for (an agent's terminal_run). It runs AS THAT JOB, in the job's own tree when
   * it is a private browser job — never as the shared service account, which a private
   * job's work must not reach. Without one, the service account (work for no job).
   */
  async run(command: string, timeout?: number, opts: { jobId?: string | null; cwd?: string } = {}): Promise<TerminalResult> {
    const timeoutMs = timeout ?? this.config.defaultTimeout;

    return new Promise((resolve, reject) => {
      const isWindows = process.platform === 'win32';

      // Use appropriate shell arguments
      const shellArgs = isWindows
        ? ['-NoProfile', '-NonInteractive', '-Command', command]
        : ['-c', command];

      const env: NodeJS.ProcessEnv = { ...stripServerSecrets() };
      if (opts.jobId) env.RUNHQ_JOB_ID = opts.jobId;
      else delete env.RUNHQ_JOB_ID;
      const cwd = cwdForJob(opts.jobId, opts.cwd);
      const launch = asWorkload(this.config.shell, shellArgs, env, { ...(opts.jobId ? { principal: jobPrincipal(opts.jobId) } : {}), cwd });
      const proc = spawn(launch.command, launch.args, {
        ...(cwd ? { cwd } : {}),
        env: launch.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      let killed = false;

      // Handle timeout
      const timer = setTimeout(() => {
        killed = true;
        proc.kill('SIGTERM');
        setTimeout(() => {
          if (!proc.killed) {
            proc.kill('SIGKILL');
          }
        }, 1000);
      }, timeoutMs);

      // Capture stdout
      proc.stdout?.on('data', (data: Buffer) => {
        const chunk = data.toString();
        if (stdout.length + chunk.length <= this.config.maxOutputLength) {
          stdout += chunk;
        } else {
          stdout += chunk.substring(0, this.config.maxOutputLength - stdout.length);
          stdout += '\n... (output truncated)';
        }
      });

      // Capture stderr
      proc.stderr?.on('data', (data: Buffer) => {
        const chunk = data.toString();
        if (stderr.length + chunk.length <= this.config.maxOutputLength) {
          stderr += chunk;
        }
      });

      // Handle completion
      proc.on('close', (code: number | null) => {
        clearTimeout(timer);

        if (killed) {
          resolve({
            output: stdout + (stderr ? `\nSTDERR: ${stderr}` : '') + `\n(Command timed out after ${timeoutMs}ms)`,
            exitCode: 124, // Standard timeout exit code
          });
          return;
        }

        const output = stdout + (stderr && code !== 0 ? `\nSTDERR: ${stderr}` : '');
        resolve({
          output: output.trim(),
          exitCode: code ?? 0,
        });
      });

      // Handle errors
      proc.on('error', (err: Error) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  /**
   * Check if a command exists.
   */
  async commandExists(cmd: string): Promise<boolean> {
    try {
      const isWindows = process.platform === 'win32';
      const checkCmd = isWindows ? `where ${cmd}` : `which ${cmd}`;
      const result = await this.run(checkCmd, 5000);
      return result.exitCode === 0;
    } catch {
      return false;
    }
  }

  /**
   * Get the current working directory.
   */
  async getCwd(): Promise<string> {
    const isWindows = process.platform === 'win32';
    const cmd = isWindows ? 'cd' : 'pwd';
    const result = await this.run(cmd, 5000);
    return result.output.trim();
  }
}
