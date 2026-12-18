/**
 * A scripted `codex app-server` for tests: a child process that is really an
 * object speaking the protocol's wire format, so the code under test runs its
 * real framing, handshake and lifecycle against it.
 *
 * By default it shakes hands as a current CLI and answers nothing else: a test
 * says what each method returns (`on`), pushes notifications and server
 * requests when it chooses (`notify`, `ask`), and ends the process (`exit`).
 */
import type { CodexAppServerChild, CodexAppServerSpawn } from './CodexAppServer.js';

export interface FakeAppServerCall {
  method: string;
  params: any;
}

type Responder = (params: any, fake: FakeAppServer) => unknown | Promise<unknown>;

export class FakeRpcFailure extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

export class FakeAppServer implements CodexAppServerChild {
  pid = 4242;
  /** Every request and notification the client sent, in order. */
  readonly calls: FakeAppServerCall[] = [];
  /** The client's answers to this server's requests, by request id. */
  readonly answers = new Map<number, { result?: any; error?: any }>();
  readonly signals: Array<NodeJS.Signals | number | undefined> = [];
  stdinEnded = false;
  exited = false;
  /** Exit when stdin closes, as the real server does. Off: a process that ignores EOF. */
  exitOnEof = true;
  private readonly responders = new Map<string, Responder>();
  private stdoutCb: ((chunk: string) => void) | null = null;
  private stderrCb: ((chunk: string) => void) | null = null;
  private exitCb: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null;
  private errorCb: ((err: Error) => void) | null = null;
  private nextRequestId = 0;
  private answerWaiters = new Map<number, (answer: { result?: any; error?: any }) => void>();

  constructor(readonly spawnedWith: { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }, version = '0.174.0') {
    this.on_('initialize', () => ({ userAgent: `runhq/${version} (Debian 12.0.0; x86_64) linux (runhq; 0.0.0)`, codexHome: '/root/.codex' }));
  }

  private on_(method: string, responder: Responder): void {
    this.responders.set(method, responder);
  }

  /** What `method` answers with. Throw a {@link FakeRpcFailure} for a JSON-RPC error. */
  respond(method: string, responder: Responder): this {
    this.responders.set(method, responder);
    return this;
  }

  callsTo(method: string): any[] {
    return this.calls.filter((c) => c.method === method).map((c) => c.params);
  }

  notify(method: string, params: unknown): void {
    this.emitLine({ method, params });
  }

  /** A server → client request; resolves with the client's answer. */
  ask(method: string, params: unknown): Promise<{ result?: any; error?: any }> {
    const id = this.nextRequestId++;
    const answered = new Promise<{ result?: any; error?: any }>((resolve) => this.answerWaiters.set(id, resolve));
    this.emitLine({ id, method, params });
    return answered;
  }

  stderrWrite(text: string): void {
    this.stderrCb?.(text);
  }

  exit(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCb?.(code, signal);
  }

  fail(err: Error): void {
    if (this.exited) return;
    this.exited = true;
    this.errorCb?.(err);
  }

  // --- the child-process surface -----------------------------------------

  stdin = {
    write: (chunk: string): boolean => {
      if (this.exited) return false;
      for (const line of chunk.split('\n')) if (line.trim()) this.receive(JSON.parse(line));
      return true;
    },
    end: (): void => {
      this.stdinEnded = true;
      if (this.exitOnEof) setImmediate(() => this.exit(0));
    },
  };
  stdout = { on: (_event: 'data', cb: (chunk: Buffer | string) => void): void => { this.stdoutCb = cb as (chunk: string) => void; } };
  stderr = { on: (_event: 'data', cb: (chunk: Buffer | string) => void): void => { this.stderrCb = cb as (chunk: string) => void; } };

  on(event: 'exit' | 'error', cb: any): this {
    if (event === 'exit') this.exitCb = cb;
    else this.errorCb = cb;
    return this;
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(signal);
    setImmediate(() => this.exit(null, typeof signal === 'string' ? signal : 'SIGTERM'));
    return true;
  }

  private emitLine(message: unknown): void {
    if (this.exited) return;
    this.stdoutCb?.(JSON.stringify(message) + '\n');
  }

  private receive(message: { id?: number; method?: string; params?: any; result?: any; error?: any }): void {
    if (message.method === undefined) {
      const answer = { result: message.result, error: message.error };
      this.answers.set(message.id!, answer);
      this.answerWaiters.get(message.id!)?.(answer);
      this.answerWaiters.delete(message.id!);
      return;
    }
    this.calls.push({ method: message.method, params: message.params });
    if (message.id === undefined) return;
    const responder = this.responders.get(message.method);
    if (!responder) return; // unanswered: a test that wants a hang gets one
    void Promise.resolve()
      .then(() => responder(message.params, this))
      .then(
        (result) => this.emitLine({ id: message.id, result: result ?? {} }),
        (err) => this.emitLine({ id: message.id, error: { code: err instanceof FakeRpcFailure ? err.code : -32603, message: (err as Error).message } }),
      );
  }
}

/** A spawn function that hands out fakes and remembers them, newest last. */
export function fakeAppServerSpawn(configure?: (fake: FakeAppServer) => void, version?: string) {
  const servers: FakeAppServer[] = [];
  const spawn: CodexAppServerSpawn = (command, args, options) => {
    const fake = new FakeAppServer({ command, args, cwd: options.cwd, env: options.env }, version);
    configure?.(fake);
    servers.push(fake);
    return fake;
  };
  return { spawn, servers, last: () => servers[servers.length - 1] };
}
