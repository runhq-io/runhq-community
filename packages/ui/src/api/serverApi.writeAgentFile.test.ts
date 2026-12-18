/**
 * `files.writeAgentFile` — the write behind the chat composer's attach, the
 * Claude Code composer's attach, and the Files panel's new/edit/upload.
 *
 * Its body once named `expectedHash`, a variable only `writeFile` declares
 * (stale-write protection is the editor's, over `/files/write`), so every call
 * threw `ReferenceError: expectedHash is not defined` inside its own try and
 * the composer showed that as the upload error.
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

describe('files.writeAgentFile', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('posts the file to the agent write route and reports success', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ success: true }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const result = await connectedApi().files.writeAgentFile('agent-1', 'uploads/shot.png', 'aGVsbG8=', 'base64');

    expect(result).toEqual({ success: true });
    // Connecting makes its own requests; pick out the write.
    const writes = (fetchMock.mock.calls as [string, RequestInit][])
      .filter(([url]) => url.includes('/api/agents/agent-1/files/write'));
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0][1].body as string)).toEqual({ path: 'uploads/shot.png', content: 'aGVsbG8=', encoding: 'base64' });
  });
});
