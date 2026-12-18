import { useState, useCallback, useEffect } from 'react';
import type { ProjectGithubLink, RepoPullRequest, RepoCommitDiff, PrAudit, MergePullRequestResult } from '@runhq/server-protocol';
import {
  githubCall, fetchInstallUrl, fetchInstallations, fetchUserInstallations,
  associateInstallation, fetchRepos, fetchProjectLink, linkProjectRepo, unlinkProjectRepo,
  setProjectAutoAudit, setProjectAutoFix, setProjectAutoResolveConflicts, setProjectAutoMerge, setProjectAutoSyncBase,
  type LinkRepoBody,
} from './githubApi';

export type { GithubInstallation, GithubRepo } from './githubApi';

/**
 * Result of POST .../audit/fix: either the coder was driven on an existing job
 * (jobId/channelId), or no job exists yet and the caller must assign an agent to
 * the audited PR's task (needsAgent + todoId).
 */
export type AuditFixResult =
  | { jobId: string; channelId: string; dispatched: boolean }
  | { needsAgent: true; todoId: string };

/**
 * Result of POST .../resolve-conflicts: same shape as {@link AuditFixResult} —
 * either the coder was driven on an existing job, or an agent must be assigned
 * to the PR's task first.
 */
export type ResolveConflictsResult =
  | { jobId: string; channelId: string; dispatched: boolean }
  | { needsAgent: true; todoId: string }
  /** Base sync only: re-measured, the local base is current — nothing was sent. */
  | { alreadyCurrent: true };

/**
 * Project-scoped GitHub state (the link + PR operations). The stateless
 * account/repo browsing functions live in `api/githubApi` (shared with
 * {@link GithubRepoPicker}) and are re-exposed here unchanged.
 */
/**
 * Hand the local base-branch reconciliation to a coder, after a move the
 * workspace could not fast-forward. Standalone so a surface that is not
 * project-scoped GitHub state (the broadcast alert) can fire it without
 * mounting the whole hook.
 *
 * `jobId` names the job to drive outright — the caller knows which job its
 * button belongs to, and re-deriving one from a branch name gets it wrong (the
 * newest job on a branch is not always that one, and the same branch can carry
 * several jobs). `branch` remains the fallback the workspace resolves from when
 * no ID is given, or when the ID names no usable job: the merged PR's head for
 * a surface that has only that.
 */
export function requestProjectBaseSync(
  projectId: string, baseBranch: string, outcome: string, branch?: string, jobId?: string,
): Promise<ResolveConflictsResult | null> {
  return githubCall<ResolveConflictsResult>('POST', `/api/projects/${projectId}/github/base-sync/resolve`, { baseBranch, outcome, branch, jobId });
}

