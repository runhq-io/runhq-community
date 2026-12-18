/**
 * The workspace refusing this device's IP address is TERMINAL for the socket:
 * no backoff loop, no wake-signal retries, no token refresh — until the
 * blocked screen's "Try again" clears the network block, which reconnects.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../platform', () => ({
  platform: () => ({ env: { isDev: false, apiUrl: 'https://api.test' } }),
}));

vi.mock('../stores/authStore', () => ({
  useAuthStore: {
    getState: () => ({ user: { name: 'TestUser', id: 'user-1' }, token: 'cloud-token' }),
  },
}));

import { WebSocketManager } from './serverApi';
import { useNetworkBlockStore } from '../stores/networkBlockStore';

const refusal = { error: 'IP_NOT_ALLOWED', ip: '2001:db8::7', workspaces: [{ id: 'ws_1', name: 'Acme HQ' }] };

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: ((event?: { code?: number }) => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor(public url: string) { MockWebSocket.instances.push(this); }
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = MockWebSocket.CLOSED; }
  open() { this.readyState = MockWebSocket.OPEN; this.onopen?.(); }
  message(obj: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(obj) }); }
  auth() { this.open(); this.message({ type: 'auth:result', success: true, serverId: 'srv-1', userId: 'user-1' }); }
  refuse(network: unknown = refusal) { this.open(); this.message({ type: 'auth:result', success: false, error: 'IP_NOT_ALLOWED', network }); }
  drop(code?: number) { this.readyState = MockWebSocket.CLOSED; this.onclose?.(code === undefined ? undefined : { code }); }
}

const originalWebSocket = globalThis.WebSocket;
const originalFetch = globalThis.fetch;
const last = () => MockWebSocket.instances[MockWebSocket.instances.length - 1];

describe('WebSocketManager — IP_NOT_ALLOWED', () => {
  let mgr: WebSocketManager;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    MockWebSocket.instances = [];
    (globalThis as any).WebSocket = MockWebSocket;
    (globalThis as any).fetch = vi.fn(async () => new Response('{}', { status: 200 }));
    useNetworkBlockStore.setState({ block: null, reports: 0 });
    mgr = new WebSocketManager();
  });

  afterEach(() => {
    mgr.disconnect();
    vi.useRealTimers();
    vi.restoreAllMocks();
    (globalThis as any).WebSocket = originalWebSocket;
    (globalThis as any).fetch = originalFetch;
  });

  it('a refused handshake resolves networkBlocked (not authFailed) and reports the refusal', async () => {
    const p = mgr.connect('https://server.test', 'token-1');
    last().refuse();
    const result = await p;
    expect(result).toMatchObject({ success: false, error: 'IP_NOT_ALLOWED', networkBlocked: refusal });
    expect(result.authFailed).toBeUndefined();
    expect(useNetworkBlockStore.getState().block).toEqual(refusal);

    // Nothing retries on its own: not time, not wake signals.
    await vi.advanceTimersByTimeAsync(120_000);
    mgr.handleWakeSignal();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('a live socket closed with 4403 stays down — then reconnects once the block is cleared', async () => {
    const p = mgr.connect('https://server.test', 'token-1');
    last().auth();
    expect((await p).success).toBe(true);

    last().message({ type: 'auth:result', success: false, error: 'IP_NOT_ALLOWED', network: refusal });
    last().drop(4403);
    expect(useNetworkBlockStore.getState().block).toEqual(refusal);

    await vi.advanceTimersByTimeAsync(120_000);
    mgr.handleWakeSignal();
    expect(MockWebSocket.instances).toHaveLength(1);
    // Token refresh would mint a session from the refused address: stopped.
    expect((globalThis.fetch as any).mock.calls).toHaveLength(0);

    useNetworkBlockStore.getState().clear();
    expect(MockWebSocket.instances).toHaveLength(2);
    last().auth();
    await vi.advanceTimersByTimeAsync(0);
    expect(mgr.connected).toBe(true);
  });

  it('a bare 4403 close (no refusal frame) is still terminal, with an undetermined address', async () => {
    const p = mgr.connect('https://server.test', 'token-1');
    last().auth();
    await p;
    last().drop(4403);
    expect(useNetworkBlockStore.getState().block).toEqual({ error: 'IP_NOT_ALLOWED', ip: null, workspaces: [] });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it('refused again on the resumed attempt → waits for the next clear instead of looping', async () => {
    const p = mgr.connect('https://server.test', 'token-1');
    last().auth();
    await p;
    last().drop(4403);

    useNetworkBlockStore.getState().clear();
    last().refuse();
    await vi.advanceTimersByTimeAsync(0);
    expect(useNetworkBlockStore.getState().block).toEqual(refusal);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(MockWebSocket.instances).toHaveLength(2);

    useNetworkBlockStore.getState().clear();
    expect(MockWebSocket.instances).toHaveLength(3);
  });

  it('an ordinary drop still reconnects with backoff', async () => {
    const p = mgr.connect('https://server.test', 'token-1');
    last().auth();
    await p;
    last().drop(1006);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(useNetworkBlockStore.getState().block).toBeNull();
  });
});
