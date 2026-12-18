/**
 * `/api/init` starts with the WebSocket handshake, not after it.
 *
 * Timed in the live bundle on a server switch: the init request left only
 * once the socket had opened, authenticated and subscribed (0.7–1.3 s), and
 * the workspace's ~2 s time-to-first-byte started counting only then. The
 * fetch needs nothing the handshake produces — url, token and machine are
 * known before the socket is created — so connect() issues it at once and the
 * first init() after a connect takes that promise. And a disconnect aborts
 * whatever init is in flight: the previous workspace's multi-MB payload used
 * to keep downloading and parsing through the next switch.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { configurePlatform } from '../platform';

vi.mock('../stores/authStore', () => ({
  useAuthStore: { getState: () => ({ token: 'test-token', user: { id: 'u1' } }) },
}));
try {
  configurePlatform({
    storage: { get: async () => null, set: async () => {}, remove: async () => {} },
    secureStorage: { get: async () => null, set: async () => {}, remove: async () => {}, isSecure: true },
    env: { apiUrl: '', consoleUrl: '', isDev: true },
    navigator: { open: async () => {}, currentUrl: () => '', origin: () => '' },
    timing: { now: () => 0, scheduleFrame: () => ({ cancel: () => {} }) },
  } as any);
} catch { /* configured by an earlier import */ }

import { initServerApi } from './serverApi';

/** A socket that never opens. */
class SilentWebSocket {
  static OPEN = 1;
  static instances: SilentWebSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: (() => void) | null = null;
  constructor(public url: string) { SilentWebSocket.instances.push(this); }
  send() {}
  close() {}
}

type Api = {
  connection: { connect: (url: string, token?: string) => Promise<unknown>; disconnect: () => Promise<unknown> };
  init: () => Promise<{ agents: unknown[] }>;
};

function fetchStub() {
  const calls: Array<{ url: string; signal: AbortSignal; wsOpenAtCall: number }> = [];
  let resolveBody!: (v: unknown) => void;
  global.fetch = vi.fn((url: unknown, opts: RequestInit) => {
    const signal = opts.signal as AbortSignal;
    calls.push({ url: String(url), signal, wsOpenAtCall: SilentWebSocket.instances.filter((w) => w.readyState === 1).length });
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      resolveBody = resolve;
    });
  }) as unknown as typeof fetch;
  return { calls, respond: (data: unknown) => resolveBody({ ok: true, json: async () => ({ data }) }) };
}

describe('serverApi — /api/init prefetch', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    SilentWebSocket.instances = [];
    (globalThis as any).WebSocket = SilentWebSocket;
  });
  // The socket manager is a module singleton: end each test's connect attempt.
  afterEach(async () => { await (initServerApi() as unknown as Api).connection.disconnect(); });

  it('issues /api/init the moment connect() knows the server, before the socket opens', async () => {
    const stub = fetchStub();
    const api = initServerApi() as unknown as Api;
    void api.connection.connect('https://ws-a.example.test', 'tok');
    expect(stub.calls.map((c) => c.url)).toEqual(['https://ws-a.example.test/api/init?shape=lean&agents=ids&channels=live']);
    expect(stub.calls[0].wsOpenAtCall).toBe(0);
    expect(SilentWebSocket.instances).toHaveLength(1); // the handshake is in flight alongside it
  });

  it('the first init() after a connect takes the prefetched response; the next one fetches afresh', async () => {
    const stub = fetchStub();
    const api = initServerApi() as unknown as Api;
    void api.connection.connect('https://ws-a.example.test', 'tok');
    const first = api.init();
    expect(stub.calls).toHaveLength(1);
    stub.respond({ agents: [{ id: 'a' }] });
    expect((await first).agents).toEqual([{ id: 'a' }]);
    // Left pending: afterEach's disconnect aborts it, and that AbortError is this test's to drop.
    api.init().catch(() => {});
    // (the /info probe between them is init's previewDomain fallback)
    expect(stub.calls.map((c) => c.url).filter((u) => u.includes('/api/init'))).toHaveLength(2);
  });

  it('disconnect() aborts the in-flight init, and the caller sees an abort — not the 120 s timeout', async () => {
    const stub = fetchStub();
    const api = initServerApi() as unknown as Api;
    void api.connection.connect('https://ws-a.example.test', 'tok');
    const pending = api.init();
    await api.connection.disconnect();
    expect(stub.calls[0].signal.aborted).toBe(true);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('a switch aborts the old workspace\'s init and prefetches the new one', async () => {
    const stub = fetchStub();
    const api = initServerApi() as unknown as Api;
    void api.connection.connect('https://ws-a.example.test', 'tok');
    await api.connection.disconnect();
    void api.connection.connect('https://ws-b.example.test', 'tok2');
    expect(stub.calls.map((c) => [c.url, c.signal.aborted])).toEqual([
      ['https://ws-a.example.test/api/init?shape=lean&agents=ids&channels=live', true],
      ['https://ws-b.example.test/api/init?shape=lean&agents=ids&channels=live', false],
    ]);
  });
});
