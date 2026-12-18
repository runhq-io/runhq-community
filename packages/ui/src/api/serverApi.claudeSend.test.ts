/**
 * A chat send whose answer is lost (ticket e0100011: the same message twice
 * in a job's conversation, the second with "pls fix" added).
 *
 * The send reached the server and the coder had it, but the socket dropped
 * (or the 30s request timer ran out while a screenshot uploaded) before the
 * answer came back. The send reported failure, the composer took the words
 * and picture back, and the person sent them again. A lost answer is not a
 * refusal: the send asks again under the same message id once the socket is
 * back, and the server — which delivers an id once — says how it went.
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

import { WebSocketManager, sendClaudeMessage } from './serverApi';

class MockWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: MockWebSocket[] = [];
  readyState = 0;
  sent: Array<Record<string, any>> = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((error: unknown) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;

  constructor(public url: string) {
    MockWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
  }

  openAndAuth() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
    this.reply({ type: 'auth:result', success: true, serverId: 'srv-1', userId: 'user-1' });
  }

  reply(obj: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(obj) });
  }

  drop() {
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  }

  sends(): Array<Record<string, any>> {
    return this.sent.filter((m) => m.type === 'claude:send');
  }
}

const lastSocket = () => MockWebSocket.instances[MockWebSocket.instances.length - 1];
const MESSAGE_ID = '0e00000e-0000-4000-8000-000000000000';
const PICTURE = [
  { type: 'text' as const, text: 'why is it showing that?' },
  { type: 'image' as const, source: { type: 'base64' as const, media_type: 'image/png', data: 'iVBORw0KGgo=' } },
];

const originalWebSocket = globalThis.WebSocket;
const originalFetch = globalThis.fetch;

describe('sendClaudeMessage', () => {
  let mgr: WebSocketManager;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    MockWebSocket.instances = [];
    (globalThis as any).WebSocket = MockWebSocket;
    (globalThis as any).fetch = vi.fn().mockResolvedValue({ ok: false, json: async () => ({}) });
    mgr = new WebSocketManager();
    const connecting = mgr.connect('https://server.test', 'token-1');
    lastSocket().openAndAuth();
    expect((await connecting).success).toBe(true);
  });

  afterEach(() => {
    mgr.disconnect();
    vi.useRealTimers();
    vi.restoreAllMocks();
    (globalThis as any).WebSocket = originalWebSocket;
    (globalThis as any).fetch = originalFetch;
  });

  it('a socket drop after delivery: asks again under the same id, uploads nothing twice, reports it sent', async () => {
    const result = sendClaudeMessage(mgr, 'inst-1', PICTURE, { messageId: MESSAGE_ID });
    const first = lastSocket();
    expect(first.sends()).toEqual([{ type: 'claude:send', requestId: expect.any(Number), sessionId: 'inst-1', content: PICTURE, messageId: MESSAGE_ID }]);

    // The server delivered it; the answer never made it back.
    first.drop();
    await vi.advanceTimersByTimeAsync(2_000); // reconnect backoff
    const second = lastSocket();
    expect(second).not.toBe(first);
    second.openAndAuth();
    await vi.advanceTimersByTimeAsync(0);

    // A probe, not the picture again.
    const probe = second.sends();
    expect(probe).toEqual([{ type: 'claude:send', requestId: expect.any(Number), sessionId: 'inst-1', messageId: MESSAGE_ID, recall: true }]);
    second.reply({ type: 'claude:send:result', requestId: probe[0].requestId, data: { success: true } });

    // Before: { success: false, error: 'WebSocket disconnected' } — and the
    // composer gave the message back to be sent a second time.
    await expect(result).resolves.toEqual({ success: true });
    expect(second.sends()).toHaveLength(1);
  });

  it('a request timeout while the picture uploads: probes on the same socket, not a second upload', async () => {
    const result = sendClaudeMessage(mgr, 'inst-1', PICTURE, { messageId: MESSAGE_ID });
    const socket = lastSocket();
    await vi.advanceTimersByTimeAsync(30_000);
    const sends = socket.sends();
    expect(sends).toHaveLength(2);
    expect(sends[1]).toMatchObject({ messageId: MESSAGE_ID, recall: true });
    expect(sends[1].content).toBeUndefined();
    socket.reply({ type: 'claude:send:result', requestId: sends[1].requestId, data: { success: true } });
    await expect(result).resolves.toEqual({ success: true });
  });

  it('nothing arrived under the id: sends the message itself, under the same id', async () => {
    const result = sendClaudeMessage(mgr, 'inst-1', 'pls fix', { messageId: MESSAGE_ID });
    lastSocket().drop();
    await vi.advanceTimersByTimeAsync(2_000);
    const socket = lastSocket();
    socket.openAndAuth();
    await vi.advanceTimersByTimeAsync(0);
    const [probe] = socket.sends();
    socket.reply({ type: 'claude:send:result', requestId: probe.requestId, data: { success: false, unrecorded: true } });
    await vi.advanceTimersByTimeAsync(0);
    const resend = socket.sends()[1];
    expect(resend).toMatchObject({ sessionId: 'inst-1', text: 'pls fix', messageId: MESSAGE_ID });
    socket.reply({ type: 'claude:send:result', requestId: resend.requestId, data: { success: true } });
    await expect(result).resolves.toEqual({ success: true });
  });

  it('an answer from the server is final: a refusal is not retried', async () => {
    const result = sendClaudeMessage(mgr, 'inst-1', 'hello', { messageId: MESSAGE_ID });
    const socket = lastSocket();
    const [send] = socket.sends();
    socket.reply({ type: 'claude:send:result', requestId: send.requestId, data: { success: false, error: 'This terminal has moved on to another conversation.' } });
    await expect(result).resolves.toEqual({ success: false, error: 'This terminal has moved on to another conversation.' });
    expect(socket.sends()).toHaveLength(1);
  });

  it('never answered within the window: unconfirmed, not "not sent"', async () => {
    const result = sendClaudeMessage(mgr, 'inst-1', 'hello', { messageId: MESSAGE_ID });
    // The workspace never comes back: reconnect attempts open nothing.
    lastSocket().drop();
    await vi.advanceTimersByTimeAsync(2 * 60_000 + 1);
    await expect(result).resolves.toMatchObject({ success: false, unconfirmed: true });
  });

  it('without an id a lost answer cannot be asked about: unconfirmed at once', async () => {
    const result = sendClaudeMessage(mgr, 'inst-1', 'hello');
    lastSocket().drop();
    await expect(result).resolves.toMatchObject({ success: false, unconfirmed: true });
  });
});
