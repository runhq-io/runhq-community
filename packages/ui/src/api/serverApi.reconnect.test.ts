/**
 * WebSocketManager reconnection & liveness tests.
 *
 * Covers the "laptop sleep" recovery paths:
 * - reconnect retries forever with capped exponential backoff (no 5-attempt give-up)
 * - heartbeat ping/pong detects dead-but-open sockets and forces a reconnect
 * - wake signals (online/focus/visibilitychange) fast-track past the backoff delay
 *   and probe liveness of seemingly-connected sockets
 * - wsUrlOverride (local-dev proxy WS URL) survives reconnects
 * - a stale session token triggers a token refresh before the next retry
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
import { configureAppForeground, domAppForeground } from '../platform/foreground';

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  static instances: MockWebSocket[] = [];

  readyState = MockWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;

  constructor(public url: string) {
    MockWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
  }

  // -- test drivers --

  /** Server accepts the connection and auth succeeds. */
  serverOpenAndAuth(serverId = 'srv-1') {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
    this.serverMessage({ type: 'auth:result', success: true, serverId, userId: 'user-1' });
  }

  /**
   * Server accepts the connection but rejects auth (stale token). Uses the
   * REAL error string the workspace server sends (server/src/auth/index.ts) —
   * the client must not depend on the message wording to detect auth failure.
   */
  serverOpenAndRejectAuth() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
    this.serverMessage({ type: 'auth:result', success: false, error: 'Invalid or expired token' });
  }

  serverMessage(obj: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }

  /** Connection attempt fails outright (network down). */
  failToConnect() {
    this.onerror?.(new Error('Connection refused'));
    this.onclose?.();
  }

  /** Established connection drops (server closed / network cut with FIN). */
  drop() {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  }

  pingCount(): number {
    return this.sent.filter((m) => JSON.parse(m).type === 'ping').length;
  }
}

const HEARTBEAT_INTERVAL = 30_000;
const PONG_TIMEOUT = 10_000;

const originalWebSocket = globalThis.WebSocket;
const originalFetch = globalThis.fetch;

function lastSocket(): MockWebSocket {
  return MockWebSocket.instances[MockWebSocket.instances.length - 1];
}

/** Connects the manager and completes auth on the first mock socket. */
async function connectAndAuth(mgr: WebSocketManager, opts?: { wsUrlOverride?: string }) {
  const connectPromise = mgr.connect('https://server.test', 'token-1', undefined, opts?.wsUrlOverride);
  // connect() creates the socket synchronously
  lastSocket().serverOpenAndAuth();
  const result = await connectPromise;
  expect(result.success).toBe(true);
  return lastSocket();
}

/** Advance timers and flush microtasks so connect().then chains run. */
async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms);
}

