/**
 * useOpenPullRequest — open a pull request in RunHQ rather than on GitHub.
 *
 * Selects the project's Git tab and pushes the PR's deep link
 * (`buildPullRequestPath`), so `GitView` lands on the Pull Requests sub-tab with
 * that PR's diff open. The one way every "PR #N" affordance (job header, task
 * panel) goes there, so a PR's in-app address is spelled once.
 *
 * `openBranch` is its sibling for a branch's commits (Branches sub-tab, that
 * branch selected) — the "View commits on <branch>" rows.
 */
import { useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useConnectionStore, useTabStore } from '@runhq/ui';
import { buildBranchCommitsPath, buildPullRequestPath } from './serverPath';

export interface OpenPullRequest {
  /** The PR's in-app URL, for an `<a href>`; null with no connected workspace. */
  pathOf: (projectId: string, prNumber: number) => string | null;
  open: (projectId: string, prNumber: number) => void;
  /** Open a branch's commits in the project's Git tab. */
  openBranch: (projectId: string, branch: string) => void;
}

export function useOpenPullRequest(): OpenPullRequest {
  const navigate = useNavigate();
  const serverId = useConnectionStore((s) => s.serverId);

  const pathOf = useCallback(
    (projectId: string, prNumber: number) => (serverId ? buildPullRequestPath(serverId, projectId, prNumber) : null),
    [serverId],
  );

  const open = useCallback((projectId: string, prNumber: number) => {
    if (!serverId) return;
    useTabStore.getState().selectTab(projectId, 'commits');
    navigate(buildPullRequestPath(serverId, projectId, prNumber));
  }, [serverId, navigate]);

  const openBranch = useCallback((projectId: string, branch: string) => {
    if (!serverId) return;
    useTabStore.getState().selectTab(projectId, 'commits');
    navigate(buildBranchCommitsPath(serverId, projectId, branch));
  }, [serverId, navigate]);

  return { pathOf, open, openBranch };
}
