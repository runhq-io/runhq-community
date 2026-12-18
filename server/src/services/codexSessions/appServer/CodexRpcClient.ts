/**
 * CodexRpcClient — JSON-RPC over newline-delimited JSON, both ways.
 *
 * `codex app-server` speaks JSON-RPC 2.0 without the `jsonrpc` member: one
 * JSON object per line, where
 *
 *   { id, method, params }   is a request (ours to it, or its to us),
 *   { id, result | error }   answers one,
 *   { method, params }       is a notification.
 *
 * Both sides number their own requests, so an inbound `id` with a `method` is
 * the server asking (an approval, a question) and one without is the answer
 * to something we asked. The client is transport-free — it is handed lines
 * and a way to write one — so it is the same object over a child's stdio and
 * over a test's arrays.
 *
 * What it guarantees:
 * - every request settles: with its answer, with the server's error
 *   ({@link CodexRpcError}), on its own timeout, or when the connection
 *   closes ({@link CodexRpcClosedError}) — never left pending;
 * - every server request is answered: with the handler's result, or a
 *   JSON-RPC error when the handler throws or there is none — an unanswered
 *   approval would hang the turn forever. The one exception is a request the
 *   server itself withdrew ({@link NO_RESPONSE});
 * - a line that is not a message is reported (`onStray`), not thrown: the
 *   stream stays readable past it.
 */

export class CodexRpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'CodexRpcError';
  }
}

/** The connection went away with the request unanswered. */
export class CodexRpcClosedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodexRpcClosedError';
  }
}

export class CodexRpcTimeoutError extends Error {
  constructor(readonly method: string, readonly timeoutMs: number) {
    super(`codex did not answer \`${method}\` within ${Math.round(timeoutMs / 1000)}s`);
    this.name = 'CodexRpcTimeoutError';
  }
}

export type CodexRpcId = number | string;

export interface CodexRpcHandlers {
  onNotification(method: string, params: unknown): void;
  /**
   * The server asks; what this returns (or resolves to) is the answer. A
   * throw answers with a JSON-RPC internal error carrying the message.
   */
  onRequest?(method: string, params: unknown, id: CodexRpcId): unknown | Promise<unknown>;
  onStray?(line: string): void;
}

/**
 * What a request handler resolves with when the request must NOT be answered:
 * the server withdrew it (`serverRequest/resolved` — its turn ended or was
 * interrupted while the person was deciding), so an answer now would be to a
 * question nobody is asking.
 */
export const NO_RESPONSE: unique symbol = Symbol('codex-rpc-no-response');

/** JSON-RPC's own codes for the two errors the client itself answers with. */
const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;

interface Pending {
  method: string;
  resolve(value: unknown): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout | null;
}

export class CodexRpcClient {
  private nextId = 1;
  private readonly pending = new Map<CodexRpcId, Pending>();
  private closed: Error | null = null;

  constructor(
    private readonly send: (line: string) => void,
    private readonly handlers: CodexRpcHandlers,
  ) {}

  /** Requests still waiting for an answer. */
  get pendingCount(): number {
    return this.pending.size;
  }

  request<T = unknown>(method: string, params?: unknown, opts: { timeoutMs?: number } = {}): Promise<T> {
    if (this.closed) return Promise.reject(new CodexRpcClosedError(this.closed.message));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = opts.timeoutMs
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new CodexRpcTimeoutError(method, opts.timeoutMs!));
          }, opts.timeoutMs)
        : null;
      timer?.unref?.();
      this.pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject, timer });
      try {
        this.send(JSON.stringify(params === undefined ? { id, method } : { id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    this.send(JSON.stringify(params === undefined ? { method } : { method, params }));
  }

  /** One line from the server (no trailing newline needed; blank lines are nothing). */
  receive(line: string): void {
    const text = line.trim();
    if (!text) return;
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      this.handlers.onStray?.(text);
      return;
    }
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      this.handlers.onStray?.(text);
      return;
    }
    const m = message as { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: unknown };
    const hasId = typeof m.id === 'number' || typeof m.id === 'string';
    if (typeof m.method === 'string') {
      if (hasId) void this.answer(m.id as CodexRpcId, m.method, m.params);
      else this.handlers.onNotification(m.method, m.params);
      return;
    }
    if (!hasId) {
      this.handlers.onStray?.(text);
      return;
    }
    const waiting = this.pending.get(m.id as CodexRpcId);
    // An answer nobody is waiting for: its request timed out. Nothing to do.
    if (!waiting) return;
    this.pending.delete(m.id as CodexRpcId);
    if (waiting.timer) clearTimeout(waiting.timer);
    if (m.error !== undefined && m.error !== null) {
      const e = m.error as { code?: unknown; message?: unknown; data?: unknown };
      waiting.reject(new CodexRpcError(
        waiting.method,
        typeof e.code === 'number' ? e.code : INTERNAL_ERROR,
        typeof e.message === 'string' && e.message ? e.message : `codex refused \`${waiting.method}\``,
        e.data,
      ));
      return;
    }
    waiting.resolve(m.result);
  }

  /** The connection is gone: every waiting request is rejected, and later ones refused. */
  close(reason: Error): void {
    if (this.closed) return;
    this.closed = reason;
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const p of waiting) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new CodexRpcClosedError(reason.message));
    }
  }

  private async answer(id: CodexRpcId, method: string, params: unknown): Promise<void> {
    const reply = (body: { result: unknown } | { error: { code: number; message: string } }): void => {
      if (this.closed) return;
      try { this.send(JSON.stringify({ id, ...body })); } catch { /* the connection is going away; `close` settles the rest */ }
    };
    if (!this.handlers.onRequest) {
      reply({ error: { code: METHOD_NOT_FOUND, message: `\`${method}\` is not supported by this client` } });
      return;
    }
    try {
      const result = await this.handlers.onRequest(method, params, id);
      if (result === NO_RESPONSE) return;
      reply({ result: result === undefined ? {} : result });
    } catch (err) {
      const unsupported = err instanceof CodexUnsupportedRequestError;
      reply({ error: { code: unsupported ? METHOD_NOT_FOUND : INTERNAL_ERROR, message: err instanceof Error ? err.message : String(err) } });
    }
  }
}

/** Thrown by a request handler for a server request this client has no answer to. */
export class CodexUnsupportedRequestError extends Error {
  constructor(method: string) {
    super(`\`${method}\` is not supported by this client`);
    this.name = 'CodexUnsupportedRequestError';
  }
}
