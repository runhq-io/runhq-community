// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { useAuthStore, useServerStore } from '@runhq/ui';
import { useProjectGithub } from './useProjectGithub';
import { stubPlatform } from '../test/platformStub';
import { mockFetch, signInToWorkspace, stubServer } from './useProjectGithub.testing';

const API = 'https://api.runhq.test';
beforeAll(() => stubPlatform({ apiUrl: API }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useAuthStore.setState({ token: null } as never);
  useServerStore.setState({ currentServerId: null } as never);
});

describe('useProjectGithub', () => {
  it('loads the link state on mount', async () => {
    stubServer();
    mockFetch({ '/github': { status: 200, body: { success: true, data: { installationId: 5, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main', linkedAt: 1, linkedByUserId: 'u' } } } });
    const { result } = renderHook(() => useProjectGithub('p1'));
    await act(async () => {});
    expect(result.current.link?.repoName).toBe('app');
  });

  // Regression: a workspace refusing an expired session answered the link
  // read with 401, which came back as `null` — "not linked" — and the settings
  // page offered to link a project that was linked all along.
  it('a refused link read is an error, not "not linked"', async () => {
    stubServer();
    mockFetch({ '/projects/p1/github': { status: 401, body: { success: false, error: 'Invalid or expired token' } } });
    const { result } = renderHook(() => useProjectGithub('p1'));
    await act(async () => {});
    expect(result.current.link).toBeNull();
    expect(result.current.loadError).toBe('Invalid or expired token');
  });

  it('a refused re-read keeps the link it already had', async () => {
    stubServer();
    const linked = { installationId: 5, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main', linkedAt: 1, linkedByUserId: 'u' };
    mockFetch({ '/projects/p1/github': { status: 200, body: { success: true, data: linked } } });
    const { result } = renderHook(() => useProjectGithub('p1'));
    await act(async () => {});
    expect(result.current.link?.repoName).toBe('app');

    mockFetch({ '/projects/p1/github': { status: 401, body: { success: false, error: 'Invalid or expired token' } } });
    await act(async () => { await result.current.reload(); });
    expect(result.current.link?.repoName).toBe('app');
    expect(result.current.loadError).toBe('Invalid or expired token');

    mockFetch({ '/projects/p1/github': { status: 200, body: { success: true, data: null } } });
    await act(async () => { await result.current.reload(); });
    expect(result.current.link).toBeNull();
    expect(result.current.loadError).toBeNull();
  });

  it('a different project never shows the previous project’s link', async () => {
    stubServer();
    mockFetch({ '/projects/p1/github': { status: 200, body: { success: true, data: { installationId: 5, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main', linkedAt: 1, linkedByUserId: 'u' } } } });
    const { result, rerender } = renderHook(({ id }) => useProjectGithub(id), { initialProps: { id: 'p1' } });
    await act(async () => {});
    expect(result.current.link?.repoName).toBe('app');

    mockFetch({ '/projects/p2/github': { status: 401, body: { success: false, error: 'Invalid or expired token' } } });
    rerender({ id: 'p2' });
    await act(async () => {});
    expect(result.current.link).toBeNull();
    expect(result.current.loadError).toBe('Invalid or expired token');
  });

  it('fetchPullRequest hits the single-PR endpoint (deep-link fast path)', async () => {
    stubServer();
    const fetchSpy = vi.fn().mockResolvedValue({ ok: true, status: 200, json: () => Promise.resolve({ success: true, data: { number: 11, title: 'Target', state: 'merged' } }), text: () => Promise.resolve('') } as Response);
    vi.stubGlobal('fetch', fetchSpy);
    const { result } = renderHook(() => useProjectGithub('p1'));
    await act(async () => {});
    let pr: any;
    await act(async () => { pr = await result.current.fetchPullRequest(11); });
    expect(pr.number).toBe(11);
    const call = fetchSpy.mock.calls.find((c) => String(c[0]).includes('/projects/p1/github/pulls/11'));
    expect(call).toBeTruthy();
  });

});
