// server/src/services/secrets/vault/commandRunner.ts
/**
 * CommandRunner — the one seam through which the vault talks to OS key stores
 * (`/usr/bin/security`, `secret-tool`).
 *
 * Contract (asserted by tests against every key source):
 *   · argv is passed straight to execve — NEVER through a shell, so no quoting,
 *     globbing or `$(…)` expansion can happen on anything we pass.
 *   · secret material travels on STDIN, never on argv (argv is world-readable
 *     via `ps` / `/proc/<pid>/cmdline` to every local user).
 *   · every call has a hard timeout: a missing D-Bus session or a locked
 *     keychain waiting on a GUI prompt must not hang boot.
 */
import { spawn } from 'node:child_process';

export interface CommandResult {
  /** Process exit code; null when it never started, timed out, or died on a signal. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Set when the process did not run to completion on its own. */
  failure?: 'not-found' | 'timeout' | 'spawn-error';
}

export interface CommandOptions {
  /** Written to the child's stdin, which is then closed. */
  input?: string;
  timeoutMs: number;
}

export type CommandRunner = (file: string, args: readonly string[], opts: CommandOptions) => Promise<CommandResult>;

/** Cap on captured output — key stores answer in bytes, not megabytes. */
const MAX_OUTPUT_BYTES = 64 * 1024;

/**
 * The production runner: `spawn` with `shell: false` and an explicit environment
 * (the composition root's env — e.g. `DBUS_SESSION_BUS_ADDRESS` for libsecret).
 */
export function createSpawnCommandRunner(env: NodeJS.ProcessEnv): CommandRunner {
  return (file, args, opts) => new Promise<CommandResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (r: CommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };

    const child = spawn(file, [...args], { shell: false, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ exitCode: null, stdout, stderr, failure: 'timeout' });
    }, opts.timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => { if (stdout.length < MAX_OUTPUT_BYTES) stdout += d; });
    child.stderr.on('data', (d: string) => { if (stderr.length < MAX_OUTPUT_BYTES) stderr += d; });
    // A child that exits before reading stdin raises EPIPE on the pipe; the exit
    // code (handled below) is the real answer, so the pipe error carries nothing.
    child.stdin.on('error', () => {});
    child.on('error', (err: NodeJS.ErrnoException) => {
      finish({ exitCode: null, stdout, stderr: stderr || err.message, failure: err.code === 'ENOENT' ? 'not-found' : 'spawn-error' });
    });
    child.on('close', (code) => finish({ exitCode: code, stdout, stderr }));

    child.stdin.end(opts.input ?? '');
  });
}