describe('WebSocketManager reconnection', () => {
  let mgr: WebSocketManager;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0); // deterministic backoff (no jitter)
    MockWebSocket.instances = [];
    (globalThis as any).WebSocket = MockWebSocket;
    (globalThis as any).fetch = vi.fn();
    mgr = new WebSocketManager();
  });

  afterEach(() => {
    mgr.disconnect();
    vi.useRealTimers();
    vi.restoreAllMocks();
    (globalThis as any).WebSocket = originalWebSocket;
    (globalThis as any).fetch = originalFetch;
  });

  it('retries forever with exponential backoff capped at 30s (no 5-attempt give-up)', async () => {
    const reconnecting: number[] = [];
    mgr.on('server:reconnecting', (info: { attempt: number }) => reconnecting.push(info.attempt));

    await connectAndAuth(mgr);
    expect(MockWebSocket.instances).toHaveLength(1);

    lastSocket().drop();
    expect(reconnecting).toEqual([1]);

    // Expected delays: 2s, 4s, 8s, 16s, then capped at 30s forever.
    const delays = [2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000, 30_000];
    for (let i = 0; i < delays.length; i++) {
      const before = MockWebSocket.instances.length;
      // Just before the delay elapses, no new attempt yet.
      await advance(delays[i] - 1);
      expect(MockWebSocket.instances.length).toBe(before);
      await advance(1);
      expect(MockWebSocket.instances.length).toBe(before + 1);
      lastSocket().failToConnect();
      await advance(0); // flush the connect().then chain
    }

    // 8 failed attempts and it is STILL scheduling more (old code gave up after 5).
    expect(reconnecting).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('resets the attempt counter and reconnects successfully', async () => {
    await connectAndAuth(mgr);
    lastSocket().drop();

    await advance(2_000);
    lastSocket().serverOpenAndAuth();
    await advance(0);
    expect(mgr.connected).toBe(true);

    // A later drop starts backoff from the beginning again (2s, not a continued sequence).
    lastSocket().drop();
    const before = MockWebSocket.instances.length;
    await advance(2_000);
    expect(MockWebSocket.instances.length).toBe(before + 1);
  });

  it('preserves wsUrlOverride across reconnects', async () => {
    await connectAndAuth(mgr, { wsUrlOverride: 'ws://127.0.0.1:9999/proxy-ws' });
    expect(lastSocket().url.startsWith('ws://127.0.0.1:9999/proxy-ws')).toBe(true);

    lastSocket().drop();
    await advance(2_000);
    expect(lastSocket().url.startsWith('ws://127.0.0.1:9999/proxy-ws')).toBe(true);
  });

  it('does not reconnect after an intentional disconnect', async () => {
    await connectAndAuth(mgr);
    await mgr.disconnect();
    const count = MockWebSocket.instances.length;
    await advance(120_000);
    expect(MockWebSocket.instances.length).toBe(count);
    mgr.handleWakeSignal();
    await advance(120_000);
    expect(MockWebSocket.instances.length).toBe(count);
  });

  it('disconnect() settles an in-flight connect immediately so a new connect is not blocked', async () => {
    const p = mgr.connect('https://server.test', 'token-1'); // socket created, auth pending
    await mgr.disconnect();
    const result = await p;
    expect(result.success).toBe(false);

    // A new connect proceeds immediately with a fresh socket instead of
    // waiting out the stale attempt's 30s auth timeout in the wait-poll path.
    const before = MockWebSocket.instances.length;
    const p2 = mgr.connect('https://other.test', 'token-2');
    expect(MockWebSocket.instances.length).toBe(before + 1);
    lastSocket().serverOpenAndAuth();
    expect((await p2).success).toBe(true);
  });

  it('a stale auth timeout from an abandoned attempt cannot clobber a newer in-flight connect', async () => {
    mgr.connect('https://a.test', 't1'); // attempt A, auth pending (30s timeout armed)
    await mgr.disconnect(); // A settled, but its timeout is still scheduled
    await advance(1_000);

    const p2 = mgr.connect('https://b.test', 't2'); // attempt B, auth pending
    const socketB = lastSocket();

    await advance(29_000); // t=30s: A's stale timeout fires; B's (t=31s) has not

    // B must still be guarded as connecting: a third connect() takes the
    // wait path instead of tearing B down with a fresh socket.
    mgr.connect('https://b.test', 't2');
    expect(lastSocket()).toBe(socketB);

    socketB.serverOpenAndAuth();
    expect((await p2).success).toBe(true);
  });

  it('stops retrying if disconnect() is called while a retry is pending', async () => {
    await connectAndAuth(mgr);
    lastSocket().drop();
    await mgr.disconnect();
    const count = MockWebSocket.instances.length;
    await advance(120_000);
    expect(MockWebSocket.instances.length).toBe(count);
  });

  it('refreshes the session token when reconnect auth fails, then retries with the new token', async () => {
    (globalThis.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      json: async () => ({ serverSessionToken: 'fresh-token', expiresIn: 3600 }),
    });

    await connectAndAuth(mgr); // learns serverId srv-1
    lastSocket().drop();

    await advance(2_000);
    lastSocket().serverOpenAndRejectAuth(); // stale token rejected
    await advance(0);

    // Token refresh hit the cloud API using the last known serverId.
    expect(globalThis.fetch).toHaveBeenCalledWith(
      'https://api.test/api/servers/srv-1/session',
      expect.objectContaining({ method: 'POST' })
    );

    // Next attempt carries the refreshed token.
    await advance(4_000);
    expect(lastSocket().url).toContain('token=fresh-token');
  });
});

describe('WebSocketManager heartbeat', () => {
  let mgr: WebSocketManager;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    MockWebSocket.instances = [];
    (globalThis as any).WebSocket = MockWebSocket;
    (globalThis as any).fetch = vi.fn();
    mgr = new WebSocketManager();
  });

  afterEach(() => {
    mgr.disconnect();
    vi.useRealTimers();
    vi.restoreAllMocks();
    (globalThis as any).WebSocket = originalWebSocket;
    (globalThis as any).fetch = originalFetch;
  });

  it('sends a ping on the heartbeat interval and forces a reconnect when no reply arrives', async () => {
    const disconnected = vi.fn();
    const reconnecting = vi.fn();
    mgr.on('server:disconnected', disconnected);
    mgr.on('server:reconnecting', reconnecting);

    const socket = await connectAndAuth(mgr);
    expect(socket.pingCount()).toBe(0);

    await advance(HEARTBEAT_INTERVAL);
    expect(socket.pingCount()).toBe(1);

    // No pong within the timeout → the dead socket is torn down and reconnect starts.
    await advance(PONG_TIMEOUT);
    expect(disconnected).toHaveBeenCalled();
    expect(mgr.connected).toBe(false);
    expect(reconnecting).toHaveBeenCalledWith({ attempt: 1 });
  });

  it('a pong reply keeps the connection alive', async () => {
    const socket = await connectAndAuth(mgr);

    await advance(HEARTBEAT_INTERVAL);
    expect(socket.pingCount()).toBe(1);
    socket.serverMessage({ type: 'pong' });

    await advance(PONG_TIMEOUT + 1_000);
    expect(mgr.connected).toBe(true);
  });

  it('a stale heartbeat from a previous connection cannot kill a new in-progress connect', async () => {
    await connectAndAuth(mgr); // heartbeat now running for socket #1

    // Switch to a different server while connected — connect() tears down
    // socket #1 and opens socket #2, which has NOT completed auth yet.
    mgr.connect('https://other-server.test', 'token-2');
    const socket2 = lastSocket();

    // If the old heartbeat kept ticking it would probe during the pre-auth
    // window (no _connected reset, sendRaw dropped) and force-tear-down the
    // new socket after the pong deadline — creating socket #3. That forced
    // reconnect is what this guards.
    await advance(HEARTBEAT_INTERVAL + PONG_TIMEOUT + 1_000);
    expect(lastSocket()).toBe(socket2); // no forced reconnect created socket #3

    // socket2 IS closed by now, but by the 30s auth timeout rather than the
    // stale heartbeat: this window never delivered `auth:result`, and an
    // open-but-never-authenticated socket is exactly what that timeout exists
    // to abandon. Asserting it stayed open would be asserting the bug.
    expect(mgr.connected).toBe(false);
  });

  it('any inbound traffic counts as liveness, not just pong', async () => {
    const socket = await connectAndAuth(mgr);

    await advance(HEARTBEAT_INTERVAL);
    socket.serverMessage({ type: 'todo:created', data: { id: 't1' } });

    await advance(PONG_TIMEOUT + 1_000);
    expect(mgr.connected).toBe(true);
  });
});

