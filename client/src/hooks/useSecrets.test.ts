// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useProjectSecrets, useServerSecrets } from './useSecrets';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// ── Test helpers ──────────────────────────────────────────────────────────────

/** The connection as serverApi installs it: the cloud's bearer token, or (`cookie`) Community's session cookie + CSRF header. */
function stubServer(session: 'bearer' | 'cookie' = 'bearer') {
  const auth: Record<string, string> = session === 'bearer' ? { Authorization: 'Bearer test-token' } : { 'X-RunHQ-CSRF': 'csrf-1' };
  (window as any).server = {
    connection: {
      serverUrl: 'http://test-server',
      getToken: () => (session === 'bearer' ? 'test-token' : ''),
      hasSession: () => true,
      buildUrl: (path: string) => `http://test-server${path}`,
      getHeaders: (contentType?: string) => ({ ...auth, ...(contentType ? { 'Content-Type': contentType } : {}) }),
    },
  };
}

function mockFetch(responses: Array<{ status: number; body: any }>) {
  let callIndex = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn().mockImplementation(() => {
      const resp = responses[callIndex] ?? responses[responses.length - 1];
      callIndex++;
      return Promise.resolve({
        ok: resp.status >= 200 && resp.status < 300,
        status: resp.status,
        json: () => Promise.resolve(resp.body),
        text: () => Promise.resolve(JSON.stringify(resp.body)),
      } as Response);
    }),
  );
}

// ── useProjectSecrets ─────────────────────────────────────────────────────────

describe('a cookie session (Community: no token)', () => {
  it('reads and saves with the CSRF header, never a bearer token', async () => {
    stubServer('cookie');
    mockFetch([
      { status: 200, body: { success: true, data: [] } },
      { status: 200, body: { success: true } },
      { status: 200, body: { success: true, data: [{ name: 'A', value: '1' }] } },
    ]);
    const { result } = renderHook(() => useProjectSecrets('proj1'));
    await act(async () => {});
    await act(async () => { await result.current.save([{ name: 'A', value: '1' }]); });
    const fetchMock = (globalThis as any).fetch as ReturnType<typeof vi.fn>;
    expect(fetchMock).toHaveBeenNthCalledWith(1, 'http://test-server/api/projects/proj1/secrets', { headers: { 'X-RunHQ-CSRF': 'csrf-1' } });
    expect(fetchMock).toHaveBeenNthCalledWith(2, 'http://test-server/api/projects/proj1/secrets', expect.objectContaining({
      method: 'PUT',
      headers: { 'X-RunHQ-CSRF': 'csrf-1', 'Content-Type': 'application/json' },
    }));
    expect(result.current.secrets).toEqual([{ name: 'A', value: '1' }]);
  });
});

describe('useProjectSecrets', () => {
  it('GET on mount populates secrets from data.data', async () => {
    stubServer();
    mockFetch([{ status: 200, body: { success: true, data: [{ name: 'GH_TOKEN', value: 'abc' }] } }]);

    const { result } = renderHook(() => useProjectSecrets('proj1'));

    await act(async () => {});

    expect(result.current.secrets).toEqual([{ name: 'GH_TOKEN', value: 'abc' }]);
    expect(result.current.loading).toBe(false);
    expect(result.current.warning).toBeNull();

    const fetchMock = (globalThis as any).fetch as ReturnType<typeof vi.fn>;
    expect(fetchMock).toHaveBeenCalledWith(
      'http://test-server/api/projects/proj1/secrets',
      expect.objectContaining({ headers: { Authorization: 'Bearer test-token' } }),
    );
  });

  it('409 response sets warning and secrets to []', async () => {
    stubServer();
    mockFetch([{
      status: 409,
      body: { success: false, error: 'Project proj2 has no folder — set a project folder before adding secrets.' },
    }]);

    const { result } = renderHook(() => useProjectSecrets('proj2'));
    await act(async () => {});

    expect(result.current.secrets).toEqual([]);
    expect(result.current.warning).toContain('no folder');
    expect(result.current.loading).toBe(false);
  });

  it('save PUTs the body and calls refresh (re-fetches) on success', async () => {
    stubServer();
    mockFetch([
      // Initial GET
      { status: 200, body: { success: true, data: [] } },
      // PUT response
      { status: 200, body: { success: true } },
      // Refresh GET after save
      { status: 200, body: { success: true, data: [{ name: 'NEW_KEY', value: 'val' }] } },
    ]);

    const { result } = renderHook(() => useProjectSecrets('proj3'));
    await act(async () => {});
    expect(result.current.secrets).toEqual([]);

    await act(async () => {
      await result.current.save([{ name: 'NEW_KEY', value: 'val' }]);
    });

    expect(result.current.secrets).toEqual([{ name: 'NEW_KEY', value: 'val' }]);

    const fetchMock = (globalThis as any).fetch as ReturnType<typeof vi.fn>;
    const putCall = fetchMock.mock.calls[1];
    expect(putCall[0]).toBe('http://test-server/api/projects/proj3/secrets');
    expect(putCall[1].method).toBe('PUT');
    expect(JSON.parse(putCall[1].body)).toEqual({ secrets: [{ name: 'NEW_KEY', value: 'val' }] });
  });

  it('save on 409 sets warning without throwing', async () => {
    stubServer();
    mockFetch([
      // Initial GET
      { status: 200, body: { success: true, data: [] } },
      // PUT → 409
      { status: 409, body: { success: false, error: 'No folder configured.' } },
    ]);

    const { result } = renderHook(() => useProjectSecrets('proj4'));
    await act(async () => {});

    await act(async () => {
      await result.current.save([{ name: 'A', value: 'b' }]);
    });

    expect(result.current.warning).toBe('No folder configured.');
  });
});

// ── useServerSecrets ──────────────────────────────────────────────────────────

describe('useServerSecrets', () => {
  it('GET on mount populates secrets', async () => {
    stubServer();
    mockFetch([{ status: 200, body: { success: true, data: [{ name: 'FLY_TOKEN', value: 'fly_xyz' }] } }]);

    const { result } = renderHook(() => useServerSecrets());
    await act(async () => {});

    expect(result.current.secrets).toEqual([{ name: 'FLY_TOKEN', value: 'fly_xyz' }]);
    expect(result.current.warning).toBeNull();

    const fetchMock = (globalThis as any).fetch as ReturnType<typeof vi.fn>;
    expect(fetchMock).toHaveBeenCalledWith(
      'http://test-server/api/server-secrets',
      expect.objectContaining({ headers: { Authorization: 'Bearer test-token' } }),
    );
  });

  it('save PUTs and refreshes on success', async () => {
    stubServer();
    mockFetch([
      { status: 200, body: { success: true, data: [] } },
      { status: 200, body: { success: true } },
      { status: 200, body: { success: true, data: [{ name: 'K', value: 'v' }] } },
    ]);

    const { result } = renderHook(() => useServerSecrets());
    await act(async () => {});

    await act(async () => {
      await result.current.save([{ name: 'K', value: 'v' }]);
    });

    expect(result.current.secrets).toEqual([{ name: 'K', value: 'v' }]);
    expect(result.current.warning).toBeNull();
  });

  it('warning stays null (no 409 path for server secrets)', async () => {
    stubServer();
    mockFetch([{ status: 200, body: { success: true, data: [] } }]);

    const { result } = renderHook(() => useServerSecrets());
    await act(async () => {});

    expect(result.current.warning).toBeNull();
  });
});
