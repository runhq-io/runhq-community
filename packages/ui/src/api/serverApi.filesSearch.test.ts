/**
 * The request the search box actually sends.
 *
 * This seam has been wrong before in a way both sides' tests missed: the pane
 * was tested with a mocked `searchFiles`, the route was tested with the params
 * it wanted, and the client meanwhile sent a parameter the server refused — so
 * every search 400'd and nothing failed. These tests pin the URL this layer
 * builds; `server/src/http/routes/files.search.test.ts` runs the same query
 * string against the real route.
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

/** The query string of the single search request the last call made
 *  (connect() also prefetches /api/init on the same socket; not counted). */
function requestedQuery(): URLSearchParams {
  const calls = (global.fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls
    .filter((c) => String(c[0]).includes('/files/search'));
  expect(calls).toHaveLength(1);
  return new URL(String(calls[0]![0])).searchParams;
}

describe('files.searchFiles — the request', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ success: true, data: { matches: [], truncated: false } }),
    }) as unknown as typeof fetch;
  });

  it('sends the project and the query, and nothing else, by default', async () => {
    await connectedApi().files.searchFiles('p1', 'feeRate');
    const q = requestedQuery();
    expect(q.get('projectId')).toBe('p1');
    expect(q.get('q')).toBe('feeRate');
    // The root is derived server-side. Sending one was the original bug: the
    // route refuses a caller-named root outright, so every search 400'd.
    expect(q.get('root')).toBeNull();
    expect([...q.keys()].sort()).toEqual(['projectId', 'q']);
  });

  it('names each modifier the way the route reads it', async () => {
    await connectedApi().files.searchFiles('p1', 'fee(Rate|Cap)', {
      regex: true,
      caseSensitive: true,
      wholeWord: true,
      glob: 'src, *.ts',
      exclude: 'dist, *.test.ts',
      limit: 50,
    });
    const q = requestedQuery();
    expect(Object.fromEntries(q)).toEqual({
      projectId: 'p1',
      q: 'fee(Rate|Cap)',
      regex: '1',
      case: '1',
      word: '1',
      glob: 'src, *.ts',
      exclude: 'dist, *.test.ts',
      limit: '50',
    });
  });

  it('leaves a modifier off entirely when it is not asked for', async () => {
    // `case=0` is not "off" to a route that reads `=== '1'`, but sending it at
    // all makes a server-side default impossible to distinguish from a choice.
    await connectedApi().files.searchFiles('p1', 'feeRate', {
      regex: false,
      caseSensitive: false,
      wholeWord: false,
      glob: '',
      exclude: '',
    });
    expect([...requestedQuery().keys()].sort()).toEqual(['projectId', 'q']);
  });
});

describe('files.searchFiles — the response', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('carries the highlight ranges and the line window through to the caller', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          success: true,
          data: {
            matches: [
              { file: 'src/fees.ts', line: 3, content: 'feeRate', ranges: [{ start: 0, end: 7 }], contentOffset: 4800 },
            ],
            truncated: true,
          },
        }),
    }) as unknown as typeof fetch;

    const res = await connectedApi().files.searchFiles('p1', 'feeRate');
    expect(res.success).toBe(true);
    expect(res.matches).toEqual([
      { file: 'src/fees.ts', line: 3, content: 'feeRate', ranges: [{ start: 0, end: 7 }], contentOffset: 4800 },
    ]);
    expect(res.truncated).toBe(true);
  });

  it('reports the server error rather than an empty result set', async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: () => Promise.resolve({ success: false, error: 'Invalid regular expression: (' }),
    }) as unknown as typeof fetch;

    const res = await connectedApi().files.searchFiles('p1', 'fee(', { regex: true });
    expect(res.success).toBe(false);
    expect(res.error).toBe('Invalid regular expression: (');
  });
});
