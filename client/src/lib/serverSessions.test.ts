import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/env', () => ({ API_URL: 'https://cloud.test' }));
// The mint goes through authedFetch (cloud Bearer injection + refresh-on-401
// are covered by authedFetch.test.ts); passthrough to the stubbed global fetch.
// `cookie`: the workspace session is the browser's cookie (Community's configureCookieSession).
const session = vi.hoisted(() => ({ cookie: null as Record<string, string> | null }));
vi.mock('@runhq/ui', () => ({
  authedFetch: (input: any, init?: any) => (globalThis.fetch as any)(input, init),
  cookieSessionHeaders: () => session.cookie,
}));
const loadSingleServer = vi.hoisted(() => vi.fn());
vi.mock('@runhq/ui/edition/singleServer', () => ({ loadSingleServer }));

import { getWorkspaceConn, resetWorkspaceConnCache } from './serverSessions';

const fetchMock = vi.fn();

function sessionResponse(over: Partial<{ serverSessionToken: string; machineId: string | null; serverUrl: string | null; expiresIn: number }> = {}) {
  return {
    ok: true,
    json: async () => ({
      serverSessionToken: 'sess-jwt',
      machineId: 'mach-1',
      serverUrl: 'https://ws1.example.test',
      expiresIn: 3600,
      ...over,
    }),
  };
}

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  resetWorkspaceConnCache();
  session.cookie = null;
  loadSingleServer.mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('getWorkspaceConn', () => {
  it('mints a session and builds pinned URLs/headers', async () => {
    fetchMock.mockResolvedValue(sessionResponse());
    const conn = await getWorkspaceConn('srv1');

    expect(fetchMock).toHaveBeenCalledWith(
      'https://cloud.test/api/servers/srv1/session',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(conn.serverUrl).toBe('https://ws1.example.test');
    expect(conn.buildUrl('/api/tanks/p1')).toBe('https://ws1.example.test/api/tanks/p1?fly_instance_id=mach-1');
    expect(conn.buildUrl('/api/jobs?tankId=p1')).toBe('https://ws1.example.test/api/jobs?tankId=p1&fly_instance_id=mach-1');
    const headers = conn.getHeaders('application/json');
    expect(headers.Authorization).toBe('Bearer sess-jwt');
    expect(headers['fly-force-instance-id']).toBe('mach-1');
    expect(headers['Content-Type']).toBe('application/json');
  });

  it('omits the routing pin when the session has no machineId', async () => {
    fetchMock.mockResolvedValue(sessionResponse({ machineId: null }));
    const conn = await getWorkspaceConn('srv1');
    expect(conn.buildUrl('/api/tanks/p1')).toBe('https://ws1.example.test/api/tanks/p1');
    expect(conn.getHeaders()['fly-force-instance-id']).toBeUndefined();
  });

  it('caches per server and dedupes concurrent mints', async () => {
    fetchMock.mockResolvedValue(sessionResponse());
    const [a, b] = await Promise.all([getWorkspaceConn('srv1'), getWorkspaceConn('srv1')]);
    expect(a).toBe(b);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await getWorkspaceConn('srv1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await getWorkspaceConn('srv2');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('re-mints after expiry', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(sessionResponse({ expiresIn: 120 }));
    await getWorkspaceConn('srv1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // 120s minus the 60s safety margin: still valid at +59s, expired at +61s.
    vi.advanceTimersByTime(59_000);
    await getWorkspaceConn('srv1');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2_000);
    await getWorkspaceConn('srv1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('throws the server error and does not cache failures', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({ error: 'Server is still provisioning' }) });
    await expect(getWorkspaceConn('srv1')).rejects.toThrow('Server is still provisioning');
    fetchMock.mockResolvedValueOnce(sessionResponse());
    const conn = await getWorkspaceConn('srv1');
    expect(conn.serverUrl).toBe('https://ws1.example.test');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('falls back to a missing serverUrl with a clear error', async () => {
    fetchMock.mockResolvedValue(sessionResponse({ serverUrl: null }));
    await expect(getWorkspaceConn('srv1')).rejects.toThrow(/no URL/i);
  });
});

describe('getWorkspaceConn on a cookie session (Community)', () => {
  it('is the one server, signed by the cookie’s CSRF header — nothing is minted', async () => {
    session.cookie = { 'X-RunHQ-CSRF': 'csrf-1' };
    loadSingleServer.mockResolvedValue({ id: 'srv1', name: 'HQ', url: 'http://hq.local', release: 'v1' });
    const conn = await getWorkspaceConn('srv1');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(conn.serverUrl).toBe('http://hq.local');
    expect(conn.buildUrl('/api/jobs')).toBe('http://hq.local/api/jobs');
    expect(conn.getHeaders('application/json')).toEqual({ 'X-RunHQ-CSRF': 'csrf-1', 'Content-Type': 'application/json' });
  });

  it('refuses a server that is not this one', async () => {
    session.cookie = { 'X-RunHQ-CSRF': 'csrf-1' };
    loadSingleServer.mockResolvedValue({ id: 'srv1', name: 'HQ', url: 'http://hq.local', release: 'v1' });
    await expect(getWorkspaceConn('other')).rejects.toThrow('Unknown server other');
  });
});
