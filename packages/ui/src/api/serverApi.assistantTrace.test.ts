/**
 * A chat turn's trace and a room upload's bytes — the requests this layer
 * sends and the socket events it forwards.
 *
 * Two seams that fail silently when they drift: a trace event the socket
 * layer does not map to its `server:` name never reaches a subscriber (the
 * room simply shows no work), and an upload fetched without the session's
 * headers 401s behind a bare `<img>`. Both are pinned here.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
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
  } as never);
} catch {
  // Already configured by an earlier import in this module graph.
}

import { initServerApi } from './serverApi';

/**
 * The socket the api opened, so a test can push a server frame through it.
 * `initServerApi` wraps ONE module-level manager, and its first `connect`
 * never settles here (the fake socket never opens), so every later connect
 * waits on it: the first socket is the manager's socket for the whole file.
 */
let socket: { onmessage: ((ev: { data: string }) => void) | null } | null = null;

function connectedApi() {
  (globalThis as { WebSocket?: unknown }).WebSocket = class {
    onopen: unknown;
    onclose: unknown;
    onerror: unknown;
    onmessage: ((ev: { data: string }) => void) | null = null;
    readyState = 0;
    constructor() { socket ??= this; }
    send() {}
    close() {}
    addEventListener() {}
    removeEventListener() {}
  } as never;
  const api = initServerApi();
  void api.connection.connect('https://ws.test', 'tok');
  return api;
}

function requestsTo(fragment: string): Array<[string, RequestInit]> {
  return (global.fetch as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls
    .filter((c) => String(c[0]).includes(fragment));
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('assistant.getTrace', () => {
  it('asks the trace route for the turn with the session headers and returns its data', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ success: true, data: { turnId: 't/1', agentId: 'ag1', channelId: 'c1', events: [{ type: 'result' }] } }),
    }) as unknown as typeof fetch;
    const data = await connectedApi().assistant.getTrace('t/1');
    expect(data.events).toEqual([{ type: 'result' }]);
    const [call] = requestsTo('/api/assistant/turns/');
    expect(String(call[0])).toContain('/api/assistant/turns/t%2F1/trace');
    expect((call[1].headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });

  it('throws — rather than returning an empty trace — when the turn left none', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: () => Promise.resolve({ success: false, error: 'No trace for this turn' }),
    }) as unknown as typeof fetch;
    await expect(connectedApi().assistant.getTrace('t2')).rejects.toThrow('No trace for this turn');
  });
});

describe('assistant.onTrace / onTraceEnd', () => {
  it('forwards the room broadcast frames whole — channel, turn, seq and the event', () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) }) as unknown as typeof fetch;
    const api = connectedApi();
    const trace = vi.fn();
    const end = vi.fn();
    api.assistant.onTrace(trace);
    api.assistant.onTraceEnd(end);
    expect(socket).not.toBeNull();
    const frame = { type: 'assistant:trace', channelId: 'c1', turnId: 't1', agentId: 'ag1', seq: 3, event: { type: 'assistant', message: { content: [] } } };
    socket!.onmessage!({ data: JSON.stringify(frame) });
    socket!.onmessage!({ data: JSON.stringify({ type: 'assistant:trace_end', channelId: 'c1', turnId: 't1' }) });
    expect(trace).toHaveBeenCalledWith(frame);
    expect(end).toHaveBeenCalledWith({ type: 'assistant:trace_end', channelId: 'c1', turnId: 't1' });
  });
});

describe('assistant.getActivity / onActivity', () => {
  it('reads the active chats with the session headers', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ success: true, data: { c1: { working: true, armed: 0 } } }),
    }) as unknown as typeof fetch;
    const data = await connectedApi().assistant.getActivity();
    expect(data).toEqual({ c1: { working: true, armed: 0 } });
    const [call] = requestsTo('/api/chat/activity');
    expect((call[1].headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });

  it('throws on a refusal rather than answering "nothing is active"', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 503, json: () => Promise.resolve({ success: false, error: 'Chat activity not available' }) }) as unknown as typeof fetch;
    await expect(connectedApi().assistant.getActivity()).rejects.toThrow('Chat activity not available');
  });

  it('forwards a chat:activity frame whole', () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ success: true, data: {} }) }) as unknown as typeof fetch;
    const api = connectedApi();
    const seen = vi.fn();
    api.assistant.onActivity(seen);
    const frame = { type: 'chat:activity', channelId: 'c1', activity: { working: false, armed: 2 } };
    socket!.onmessage!({ data: JSON.stringify(frame) });
    expect(seen).toHaveBeenCalledWith(frame);
  });
});

describe('chat.fetchUpload', () => {
  it('fetches the upload by its channel/filename ref with the session headers and returns the blob', async () => {
    const blob = new Blob(['png'], { type: 'image/png' });
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, blob: () => Promise.resolve(blob) }) as unknown as typeof fetch;
    const got = await connectedApi().chat.fetchUpload('c1/img 1.png');
    expect(got).toBe(blob);
    const [call] = requestsTo('/api/chat/uploads/');
    expect(String(call[0])).toContain('/api/chat/uploads/c1/img%201.png');
    expect((call[1].headers as Record<string, string>).Authorization).toBe('Bearer tok');
  });

  it('throws on a non-2xx response', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 403, blob: () => Promise.resolve(new Blob()) }) as unknown as typeof fetch;
    await expect(connectedApi().chat.fetchUpload('c1/x.png')).rejects.toThrow('403');
  });

  it('still serves the flat ref of an upload from before per-channel scoping', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, blob: () => Promise.resolve(new Blob()) }) as unknown as typeof fetch;
    await connectedApi().chat.fetchUpload('img-123.png');
    expect(String(requestsTo('/api/chat/uploads/')[0][0])).toContain('/api/chat/uploads/img-123.png');
  });

  it('refuses a ref that is not <channelId>/<filename> before any request is made', async () => {
    global.fetch = vi.fn() as unknown as typeof fetch;
    const api = connectedApi();
    for (const ref of ['../../etc/passwd', 'c1/../x.png', 'c1/a/b.png', 'c 1/x.png', 'c1\\x.png', 'c1/', '']) {
      await expect(api.chat.fetchUpload(ref)).rejects.toThrow('Invalid upload ref');
    }
    expect(requestsTo('/api/chat/uploads/')).toHaveLength(0);
  });
});
