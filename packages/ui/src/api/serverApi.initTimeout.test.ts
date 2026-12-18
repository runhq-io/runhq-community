/**
 * The batch `/api/init` fetch must be bounded.
 *
 * This is the single largest response the client ever fetches (a mature
 * workspace sends ~10MB: thousands of todos, hundreds of channels and agents)
 * and it gates the whole workspace shell — until it settles there is no
 * project to render, only a spinner.
 *
 * It was issued with no AbortSignal and no timeout, so a machine that accepted
 * the WebSocket and then stalled on HTTP left the promise pending forever.
 * That is a loading screen the user cannot escape and, because the stall is on
 * the client side of a healthy workspace, one that restarting the machine
 * cannot clear.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { configurePlatform } from '../platform';

vi.mock('../stores/authStore', () => ({
  useAuthStore: { getState: () => ({ token: 'test-token', user: { id: 'u1' } }) },
}));

// `apiUrl()` reads platform().env on every call and throws before fetch is
// reached otherwise. Same preamble as serverApi.opLock.test.ts.
try {
  configurePlatform({
    storage: { get: async () => null, set: async () => {}, remove: async () => {} },
    secureStorage: { get: async () => null, set: async () => {}, remove: async () => {}, isSecure: true },
    env: { apiUrl: '', consoleUrl: '', isDev: true },
    navigator: { open: async () => {}, currentUrl: () => '', origin: () => '' },
    timing: { now: () => 0, scheduleFrame: () => ({ cancel: () => {} }) },
  } as any);
} catch {
  // Already configured by an earlier import in this module graph.
}

import { initServerApi } from './serverApi';

/** A socket that never opens: connect() records the URL, nothing else happens. */
class SilentWebSocket {
  static OPEN = 1;
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: (() => void) | null = null;
  constructor(public url: string) {}
  send() {}
  close() {}
}

function connectedApi() {
  const api = initServerApi() as unknown as {
    connection: { connect: (url: string, token?: string) => Promise<unknown> };
    init: () => Promise<unknown>;
  };
  // Not awaited: the socket never opens, and init() only needs `serverUrl`,
  // which connect() assigns synchronously before touching the socket.
  void api.connection.connect('https://ws-test.example.test', 'tok');
  return api;
}

describe('serverApi.init timeout', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    (globalThis as any).WebSocket = SilentWebSocket;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes an AbortSignal so a stalled workspace cannot hang the shell forever', async () => {
    const seen: RequestInit[] = [];
    global.fetch = vi.fn((_url: unknown, opts: RequestInit) => {
      seen.push(opts);
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ data: { agents: [], channels: [], roles: { roles: [], userRoles: [] } } }),
      });
    }) as unknown as typeof fetch;

    await connectedApi().init();

    expect(seen.length).toBeGreaterThan(0);
    // The regression this guards: an /api/init fetch with no way to be aborted.
    expect(seen[0].signal).toBeInstanceOf(AbortSignal);
  });

  it('rejects with a timeout instead of pending forever when the fetch never settles', async () => {
    vi.useFakeTimers();

    // A workspace that accepted the socket and then went silent: the promise
    // never settles on its own, so only the abort can end this.
    global.fetch = vi.fn((_url: unknown, opts: RequestInit) => {
      return new Promise((_resolve, reject) => {
        opts.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }) as unknown as typeof fetch;

    const pending = connectedApi().init();
    const assertion = expect(pending).rejects.toThrow(/[Tt]imed out/);

    await vi.advanceTimersByTimeAsync(121_000);
    await assertion;
  });
});
