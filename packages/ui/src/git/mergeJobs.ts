/**
 * Merge several jobs' pull requests at once — the job list's group "Merge"
 * (right-click on a Shift/Ctrl-click selection).
 *
 * WHICH jobs it merges is the job header's own Merge button, asked of each job
 * from the shared caches: an open, ready (not draft) pull request on a branch
 * that is not already in base, both inputs actually loaded — `JobView`'s
 * `canMerge`. A job whose pull request is a draft, closed, merged, or not known
 * yet is simply not merged; nothing is asked of it.
 *
 * HOW each one merges is the header's routine, minus the view: through
 * {@link runPrMerge}, so the PR's spinner and any failure show on every surface
 * that draws it (the job header's "Merge failed" chip included), then the
 * optimistic `markMerged` and the base-checkout reconciliation the merge
 * reported. The merges run ONE AT A TIME, in the order given: each merge moves
 * the base branch, and GitHub refuses a merge whose base moved under it.
 */
import type { Job, MergePullRequestResult, RepoPullRequest } from '@runhq/server-protocol';
import { useBranchStatusStore, branchKey, pickHeaderPr } from './branchStatusStore';
import { useBaseBranchSyncStore } from './baseBranchSyncStore';
import { githubCall } from './githubApi';
import { runPrMerge } from './prMergeStore';
import type { MergeMethod } from './mergeMethods';
import { useConnectionStore } from '../stores/connectionStore';
import { useJobNoticeStore, jobConfirmText, jobCountText, type JobConfirmTranslate } from '../jobs/jobConfirm';

/** One job's pull request, as a group merge needs it. */
export interface JobMergeTarget {
  jobId: string;
  projectId: string;
  gitBranch: string;
  pr: Pick<RepoPullRequest, 'number' | 'baseRef' | 'headRef'>;
}

type BranchCaches = Pick<ReturnType<typeof useBranchStatusStore.getState>, 'pulls' | 'branches'>;

/**
 * The pull request this job's Merge button would merge right now, or null when
 * it would offer none. Pure over the branch caches the job list keeps warm.
 */
export function jobMergeTarget(
  job: Pick<Job, 'id' | 'projectId' | 'gitBranch'>,
  caches: BranchCaches,
): JobMergeTarget | null {
  const { projectId, gitBranch } = job;
  if (!projectId || !gitBranch) return null;
  const pulls = caches.pulls.get(projectId);
  const status = caches.branches.get(branchKey(projectId, gitBranch))?.status ?? null;
  // Both inputs known (the header's `mergeControlsReady`): an unread branch
  // status cannot rule out "already in base".
  if (pulls?.fetchedAt == null || !status) return null;
  const pr = pickHeaderPr(pulls.byHeadRef.get(gitBranch));
  if (!pr || pr.state !== 'open' || pr.isDraft || status.mergedIntoBase === true) return null;
  return { jobId: job.id, projectId, gitBranch, pr: { number: pr.number, baseRef: pr.baseRef, headRef: pr.headRef } };
}

/**
 * Merge each target's pull request in turn. Never rejects. A PR that fails
 * keeps its reason on its own Merge button, and the ones that failed are
 * reported in ONE queued notice; a PR somebody is already merging is left to
 * that merge.
 */
export async function mergeJobs(
  targets: readonly JobMergeTarget[],
  t: JobConfirmTranslate,
  method: MergeMethod = 'merge',
): Promise<void> {
  const serverId = useConnectionStore.getState().serverId;
  let failed = 0;
  for (const target of targets) {
    const { projectId, gitBranch, pr } = target;
    const outcome = await runPrMerge({ serverId, projectId, prNumber: pr.number }, async () => {
      const res = await githubCall<MergePullRequestResult>(
        'POST',
        `/api/projects/${projectId}/github/pulls/${pr.number}/merge`,
        { method, baseRef: pr.baseRef, headRef: pr.headRef },
      );
      if (!res?.merged) throw new Error(res?.message || 'GitHub refused the merge');
      return res;
    });
    if (outcome.status === 'busy') continue;
    if (outcome.status === 'failed') { failed += 1; continue; }
    useBranchStatusStore.getState().markMerged(projectId, gitBranch, pr.number);
    if (outcome.result.baseSync) {
      useBaseBranchSyncStore.getState().apply(
        { projectId, trigger: 'pr_merged', sync: outcome.result.baseSync, branch: gitBranch },
        { live: true },
      );
    }
  }
  if (failed === 0) return;
  const notice = {
    title: jobConfirmText(t, 'mergeJobsTitle'),
    message: jobConfirmText(t, 'mergeJobsFailed', { failed: String(failed), jobs: jobCountText(t, targets.length) }),
  };
  useJobNoticeStore.setState((s) => ({ notices: [...s.notices, notice] }));
}