export function useProjectGithub(projectId: string) {
  const [link, setLink] = useState<ProjectGithubLink | null>(null);
  const [loading, setLoading] = useState(true);
  // Why the link could not be READ — distinct from "not linked". A failed read
  // used to come back as `null`, the same value as an unlinked project, so a
  // workspace refusing an expired session drew a linked project as unlinked
  // and offered to link it again. On failure the last link
  // read stays as it was: the failure says nothing about the link.
  const [loadError, setLoadError] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      setLink(await fetchProjectLink(projectId));
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Couldn’t load the GitHub link');
    } finally {
      setLoading(false);
    }
  }, [projectId]);
  // A different project starts from nothing: what is kept across a failed
  // read is THIS project's last link, never another's.
  useEffect(() => {
    setLink(null);
    setLoadError(null);
    void reload();
  }, [reload]);

  const linkRepo = useCallback((body: LinkRepoBody) => linkProjectRepo(projectId, body).then(() => reload()), [projectId, reload]);
  const unlink = useCallback(() => unlinkProjectRepo(projectId).then(() => reload()), [projectId, reload]);

  const fetchPullRequests = useCallback((state: 'open' | 'closed' | 'all' = 'open') =>
    githubCall<RepoPullRequest[]>('GET', `/api/projects/${projectId}/github/pulls?state=${state}`).then((d) => d ?? []), [projectId]);
  // Single-PR fetch — one GitHub round-trip server-side, unlike the list above
  // which pages through the repo's entire PR history. Backs the `?pr=N`
  // deep-link fast path so the target PR renders before the list finishes.
  const fetchPullRequest = useCallback((n: number) =>
    githubCall<RepoPullRequest>('GET', `/api/projects/${projectId}/github/pulls/${n}`), [projectId]);
  const fetchPullRequestDiff = useCallback((n: number) =>
    githubCall<RepoCommitDiff>('GET', `/api/projects/${projectId}/github/pulls/${n}/diff`), [projectId]);
  // `baseRef` lets the server reconcile the workspace's LOCAL base-branch
  // checkout (fast-forward only) after GitHub merges — the PR object the UI is
  // acting on already knows which branch it targets.
  //
  // `headRef` lets the server push an authoritative `pr:linked` (state `merged`)
  // to EVERY connected viewer the instant the merge lands. Without it, other
  // clients keep a stale open-PR object until their next poll and can be offered
  // a Merge button for a pull request that is already merged. The PR's URL is
  // derived server-side from the linked repo — never sent from here, since it is
  // rendered as an `href` for every viewer.
  const mergePullRequest = useCallback((
    n: number,
    method: 'merge' | 'squash' | 'rebase' = 'merge',
    pr?: { baseRef?: string; headRef?: string },
  ) =>
    githubCall<MergePullRequestResult>('POST', `/api/projects/${projectId}/github/pulls/${n}/merge`, {
      method, baseRef: pr?.baseRef, headRef: pr?.headRef,
    }), [projectId]);
  const closePullRequest = useCallback((n: number) =>
    githubCall<{ closed: boolean; message: string }>('POST', `/api/projects/${projectId}/github/pulls/${n}/close`), [projectId]);

  const fetchPrAudits = useCallback(() =>
    githubCall<PrAudit[]>('GET', `/api/projects/${projectId}/github/audits`).then((d) => d ?? []), [projectId]);
  const runPrAudit = useCallback((n: number) =>
    githubCall<PrAudit>('POST', `/api/projects/${projectId}/github/pulls/${n}/audit`), [projectId]);
  // Reopen the job that produced PR #n and dispatch its coder to fix the audit
  // findings. When a reusable job exists, returns the reopened job + channel so
  // the caller can jump into the live coder chat. When no job exists but the
  // audited PR's task is known, returns { needsAgent, todoId } so the caller can
  // open the assign-agent flow; once that creates a job, calling this again
  // delivers the findings.
  const requestAuditFix = useCallback((n: number) =>
    githubCall<AuditFixResult>('POST', `/api/projects/${projectId}/github/pulls/${n}/audit/fix`), [projectId]);
  // Reopen the PR's job and dispatch its coder to resolve the branch's conflicts
  // with `baseBranch`, then push. Same reuse/cold-start contract as audit-fix.
  const requestConflictResolution = useCallback((n: number, branch: string, baseBranch?: string) =>
    githubCall<ResolveConflictsResult>('POST', `/api/projects/${projectId}/github/pulls/${n}/resolve-conflicts`, { branch, baseBranch }), [projectId]);
  // Reopen a coder and dispatch it to reconcile the workspace's LOCAL base
  // branch with origin after a move that couldn't be fast-forwarded locally.
  // `jobId` names the coder outright when the caller knows it; `branch` is the
  // merged job's own (head) branch, which the server resolves a coder from
  // otherwise — NOTHING runs on the base branch itself in the worktree
  // workflow. Same reuse/cold-start contract as resolve-conflicts.
  const requestBaseSync = useCallback((baseBranch: string, outcome: string, branch?: string, jobId?: string) =>
    requestProjectBaseSync(projectId, baseBranch, outcome, branch, jobId), [projectId]);
  const setAutoAudit = useCallback((enabled: boolean) =>
    setProjectAutoAudit(projectId, enabled).then(() => reload()), [projectId, reload]);
  const setAutoFix = useCallback((enabled: boolean) =>
    setProjectAutoFix(projectId, enabled).then(() => reload()), [projectId, reload]);
  const setAutoResolveConflicts = useCallback((enabled: boolean) =>
    setProjectAutoResolveConflicts(projectId, enabled).then(() => reload()), [projectId, reload]);
  const setAutoMerge = useCallback((enabled: boolean) =>
    setProjectAutoMerge(projectId, { enabled }).then(() => reload()), [projectId, reload]);
  /** Whose work merges itself: team members (`userIds`) and/or app users (`appUserIds`); an omitted list is left as it is. */
  const setAutoMergePeople = useCallback((people: { userIds?: string[]; appUserIds?: string[] }) =>
    setProjectAutoMerge(projectId, people).then(() => reload()), [projectId, reload]);
  const setAutoSyncBase = useCallback((enabled: boolean) =>
    setProjectAutoSyncBase(projectId, enabled).then(() => reload()), [projectId, reload]);

  return { link, loading, loadError, reload, fetchInstallUrl, fetchInstallations, fetchUserInstallations, associateInstallation, fetchRepos, linkRepo, unlink, fetchPullRequests, fetchPullRequest, fetchPullRequestDiff, mergePullRequest, closePullRequest, fetchPrAudits, runPrAudit, requestAuditFix, requestConflictResolution, requestBaseSync, setAutoAudit, setAutoFix, setAutoResolveConflicts, setAutoMerge, setAutoMergePeople, setAutoSyncBase };
}
