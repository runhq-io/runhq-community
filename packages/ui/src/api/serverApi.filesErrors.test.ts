/**
 * What the Files bridge reports when the server refuses a request.
 *
 * The routes answer `{ success: false, error: '<reason>' }`; the bridge passed
 * the whole body on as the error, so the Files pane (web and mobile) showed
 * `{"success":false,"error":"Invalid path"}` instead of `Invalid path`.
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
 * A connected api, without a server.
 *
 * `connect()` sets the URL synchronously and only then opens the socket, so a
 * WebSocket that does nothing is enough to make the HTTP helpers usable — and
 * they are all this file is about.
 */
function connectedApi() {
  (globalThis as { WebSocket?: unknown }).WebSocket = class {
    onopen: unknown;
    onclose: unknown;
    onerror: unknown;
    onmessage: unknown;
    readyState = 0;
    send() {}
    close() {}
    addEventListener() {}
    removeEventListener() {}
  } as never;
  const api = initServerApi();
  void api.connection.connect('https://ws.test', 'tok');
  return api;
}


/** A refusal as the server sends it: `{ success: false, error }` with a 4xx. */
function refuse(status: number, body: string) {
  global.fetch = vi.fn().mockResolvedValue({
    ok: false,
    status,
    text: () => Promise.resolve(body),
    json: () => Promise.resolve(JSON.parse(body)),
  }) as unknown as typeof fetch;
}

describe('files.* — a refused request names the reason, not the response body', () => {
  beforeEach(() => vi.restoreAllMocks());

  it("listFiles reports the server's error message", async () => {
    refuse(400, '{"success":false,"error":"Invalid path"}');
    expect(await connectedApi().files.listFiles('c1', '/abs')).toEqual({ success: false, error: 'Invalid path' });
  });

  it("listDir reports the server's error message", async () => {
    refuse(404, '{"success":false,"error":"Directory not found"}');
    expect(await connectedApi().files.listDir('/nope')).toEqual({ success: false, error: 'Directory not found' });
  });

  it('deleteFile reports the server\'s error message', async () => {
    refuse(403, '{"success":false,"error":"Not allowed","code":"private"}');
    expect(await connectedApi().files.deleteFile('/x')).toEqual({ success: false, error: 'Not allowed' });
  });

  it('a body that is not the JSON shape is passed on as text', async () => {
    refuse(502, 'Bad gateway');
    expect(await connectedApi().files.listDir('/x')).toEqual({ success: false, error: 'Bad gateway' });
  });

  it('an empty body falls back to the status', async () => {
    refuse(500, '');
    expect(await connectedApi().files.listDir('/x')).toEqual({ success: false, error: 'HTTP 500' });
  });
});