describe('WebSocketManager wake signals', () => {
  let mgr: WebSocketManager;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    MockWebSocket.instances = [];
    (globalThis as any).WebSocket = MockWebSocket;
    (globalThis as any).fetch = vi.fn();
    mgr = new WebSocketManager();
  });

  afterEach(() => {
    mgr.disconnect();
    vi.useRealTimers();
    vi.restoreAllMocks();
    (globalThis as any).WebSocket = originalWebSocket;
    (globalThis as any).fetch = originalFetch;
  });

  it('fast-tracks past the backoff delay when a wake signal arrives while disconnected', async () => {
    await connectAndAuth(mgr);
    lastSocket().drop();

    // Burn a few attempts so the next delay would be long (8s).
    await advance(2_000);
    lastSocket().failToConnect();
    await advance(0);
    await advance(4_000);
    lastSocket().failToConnect();
    await advance(0);

    const before = MockWebSocket.instances.length;
    mgr.handleWakeSignal(); // e.g. laptop lid opened → window focus/online event
    expect(MockWebSocket.instances.length).toBe(before + 1); // immediate, no timer wait

    lastSocket().serverOpenAndAuth();
    await advance(0);
    expect(mgr.connected).toBe(true);
  });

  it('probes liveness on wake while nominally connected, and reconnects if the socket is dead', async () => {
    const socket = await connectAndAuth(mgr);
    expect(socket.pingCount()).toBe(0);

    mgr.handleWakeSignal();
    expect(socket.pingCount()).toBe(1); // immediate probe, not waiting for the 30s interval

    // Dead socket: no reply → reconnect kicks in after the pong timeout.
    await advance(PONG_TIMEOUT);
    expect(mgr.connected).toBe(false);
    const before = MockWebSocket.instances.length;
    await advance(2_000);
    expect(MockWebSocket.instances.length).toBe(before + 1);
  });

  // The phone app has no window focus / page visibility: its "came back" is
  // React Native's AppState, installed through the foreground seam at boot —
  // AFTER this singleton was built at module load. Without it, a socket that
  // died while the app was in the background went unnoticed for up to a
  // heartbeat + pong timeout after the person reopened the app.
  it("wakes on the host's own foreground signal, installed after the manager was built", async () => {
    let comeBack: (() => void) | null = null;
    try {
      configureAppForeground({
        isHidden: () => false,
        subscribe: (onForeground) => {
          comeBack = onForeground;
          return () => { comeBack = null; };
        },
      });
      const socket = await connectAndAuth(mgr);
      expect(comeBack).not.toBeNull();

      comeBack!();
      expect(socket.pingCount()).toBe(1); // probed at once, not at the next 30s tick
      await advance(PONG_TIMEOUT); // dead: the background killed it
      expect(mgr.connected).toBe(false);
      lastSocket().drop();
      comeBack!(); // still in the foreground signal's hands while down: retry now
      expect(MockWebSocket.instances).toHaveLength(2);
    } finally {
      configureAppForeground(domAppForeground);
    }
  });

  it('probes liveness on wake and stays connected when the socket replies', async () => {
    const socket = await connectAndAuth(mgr);

    mgr.handleWakeSignal();
    expect(socket.pingCount()).toBe(1);
    socket.serverMessage({ type: 'pong' });

    await advance(PONG_TIMEOUT + 1_000);
    expect(mgr.connected).toBe(true);
    expect(MockWebSocket.instances).toHaveLength(1);
  });
});
