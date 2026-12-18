/**
 * The session token must be refreshed before it EXPIRES — measured on the
 * token's own clock, not on how long the current socket has been up.
 *
 * Every HTTP call to the workspace sends `this.token`; the WebSocket only
 * checks it once, at the handshake. So an expired token leaves a workspace
 * that looks connected while every HTTP call comes back
 * `401 Invalid or expired token`. Regression: the project's GitHub settings
 * read their link over HTTP, the read 401'd, and the page drew a linked
 * project as "not linked".
 *
 * Two ways the refresh used to land after expiry:
 *  - every successful socket auth, reconnects included, restarted the refresh
 *    timer at 80% of a FULL lifetime — but a reconnect re-authenticates with
 *    the token it already holds, which may be most of the way to expiry;
 *  - browser timers do not run while the machine sleeps, so a refresh due at
 *    wall-clock T fires late by however long the laptop was shut.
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

const authedFetchMock = vi.fn();
vi.mock('../lib/authedFetch', () => ({
  authedFetch: (...args: unknown[]) => authedFetchMock(...args),
}));

import { WebSocketManager } from './serverApi';

const HOUR = 60 * 60 * 1000;
const DAY_S = 24 * 60 * 60;

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];

  readyState = MockWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;

  constructor(public url: string) {
    MockWebSocket.instances.push(this);
  }
  /** A live server answers the heartbeat, so the socket stays up for hours. */
  send(data: string) {
    if (JSON.parse(data).type === 'ping') {
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: 'pong' }) }));
    }
  }
  close() { this.readyState = MockWebSocket.CLOSED; }

  serverOpenAndAuth() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
    this.onmessage?.({
      data: JSON.stringify({ type: 'auth:result', success: true, serverId: 'srv-1', userId: 'user-1' }),
    });
  }

  drop() {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  }
}

/** A server-session JWT as the BE mints it: `iat` now, `exp` a day out. */
function sessionToken(label: string, lifetimeS = DAY_S): string {
  const iat = Math.floor(Date.now() / 1000);
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'EdDSA' })}.${enc({ userId: 'user-1', serverId: 'srv-1', label, iat, exp: iat + lifetimeS })}.sig`;
}

function tokenLabel(token: string): string {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).label;
}

function lastSocket(): MockWebSocket {
  return MockWebSocket.instances[MockWebSocket.instances.length - 1];
}

function refreshCalls(): number {
  return authedFetchMock.mock.calls.filter(([url]) => String(url).endsWith('/api/servers/srv-1/session')).length;
}

const originalWebSocket = globalThis.WebSocket;

describe('WebSocketManager session-token refresh follows the token’s own expiry', () => {
  let mgr: WebSocketManager;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-15T08:00:00Z'));
    MockWebSocket.instances = [];
    (globalThis as any).WebSocket = MockWebSocket;
    authedFetchMock.mockReset();
    authedFetchMock.mockImplementation(async () => ({
      ok: true,
      json: async () => ({ serverSessionToken: sessionToken('fresh'), expiresIn: DAY_S }),
    }));
    mgr = new WebSocketManager();
    mgr.setTokenExpiry(DAY_S);
  });

  afterEach(async () => {
    await mgr.disconnect();
    (globalThis as any).WebSocket = originalWebSocket;
    vi.useRealTimers();
  });

  async function connect(token: string) {
    const p = mgr.connect('https://server.test', token);
    lastSocket().serverOpenAndAuth();
    expect((await p).success).toBe(true);
  }

  it('a reconnect mid-life does not push the refresh past the token’s expiry', async () => {
    await connect(sessionToken('original'));

    // Ten hours in, the socket drops (workspace restart, Wi-Fi blip) and the
    // reconnect re-authenticates with the SAME, now ten-hour-old token.
    await vi.advanceTimersByTimeAsync(10 * HOUR);
    lastSocket().drop();
    await vi.advanceTimersByTimeAsync(2_500);
    lastSocket().serverOpenAndAuth();
    await vi.advanceTimersByTimeAsync(0);
    expect(refreshCalls()).toBe(0);

    // By the time the original token expires, it must have been replaced.
    await vi.advanceTimersByTimeAsync(14 * HOUR - 2_500 - 1_000);
    expect(refreshCalls()).toBe(1);
    expect(tokenLabel(mgr.getToken())).toBe('fresh');
  });

  it('refreshes on wake when the machine slept through the refresh time', async () => {
    await connect(sessionToken('original'));

    // The laptop sleeps for 23 hours: the wall clock moves, timers do not.
    vi.setSystemTime(Date.now() + 23 * HOUR);
    expect(refreshCalls()).toBe(0);

    // Waking re-arms the refresh from the wall clock: it is overdue, so it
    // runs within the minimum delay instead of four more hours of uptime.
    mgr.handleWakeSignal(); // what focus / visibilitychange / online call
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refreshCalls()).toBe(1);
  });

  it('keeps the 80%-of-lifetime schedule for a token used from the start', async () => {
    await connect(sessionToken('original'));
    await vi.advanceTimersByTimeAsync(19 * HOUR);
    expect(refreshCalls()).toBe(0);
    await vi.advanceTimersByTimeAsync(0.25 * HOUR);
    expect(refreshCalls()).toBe(1);
  });
});
