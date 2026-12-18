/**
 * Dragging a job onto another member's group posts /jobs/:id/owner. The server
 * refuses it (403) unless the member may manage that job; the bridge returned
 * null for that, so the store kept the optimistic regroup on screen.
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


describe('jobs.setOwner', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('rejects with the server reason when the reassignment is refused', async () => {
    const api = connectedApi();
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      json: () => Promise.resolve({ success: false, error: 'Missing permission: manage_jobs' }),
    }) as never;

    await expect(api.jobs.setOwner('job_1', 'u1')).rejects.toThrow(/403 Missing permission: manage_jobs/);
  });

  it('returns the job when the server accepts it', async () => {
    const api = connectedApi();
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ success: true, data: { id: 'job_1', ownerUserId: 'u1' } }),
    }) as never;

    await expect(api.jobs.setOwner('job_1', 'u1')).resolves.toEqual({ id: 'job_1', ownerUserId: 'u1' });
  });
});
