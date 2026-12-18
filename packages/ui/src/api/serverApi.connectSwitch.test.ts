/**
 * connect() while another connect() is still in flight.
 *
 * The same target twice (React StrictMode's double effect) waits for the one
 * attempt. A DIFFERENT target is a server switch made before the first server
 * finished connecting: it used to wait for the first server's socket and then
 * report success, so the app recorded the new server as connected while the
 * socket was the old server's — the old server's data under the new server's
 * name (ticket e0100010). The newer target supersedes the attempt instead.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../platform', () => ({
  platform: () => ({ env: { isDev: false, apiUrl: 'https://api.test' } }),
}));

vi.mock('../stores/authStore', () => ({
  useAuthStore: {
    getState: () => ({ user: { name: 'TestUser', id: 'user-1' }, token: 'cloud-token' }),
  },
}));

import { WebSocketManager } from './serverApi';

class MockWebSocket {
  static instances: MockWebSocket[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  closed = false;

  constructor(public url: string) {
    MockWebSocket.instances.push(this);
  }

  send() {}

  close() {
    this.closed = true;
  }

  openAndAuth(serverId: string) {
    this.onopen?.();
    this.onmessage?.({ data: JSON.stringify({ type: 'auth:result', success: true, serverId, userId: 'user-1' }) });
  }
}

const originalWebSocket = globalThis.WebSocket;
const originalFetch = globalThis.fetch;

describe('WebSocketManager.connect during another connect', () => {
  let mgr: WebSocketManager;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    (globalThis as any).WebSocket = MockWebSocket;
    (globalThis as any).fetch = vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) });
    mgr = new WebSocketManager();
  });

  afterEach(() => {
    mgr.disconnect();
    vi.useRealTimers();
    vi.restoreAllMocks();
    (globalThis as any).WebSocket = originalWebSocket;
    (globalThis as any).fetch = originalFetch;
  });

  it('a different server supersedes the in-flight attempt, and success means ITS socket', async () => {
    const orchard = mgr.connect('https://orchard.test', 'orchard-token', 'm-orchard');
    const orchardSocket = MockWebSocket.instances[0];

    const runhq = mgr.connect('https://runhq.test', 'runhq-token', 'm-runhq');

    // The old attempt ends at once, as superseded — not as a failure to report.
    await expect(orchard).resolves.toEqual({ success: false, superseded: true, error: expect.any(String) });
    expect(orchardSocket.closed).toBe(true);

    // The new server gets a socket of its own.
    expect(MockWebSocket.instances).toHaveLength(2);
    const runhqSocket = MockWebSocket.instances[1];
    expect(runhqSocket.url).toContain('runhq.test');

    // A late answer on the old socket changes nothing.
    orchardSocket.openAndAuth('orchard');
    runhqSocket.openAndAuth('runhq');
    await expect(runhq).resolves.toEqual({ success: true });
    expect(await mgr.getStatus()).toMatchObject({ connected: true, serverUrl: 'https://runhq.test', serverId: 'runhq' });
    expect(mgr.getMachineId()).toBe('m-runhq');
  });

  it('the same target twice still shares the one attempt', async () => {
    const first = mgr.connect('https://orchard.test', 'orchard-token', 'm-orchard');
    const second = mgr.connect('https://orchard.test', 'orchard-token', 'm-orchard');
    expect(MockWebSocket.instances).toHaveLength(1);

    MockWebSocket.instances[0].openAndAuth('orchard');
    await expect(first).resolves.toEqual({ success: true });
    await vi.advanceTimersByTimeAsync(100);
    await expect(second).resolves.toEqual({ success: true });
  });

  it('a caller waiting on the superseded attempt is told so, not handed the other server', async () => {
    const orchard = mgr.connect('https://orchard.test', 'orchard-token', 'm-orchard');
    const orchardAgain = mgr.connect('https://orchard.test', 'orchard-token', 'm-orchard'); // StrictMode / effect re-run
    const runhq = mgr.connect('https://runhq.test', 'runhq-token', 'm-runhq');
    MockWebSocket.instances[1].openAndAuth('runhq');
    await expect(runhq).resolves.toEqual({ success: true });
    await expect(orchard).resolves.toMatchObject({ success: false, superseded: true });
    await vi.advanceTimersByTimeAsync(200);
    await expect(orchardAgain).resolves.toMatchObject({ success: false, superseded: true });
  });

  it('a superseded socket that had opened does not leave the manager reading connected', async () => {
    void mgr.connect('https://orchard.test', 'orchard-token', 'm-orchard');
    MockWebSocket.instances[0].onopen?.(); // open, not yet authenticated
    void mgr.connect('https://runhq.test', 'runhq-token', 'm-runhq');
    expect((await mgr.getStatus()).connected).toBe(false);
  });

  it('a socket that cannot even be created settles the attempt (no stuck connecting)', async () => {
    (globalThis as any).WebSocket = class { constructor() { throw new Error('bad url'); } };
    await expect(mgr.connect('https://orchard.test', 't', 'm')).resolves.toMatchObject({ success: false });
    (globalThis as any).WebSocket = MockWebSocket;
    const next = mgr.connect('https://orchard.test', 't', 'm');
    MockWebSocket.instances[0].openAndAuth('orchard');
    await expect(next).resolves.toEqual({ success: true });
  });
});
