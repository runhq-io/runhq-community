import { useState, useCallback, useEffect } from 'react';
import type { RepoStatus, RepoCommit, RepoBranches, RepoBranchSummary, RepoCommitDiff, RepoTree, RepoPaths, RepoBlob, RepoWorktrees, RepoWorktreeDeleteResult } from '@runhq/server-protocol';
import { requestJson, mutateJson, RepoRequestError } from './repoApi';

// The request helpers moved to `api/repoApi` so the branch-status store can share
// the machine-routing pin (see that module). Re-exported here because `GitView`
// and its tests import `RepoRequestError` from this hook.
export { RepoRequestError };

export function useProjectRepo(projectId: string) {
  const [status, setStatus] = useState<RepoStatus | null>(null);
  const [loading, setLoading] = useState(true);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      const data = await requestJson<RepoStatus>(`/api/projects/${projectId}/repo/status`);
      setStatus(data);
    } catch {
      // Status is a best-effort signal; a failure here just means "unknown".
      setStatus(null);
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => { void loadStatus(); }, [loadStatus]);

  const fetchCommits = useCallback(
    (opts?: { branch?: string; limit?: number }) =>
      requestJson<RepoCommit[]>(
        `/api/projects/${projectId}/repo/commits?limit=${opts?.limit ?? 50}` +
          (opts?.branch ? `&branch=${encodeURIComponent(opts.branch)}` : ''),
      ).then((d) => d ?? []),
    [projectId],
  );

  const fetchBranches = useCallback(
    () => requestJson<RepoBranches>(`/api/projects/${projectId}/repo/branches`),
    [projectId],
  );

  const fetchBranchSummary = useCallback(
    (branch: string) =>
      requestJson<RepoBranchSummary>(
        `/api/projects/${projectId}/repo/branch-summary?branch=${encodeURIComponent(branch)}`,
      ),
    [projectId],
  );

  const fetchDiff = useCallback(
    (sha: string) => requestJson<RepoCommitDiff>(`/api/projects/${projectId}/repo/commits/${sha}/diff`),
    [projectId],
  );

  // --- Browsing code AT a ref (not a diff of it) ---------------------------
  // `ref` and `path` go as query params so branch names and paths containing
  // `/` need no route escaping, mirroring the commits endpoint.

  /** List one directory of the repo at `ref`. `path` omitted lists the root. */
  const fetchTree = useCallback(
    (ref: string, path = '') =>
      requestJson<RepoTree>(
        `/api/projects/${projectId}/repo/tree?ref=${encodeURIComponent(ref)}` +
          (path ? `&path=${encodeURIComponent(path)}` : ''),
      ),
    [projectId],
  );

  /** Every file path at `ref` — the "go to file" index. */
  const fetchPaths = useCallback(
    (ref: string) =>
      requestJson<RepoPaths>(`/api/projects/${projectId}/repo/paths?ref=${encodeURIComponent(ref)}`),
    [projectId],
  );

  /** Read one file at `ref`. */
  const fetchBlob = useCallback(
    (ref: string, path: string) =>
      requestJson<RepoBlob>(
        `/api/projects/${projectId}/repo/blob?ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(path)}`,
      ),
    [projectId],
  );

  const fetchWorktrees = useCallback(
    () => requestJson<RepoWorktrees>(`/api/projects/${projectId}/repo/worktrees`).then((d) => d ?? { worktrees: [] }),
    [projectId],
  );

  const deleteWorktrees = useCallback(
    (branches: string[]) =>
      mutateJson<RepoWorktreeDeleteResult>(
        `/api/projects/${projectId}/repo/worktrees`,
        'DELETE',
        { branches },
      ).then((d) => d ?? { deleted: [], failed: [] }),
    [projectId],
  );

  return { status, loading, reloadStatus: loadStatus, fetchCommits, fetchBranches, fetchBranchSummary, fetchDiff, fetchTree, fetchPaths, fetchBlob, fetchWorktrees, deleteWorktrees };
}
