/**
 * Approval gates over HTTP: the list is filtered by query, an answer posts its
 * decision, and a refusal carries the server's words and status (a 404 means
 * "no longer waiting", which the hook re-reads on).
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


describe('agentApprovals', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('lists with the project/job filter as the query', async () => {
    const api = connectedApi();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: [{ id: 'a1' }] }) });
    global.fetch = fetchMock as never;
    expect(await api.agentApprovals.list({ projectId: 'p1', jobId: 'j1' })).toEqual([{ id: 'a1' }]);
    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.pathname).toBe('/api/agent-approvals');
    expect(url.searchParams.get('projectId')).toBe('p1');
    expect(url.searchParams.get('jobId')).toBe('j1');
  });

  it('posts the decision', async () => {
    const api = connectedApi();
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ success: true }) });
    global.fetch = fetchMock as never;
    await api.agentApprovals.answer('a 1', 'allowAlways');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(new URL(url).pathname).toBe('/api/agent-approvals/a%201');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ decision: 'allowAlways' });
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
  });

  it('rejects with the server reason and status', async () => {
    const api = connectedApi();
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 404, json: () => Promise.resolve({ success: false, error: 'That approval is no longer waiting' }) }) as never;
    await expect(api.agentApprovals.answer('a1', 'deny')).rejects.toMatchObject({ message: 'That approval is no longer waiting', status: 404 });
  });
});
