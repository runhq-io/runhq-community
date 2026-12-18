/**
 * CodexAppServer — one `codex app-server` process, connected.
 *
 * The process half of the chat driver: spawn the CLI's JSON-RPC server on
 * stdio, do the `initialize` / `initialized` handshake, refuse a CLI too old
 * to speak what the driver uses, and from then on be a typed connection —
 * requests out, notifications and server requests in — until it exits.
 *
 * Lifecycle, said once:
 * - `start` resolves only after the handshake; a process that dies or fails
 *   it first rejects with the reason (its stderr tail, the spawn error).
 * - `exit` is emitted exactly once, however the process went (asked to stop,
 *   crashed, could not be spawned), after every waiting request was rejected.
 * - `stop` closes stdin — the server exits on EOF (measured on 0.174.0: code
 *   0 within a second) — and escalates to SIGTERM, then SIGKILL, for one that
 *   does not. It resolves when the process is gone, so a caller can hand the
 *   thread to another writer without overlapping two.
 */
import { spawn as nodeSpawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { asWorkload } from '../../workloadPriority.js';
import { CodexRpcClient, type CodexRpcId } from './CodexRpcClient.js';
import { MIN_CODEX_APP_SERVER_VERSION, codexVersionFromUserAgent, compareCodexVersions } from './protocol.js';

/** The slice of a child process the connection needs — so tests hand it a fake. */
export interface CodexAppServerChild {
  pid?: number;
  stdin: { write(chunk: string): unknown; end(): unknown; on?(event: 'error', cb: (err: Error) => void): unknown } | null;
  stdout: { on(event: 'data', cb: (chunk: Buffer | string) => void): unknown } | null;
  stderr: { on(event: 'data', cb: (chunk: Buffer | string) => void): unknown } | null;
  on(event: 'exit', cb: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: 'error', cb: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export type CodexAppServerSpawn = (command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => CodexAppServerChild;

export const defaultCodexAppServerSpawn: CodexAppServerSpawn = (command, args, options) => {
  const launch = asWorkload(command, args, options.env, { cwd: options.cwd });
  return nodeSpawn(launch.command, launch.args, { cwd: options.cwd, env: launch.env, stdio: ['pipe', 'pipe', 'pipe'] }) as unknown as CodexAppServerChild;
};

export interface CodexAppServerExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** The last of what the process wrote to stderr. */
  stderr: string;
  /** True when `stop` asked for it. */
  requested: boolean;
  /** Set when the process could not be run at all. */
  error: Error | null;
}

export interface CodexAppServerOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  spawn?: CodexAppServerSpawn;
  /** How long the handshake may take. */
  startTimeoutMs?: number;
  /** How long a stopping process gets per escalation step (EOF → SIGTERM → SIGKILL). */
  stopGraceMs?: number;
  /** The client's own version, for the server's logs. */
  clientVersion?: string;
}

/** A CLI older than the protocol this driver speaks. */
export class CodexTooOldError extends Error {
  constructor(readonly installed: string | null) {
    super(
      installed
        ? `Codex ${installed} is too old for the chat, which needs ${MIN_CODEX_APP_SERVER_VERSION} or newer. Update it: npm install -g @openai/codex@latest`
        : `This Codex did not say its version; the chat needs ${MIN_CODEX_APP_SERVER_VERSION} or newer. Update it: npm install -g @openai/codex@latest`,
    );
    this.name = 'CodexTooOldError';
  }
}

const DEFAULT_START_TIMEOUT_MS = 30_000;
const DEFAULT_STOP_GRACE_MS = 3_000;
const STDERR_TAIL_CHARS = 2_000;

export type CodexServerRequestHandler = (method: string, params: unknown, id: CodexRpcId) => unknown | Promise<unknown>;

export interface CodexAppServer {
  on(event: 'notification', cb: (method: string, params: unknown) => void): this;
  on(event: 'exit', cb: (exit: CodexAppServerExit) => void): this;
}

export class CodexAppServer extends EventEmitter {
  /** The CLI's version, as `initialize` reported it. */
  version = '';
  private readonly rpc: CodexRpcClient;
  private stderrTail = '';
  private exited: CodexAppServerExit | null = null;
  private stopping: Promise<void> | null = null;
  private requestHandler: CodexServerRequestHandler | null = null;
  private readonly stopGraceMs: number;

  private constructor(private readonly child: CodexAppServerChild, stopGraceMs: number) {
    super();
    this.stopGraceMs = stopGraceMs;
    this.rpc = new CodexRpcClient(
      (line) => {
        if (!child.stdin) throw new Error('codex has no stdin');
        child.stdin.write(line + '\n');
      },
      {
        onNotification: (method, params) => this.emit('notification', method, params),
        onRequest: (method, params, id) => {
          if (!this.requestHandler) throw new Error(`nothing here answers \`${method}\``);
          return this.requestHandler(method, params, id);
        },
        // Anything on stdout that is not the protocol is the CLI talking out of turn; kept for the diagnostic.
        onStray: (line) => this.noteStderr(line + '\n'),
      },
    );
    let carry = '';
    child.stdout?.on('data', (chunk) => {
      const lines = (carry + chunk.toString()).split('\n');
      carry = lines.pop() ?? '';
      for (const line of lines) this.rpc.receive(line);
    });
    child.stderr?.on('data', (chunk) => this.noteStderr(chunk.toString()));
    // A process that dies mid-write makes the next write EPIPE; the exit below reports it.
    child.stdin?.on?.('error', () => undefined);
    child.on('exit', (code, signal) => this.finish({ code, signal, error: null }));
    child.on('error', (err) => this.finish({ code: null, signal: null, error: err }));
  }

  /** Spawn, shake hands, check the version. Rejects — with the process gone — when any of that fails. */
  static async start(options: CodexAppServerOptions): Promise<CodexAppServer> {
    const spawn = options.spawn ?? defaultCodexAppServerSpawn;
    const child = spawn(options.command, options.args, { cwd: options.cwd, env: options.env });
    const server = new CodexAppServer(child, options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS);
    try {
      const hello = await server.rpc.request<{ userAgent?: unknown }>(
        'initialize',
        {
          clientInfo: { name: 'runhq', title: 'RunHQ', version: options.clientVersion ?? '0.0.0' },
          // Experimental: questions (`item/tool/requestUserInput`), background terminals and plan mode are behind it.
          capabilities: { experimentalApi: true, requestAttestation: false },
        },
        { timeoutMs: options.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS },
      );
      const version = codexVersionFromUserAgent(hello?.userAgent);
      if (!version || compareCodexVersions(version, MIN_CODEX_APP_SERVER_VERSION) < 0) throw new CodexTooOldError(version);
      server.version = version;
      server.rpc.notify('initialized');
      return server;
    } catch (err) {
      const exit = server.exited;
      await server.stop();
      // A process that died before answering says why on stderr, not in the rejected request.
      if (exit && !(err instanceof CodexTooOldError)) throw new Error(describeCodexExit(exit));
      throw err;
    }
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get running(): boolean {
    return this.exited === null;
  }

  /** Who answers the server's requests (approvals, questions). One handler; set before the first turn. */
  setRequestHandler(handler: CodexServerRequestHandler): void {
    this.requestHandler = handler;
  }

  request<T = unknown>(method: string, params?: unknown, opts?: { timeoutMs?: number }): Promise<T> {
    return this.rpc.request<T>(method, params, opts);
  }

  /** Ask the process to go, and wait until it has. Safe to call twice, and after it already went. */
  stop(): Promise<void> {
    if (this.exited) return Promise.resolve();
    this.stopping ??= new Promise<void>((resolve) => {
      const timers: NodeJS.Timeout[] = [];
      this.once('exit', () => {
        for (const t of timers) clearTimeout(t);
        resolve();
      });
      try { this.child.stdin?.end(); } catch { /* already closed */ }
      timers.push(setTimeout(() => { try { this.child.kill('SIGTERM'); } catch { /* gone */ } }, this.stopGraceMs));
      timers.push(setTimeout(() => { try { this.child.kill('SIGKILL'); } catch { /* gone */ } }, this.stopGraceMs * 2));
    });
    return this.stopping;
  }

  private noteStderr(text: string): void {
    this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL_CHARS);
  }

  private finish(how: { code: number | null; signal: NodeJS.Signals | null; error: Error | null }): void {
    if (this.exited) return;
    this.exited = { ...how, stderr: this.stderrTail.trim(), requested: this.stopping !== null };
    this.rpc.close(new Error(describeCodexExit(this.exited)));
    this.emit('exit', this.exited);
  }
}

/** Why the process is gone, in one line a person can act on. */
export function describeCodexExit(exit: Pick<CodexAppServerExit, 'code' | 'signal' | 'stderr' | 'error'>): string {
  if (exit.error) return `Could not run codex: ${exit.error.message}`;
  const how = exit.signal ? `was killed (${exit.signal})` : `exited (${exit.code})`;
  // The CLI logs with ANSI colour even to a pipe; the last line is the one that says why.
  const last = exit.stderr.replace(/\u001b\[[0-9;]*m/g, '').split('\n').map((l) => l.trim()).filter(Boolean).pop();
  return last ? `codex ${how}: ${last}` : `codex ${how}`;
}
