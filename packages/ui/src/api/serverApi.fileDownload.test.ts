/**
 * The name a downloaded file is SAVED under.
 *
 * The browser never sees the response directly — these helpers fetch the bytes
 * with an Authorization header and hand the caller a Blob plus a name, which
 * the Files tab puts on `<a download>`. So whatever this layer reads out of
 * `Content-Disposition` is the name on the user's disk.
 *
 * A non-ASCII name cannot travel in `filename` at all (a header value is one
 * byte per character); it arrives in `filename*`, and the old greedy
 * `/filename="(.+)"/` here could not see it. See
 * `packages/protocol/src/contentDisposition.ts`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { contentDispositionAttachment } from '@runhq/server-protocol';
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

/** The name from the bug report: an .xlsx whose stem is Korean. */
const KOREAN = 'DB읽기전용_전환대상_조사결과.xlsx';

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

/** A download response carrying exactly the header the server now sends. */
function respondWith(disposition: string) {
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    blob: () => Promise.resolve(new Blob(['bytes'])),
    headers: new Headers({ 'Content-Disposition': disposition }),
  }) as unknown as typeof fetch;
}

describe('files.downloadFile — the saved filename', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('recovers a Korean name from filename*', async () => {
    respondWith(contentDispositionAttachment(KOREAN));
    const res = await connectedApi().files.downloadFile(`/srv/docs/${KOREAN}`);
    expect(res.success).toBe(true);
    expect(res.fileName).toBe(KOREAN);
  });

  it('keeps reading a plain ASCII filename', async () => {
    respondWith('attachment; filename="report.csv"');
    expect((await connectedApi().files.downloadFile('/srv/report.csv')).fileName).toBe('report.csv');
  });

  it('falls back to the requested path when the server names nothing', async () => {
    respondWith('attachment');
    expect((await connectedApi().files.downloadFile('/srv/notes.txt')).fileName).toBe('notes.txt');
  });

  it('does the same for an agent workspace download', async () => {
    respondWith(contentDispositionAttachment(KOREAN));
    const res = await connectedApi().files.downloadAgentFile('a1', `docs/${KOREAN}`);
    expect(res.fileName).toBe(KOREAN);
  });
});
