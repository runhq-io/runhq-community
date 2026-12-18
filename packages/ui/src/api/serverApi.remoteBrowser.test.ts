/**
 * The remote browser calls never leave without a workspace to go to, and never answer a reply that is not the
 * workspace's with a bare status.
 *
 * Coming back from the browser helper's connect page reloads the app; Account settings › Remote browser asked before the connection
 * had an address, so the relative URL went to the app's own origin: its SPA fallback answered the list with
 * index.html and a 200, which the member saw as "HTTP 200" (and the pair got a 405) — nothing said what went wrong.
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

function stubSocket() {
  (globalThis as { WebSocket?: unknown }).WebSocket = class {
    readyState = 0;
    send() {}
    close() {}
    addEventListener() {}
    removeEventListener() {}
  } as never;
}

function calls(path: string): unknown[][] {
  return (global.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter((c) => String(c[0]).includes(path));
}

beforeEach(() => {
  stubSocket();
});

describe('serverApi.remoteBrowser', () => {
  it('refuses before the connection has an address, sending nothing', async () => {
    global.fetch = vi.fn(async () => new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html' } })) as never;
    const api = initServerApi();

    await expect(api.remoteBrowser.list()).rejects.toThrow('Not connected to the workspace yet');
    await expect(api.remoteBrowser.pair('https://helper.example/apps#a.b.c.d', '6670')).rejects.toThrow('Not connected to the workspace yet');
    expect(calls('/remote-browsers')).toHaveLength(0);
  });

  it('says what answered when it is not the workspace, never a bare "HTTP 200"', async () => {
    global.fetch = vi.fn(async () => new Response('<!doctype html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })) as never;
    const api = initServerApi();
    void api.connection.connect('https://ws.test', 'tok');

    await expect(api.remoteBrowser.list()).rejects.toThrow(
      "GET /api/remote-browsers got HTTP 200 (text/html; charset=utf-8), not the workspace's answer.",
    );
    expect(String(calls('/remote-browsers')[0]![0])).toMatch(/^https:\/\/ws\.test\/api\/remote-browsers/);
  });

  it("passes on the workspace's own refusal", async () => {
    global.fetch = vi.fn(async () => Response.json({ success: false, error: 'That link expired.' }, { status: 400 })) as never;
    const api = initServerApi();
    void api.connection.connect('https://ws.test', 'tok');

    await expect(api.remoteBrowser.pair('https://helper.example/apps#a.b.c.d', '6670')).rejects.toThrow('That link expired.');
  });
});
