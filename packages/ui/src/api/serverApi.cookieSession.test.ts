/**
 * The Community edition's workspace session is the browser's cookie
 * (configureCookieSession): no bearer token on requests or in the socket's
 * URL, the CSRF header instead, and nothing to refresh.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../platform', () => ({
  platform: () => ({ env: { isDev: false, apiUrl: '' } }),
}));

vi.mock('../stores/authStore', () => ({
  useAuthStore: { getState: () => ({ user: { name: 'Olive', id: 'u1' }, token: null }) },
}));

import { WebSocketManager, configureCookieSession, cookieSessionHeaders, usesCookieSession } from './serverApi';

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  constructor(public url: string) { MockWebSocket.instances.push(this); }
  send(d: string) {
    this.sent.push(d);
    // A live server answers the heartbeat.
    if (JSON.parse(d).type === 'ping') queueMicrotask(() => this.serverMessage({ type: 'pong' }));
  }
  close() { this.readyState = 3; }
  serverMessage(o: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(o) }); }
}

const originalWebSocket = globalThis.WebSocket;
const originalFetch = globalThis.fetch;

describe('a cookie session', () => {
  let mgr: WebSocketManager;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    (globalThis as any).WebSocket = MockWebSocket;
    fetchMock = vi.fn();
    (globalThis as any).fetch = fetchMock;
    configureCookieSession({ headers: () => ({ 'X-RunHQ-CSRF': 'csrf-1' }) });
    mgr = new WebSocketManager();
  });

  afterEach(() => {
    mgr.disconnect();
    configureCookieSession(null);
    vi.useRealTimers();
    (globalThis as any).WebSocket = originalWebSocket;
    (globalThis as any).fetch = originalFetch;
  });

  it('opens the socket on the server’s own /ws with no token in the URL', async () => {
    const done = mgr.connect('http://hq.local:61987', '');
    const socket = MockWebSocket.instances[0];
    expect(socket.url).toBe('ws://hq.local:61987/ws?userName=Olive');
    expect(socket.url).not.toContain('token');
    socket.readyState = 1;
    socket.onopen?.();
    socket.serverMessage({ type: 'auth:result', success: true, serverId: 'srv-1', userId: 'u1' });
    expect((await done).success).toBe(true);
    expect(usesCookieSession()).toBe(true);
  });

  it('has a session with no token once the server has an address', () => {
    expect(mgr.hasSession()).toBe(false);
    void mgr.connect('http://hq.local:61987', '');
    expect(mgr.getToken()).toBe('');
    expect(mgr.hasSession()).toBe(true);
    expect(cookieSessionHeaders()).toEqual({ 'X-RunHQ-CSRF': 'csrf-1' });
  });

  it('sends the CSRF header and no Authorization on requests', () => {
    const headers = mgr.getHeaders('application/json');
    expect(headers).toEqual({ 'X-RunHQ-CSRF': 'csrf-1', 'Content-Type': 'application/json' });
  });

  it('never asks the cloud for a session token on a timer', async () => {
    const done = mgr.connect('http://hq.local:61987', '');
    const socket = MockWebSocket.instances[0];
    socket.readyState = 1;
    socket.onopen?.();
    socket.serverMessage({ type: 'auth:result', success: true, serverId: 'srv-1', userId: 'u1' });
    await done;
    await vi.advanceTimersByTimeAsync(25 * 60 * 60 * 1000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('nor after the server refuses the handshake (a signed-out cookie)', async () => {
    const done = mgr.connect('http://hq.local:61987', '');
    const socket = MockWebSocket.instances[0];
    socket.readyState = 1;
    socket.onopen?.();
    socket.serverMessage({ type: 'auth:result', success: false, error: 'Not signed in' });
    expect(await done).toMatchObject({ success: false, authFailed: true });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('the cloud’s bearer session (nothing configured)', () => {
  it('keeps the bearer token in the socket URL and the Authorization header', async () => {
    MockWebSocket.instances = [];
    (globalThis as any).WebSocket = MockWebSocket;
    const mgr = new WebSocketManager();
    void mgr.connect('https://srv.test', 'tok-1');
    expect(MockWebSocket.instances[0].url).toBe('wss://srv.test/ws?token=tok-1&userName=Olive');
    expect(mgr.getHeaders()).toEqual({ Authorization: 'Bearer tok-1' });
    expect(mgr.hasSession()).toBe(true);
    expect(cookieSessionHeaders()).toBeNull();
    mgr.disconnect();
    (globalThis as any).WebSocket = originalWebSocket;
  });
});
