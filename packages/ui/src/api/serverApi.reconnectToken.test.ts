/**
 * A re-`connect()` to a socket that is already open must still adopt the NEW
 * token.
 *
 * The workspace server mints short-lived server-session tokens, so the client
 * re-connects with a fresh one as they rotate. `connect()` short-circuits when
 * the socket is already open on the same URL+machine — and that early return
 * used to skip `this.token = token`, which is the token every HTTP call sends
 * as its `Authorization` header.
 *
 * The result was a workspace that looked connected and was not usable: the
 * WebSocket kept working on the token it authenticated with, while every HTTP
 * request went out with the stale one and came back 401. Observed live as
 * `[WebSocket] Already connected to http://localhost:46617` followed by an
 * endless run of `GET /api/system-usage 401`.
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
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = MockWebSocket.CLOSED; }

  /** Socket opens, but the server never answers the auth handshake. */
  serverOpenOnly() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  serverOpenAndAuth(serverId = 'srv-1') {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
    this.onmessage?.({
      data: JSON.stringify({ type: 'auth:result', success: true, serverId, userId: 'user-1' }),
    });
  }
}

const originalWebSocket = globalThis.WebSocket;

function lastSocket(): MockWebSocket {
  return MockWebSocket.instances[MockWebSocket.instances.length - 1];
}

async function connectAndAuth(mgr: WebSocketManager, token: string) {
  const p = mgr.connect('https://server.test', token);
  lastSocket().serverOpenAndAuth();
  expect((await p).success).toBe(true);
}

describe('connect() on an already-open socket', () => {
  let mgr: WebSocketManager;

  beforeEach(() => {
    MockWebSocket.instances = [];
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = MockWebSocket;
    mgr = new WebSocketManager();
  });

  afterEach(() => {
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = originalWebSocket;
    vi.restoreAllMocks();
  });

  it('adopts a rotated token, so HTTP requests stop 401ing', async () => {
    await connectAndAuth(mgr, 'token-old');
    expect(mgr.getHeaders().Authorization).toBe('Bearer token-old');

    // Same URL, same machine, socket still open → the short-circuit path.
    const result = await mgr.connect('https://server.test', 'token-new');

    expect(result.success).toBe(true);
    expect(mgr.getHeaders().Authorization).toBe('Bearer token-new');
  });

  it('does not tear down the working socket to do it', async () => {
    await connectAndAuth(mgr, 'token-old');
    const socket = lastSocket();

    await mgr.connect('https://server.test', 'token-new');

    // Still the same socket, still open — reconnecting for a token rotation
    // would drop every live subscription for nothing.
    expect(lastSocket()).toBe(socket);
    expect(socket.readyState).toBe(MockWebSocket.OPEN);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('keeps the existing token when the caller passes none', async () => {
    // Callers that only want "ensure connected" pass '' — that must not blank
    // out the credential the socket authenticated with.
    await connectAndAuth(mgr, 'token-old');
    await mgr.connect('https://server.test', '');
    expect(mgr.getHeaders().Authorization).toBe('Bearer token-old');
  });
});

/**
 * The socket's copy of the token matters as much as the HTTP one: the
 * workspace acts for the user with whatever token the socket authenticated
 * with — the chat assistant's cloud reads are made with it. A refresh that
 * only updated `this.token` left the server holding a credential that expired
 * under it, after which every one of those reads failed until the tab was
 * reloaded.
 */
describe('refreshToken() hands the new token to the open socket', () => {
  let mgr: WebSocketManager;

  beforeEach(() => {
    MockWebSocket.instances = [];
    authedFetchMock.mockReset();
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = MockWebSocket;
    mgr = new WebSocketManager();
  });

  afterEach(() => {
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = originalWebSocket;
    vi.restoreAllMocks();
  });

  /** Everything the socket was sent, parsed. */
  const sentMessages = (socket: MockWebSocket) => socket.sent.map((s) => JSON.parse(s));

  it('sends auth:refresh with the rotated token', async () => {
    await connectAndAuth(mgr, 'token-old');
    const socket = lastSocket();
    authedFetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ serverSessionToken: 'token-new', expiresIn: 3600 }),
    });

    const refreshed = await (mgr as unknown as { refreshToken(): Promise<boolean> }).refreshToken();

    expect(refreshed).toBe(true);
    expect(sentMessages(socket)).toContainEqual({ type: 'auth:refresh', token: 'token-new' });
    // ...and the HTTP credential moved too, as it always did.
    expect(mgr.getHeaders().Authorization).toBe('Bearer token-new');
  });

  it('sends nothing when the refresh fails', async () => {
    await connectAndAuth(mgr, 'token-old');
    const socket = lastSocket();
    const before = socket.sent.length;
    authedFetchMock.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) });

    const refreshed = await (mgr as unknown as { refreshToken(): Promise<boolean> }).refreshToken();

    expect(refreshed).toBe(false);
    expect(socket.sent).toHaveLength(before);
    expect(mgr.getHeaders().Authorization).toBe('Bearer token-old');
  });
});

describe('an auth handshake that never completes', () => {
  let mgr: WebSocketManager;

  beforeEach(() => {
    vi.useFakeTimers();
    MockWebSocket.instances = [];
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = MockWebSocket;
    mgr = new WebSocketManager();
  });

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = originalWebSocket;
    vi.restoreAllMocks();
  });

  /** Open the socket but never deliver `auth:result`, then let the 30s timeout fire. */
  async function connectAndTimeOut(mgr: WebSocketManager) {
    const p = mgr.connect('https://server.test', 'token-1');
    lastSocket().serverOpenOnly();
    await vi.advanceTimersByTimeAsync(30_001);
    return p;
  }

  it('does not report itself connected', async () => {
    // `onopen` sets `_connected` before auth has happened. Auth FAILURE tears
    // the socket down; the timeout used not to — leaving an open, never
    // authenticated socket that the app treated as live. Every HTTP request
    // then went out unauthenticated and came back 401 forever, while the UI
    // sat on "Connecting…". That state could not recover on its own.
    const result = await connectAndTimeOut(mgr);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/timeout/i);
    expect(mgr.connected).toBe(false);
  });

  it('does not let a later connect() short-circuit onto the dead socket', async () => {
    await connectAndTimeOut(mgr);
    const before = MockWebSocket.instances.length;

    const retry = mgr.connect('https://server.test', 'token-2');
    // A fresh socket must be created rather than the early return claiming success.
    expect(MockWebSocket.instances.length).toBe(before + 1);
    lastSocket().serverOpenAndAuth();
    expect((await retry).success).toBe(true);
    expect(mgr.connected).toBe(true);
  });

  it('closes the abandoned socket instead of leaking it', async () => {
    const socket = (await connectAndTimeOut(mgr), MockWebSocket.instances[0]);
    expect(socket.readyState).toBe(MockWebSocket.CLOSED);
  });
});
