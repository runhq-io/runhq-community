// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

const fetchProjectLink = vi.fn();
vi.mock('../api/githubApi', () => ({
  fetchProjectLink: (projectId: string) => fetchProjectLink(projectId),
}));

import { useProjectGithubLinked } from './useProjectGithubLinked';

describe('useProjectGithubLinked', () => {
  beforeEach(() => {
    fetchProjectLink.mockReset();
  });

  it('starts in a loading state', () => {
    fetchProjectLink.mockReturnValue(new Promise(() => {})); // never resolves
    const { result } = renderHook(() => useProjectGithubLinked('p1'));
    expect(result.current.loading).toBe(true);
    expect(result.current.linked).toBe(false);
  });

  it('reports linked=true once a link is returned', async () => {
    fetchProjectLink.mockResolvedValue({ installationId: 1, repoOwner: 'o', repoName: 'r' });
    const { result } = renderHook(() => useProjectGithubLinked('p1'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.linked).toBe(true);
  });

  it('reports linked=false when there is no link', async () => {
    fetchProjectLink.mockResolvedValue(null);
    const { result } = renderHook(() => useProjectGithubLinked('p1'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.linked).toBe(false);
  });

  it('treats a fetch failure as not linked', async () => {
    fetchProjectLink.mockRejectedValue(new Error('boom'));
    const { result } = renderHook(() => useProjectGithubLinked('p1'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.linked).toBe(false);
  });

  it('reads again on `reread`, keeping the held answer until the new one is in', async () => {
    fetchProjectLink.mockResolvedValueOnce(null);
    const { result, rerender } = renderHook(({ n }) => useProjectGithubLinked('p1', n), { initialProps: { n: 0 } });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.linked).toBe(false);

    let resolve!: (link: unknown) => void;
    fetchProjectLink.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
    rerender({ n: 1 });
    expect(fetchProjectLink).toHaveBeenCalledTimes(2);
    expect(result.current.loading).toBe(false);
    resolve({ installationId: 1, repoOwner: 'o', repoName: 'r' });
    await waitFor(() => expect(result.current.linked).toBe(true));
  });
});
