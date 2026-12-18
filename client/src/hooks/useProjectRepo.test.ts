// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useProjectRepo } from './useProjectRepo';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function stubServer() {
  (window as any).server = {
    connection: {
      serverUrl: 'http://test-server',
      getToken: () => 'test-token',
      // Mirror serverApi's machine-routed request helpers (with a machine pin).
      buildUrl: (path: string) => `http://test-server${path}?fly_instance_id=m1`,
      getHeaders: (contentType?: string) => ({
        Authorization: 'Bearer test-token',
        'fly-force-instance-id': 'm1',
        ...(contentType ? { 'Content-Type': contentType } : {}),
      }),
    },
  };
}
function mockFetch(map: Record<string, { status: number; body: any }>) {
  vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => {
    const key = Object.keys(map).find((k) => url.includes(k));
    const resp = key ? map[key] : { status: 404, body: {} };
    return Promise.resolve({
      ok: resp.status >= 200 && resp.status < 300,
      status: resp.status,
      json: () => Promise.resolve(resp.body),
      text: () => Promise.resolve(JSON.stringify(resp.body)),
    } as Response);
  }));
}

describe('useProjectRepo', () => {
  it('loads status on mount', async () => {
    stubServer();
    mockFetch({
      '/repo/status': { status: 200, body: { success: true, data: { isGitRepo: true, currentBranch: 'main', head: 'abc' } } },
    });
    const { result } = renderHook(() => useProjectRepo('p1'));
    await act(async () => {});
    expect(result.current.status?.isGitRepo).toBe(true);
    expect(result.current.status?.currentBranch).toBe('main');
  });

  it('pins repo requests to the workspace machine (fly instance id) so they do not round-robin', async () => {
    stubServer();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true, status: 200,
      json: () => Promise.resolve({ success: true, data: { isGitRepo: true, currentBranch: 'main', head: 'abc' } }),
      text: () => Promise.resolve('{}'),
    } as Response);
    vi.stubGlobal('fetch', fetchMock);

    const { result } = renderHook(() => useProjectRepo('p1'));
    await act(async () => {});
    await act(async () => { await result.current.fetchWorktrees(); });

    const worktreeCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/repo/worktrees'));
    expect(worktreeCall).toBeDefined();
    const [url, init] = worktreeCall!;
    // URL carries the fly_instance_id routing param and the request the pin header.
    expect(String(url)).toContain('fly_instance_id=m1');
    expect((init as RequestInit).headers).toMatchObject({ 'fly-force-instance-id': 'm1' });
  });

  it('fetchCommits returns parsed commit list', async () => {
    stubServer();
    mockFetch({
      '/repo/status': { status: 200, body: { success: true, data: { isGitRepo: true, currentBranch: 'main', head: 'abc' } } },
      '/repo/commits': { status: 200, body: { success: true, data: [{ sha: 'abc', shortSha: 'abc', author: 'T', email: 't@example.com', timestamp: 1, parents: [], subject: 'hi' }] } },
    });
    const { result } = renderHook(() => useProjectRepo('p1'));
    await act(async () => {});
    let commits: any;
    await act(async () => { commits = await result.current.fetchCommits(); });
    expect(commits).toHaveLength(1);
    expect(commits[0].subject).toBe('hi');
  });
});
