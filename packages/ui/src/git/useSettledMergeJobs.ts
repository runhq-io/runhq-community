/**
 * WHICH jobs have nothing left to merge — the branch half of "waiting to be
 * merged", and the web's answer to `ToolCountSources.mergeSettled`.
 *
 * The count pill and the Jobs strip ask a ticket question and a branch question
 * at once. The ticket half (`isTodoAwaitingHuman`: finished, with a branch) is
 * shared with the workspace server and the assistant and lives in the protocol.
 * The branch half cannot: whether a pull request is open, closed or landed is
 * held in this app's `branchStatusStore` — a project-scoped cache warmed for the
 * whole job list by {@link useJobListGitStatus} — so the shared counting is told
 * the answer rather than left to guess it.
 *
 * Asking it HERE, through the very `jobRowPrTone` each row draws its verdict
 * with, is the point: a job the pill excludes is one whose own row says
 * "PR closed" or "Already merged", and the two can never drift apart.
 *
 * Costs nothing to ask: every read is a selector over an already-warm store,
 * and no code path here issues a request. A branch the cache has never heard of
 * is simply not settled — see `mergeSettled` on why that is the safe direction.
 */
import { useMemo } from 'react';
import { useJobStore } from '../stores/jobStore';
import { useBranchStatusStore, branchKey, pickHeaderPr } from './branchStatusStore';
import { branchHasNothingToMerge, jobRowPrTone, toneSettlesMerge } from './jobPrStatus';

/**
 * The ids of every job in `projectIds` whose branch has SETTLED its merge
 * question — its work is in base, its pull request was closed unmerged, or it
 * has no pull request and no work of its own to open one for.
 *
 * The Set keeps its identity until the ANSWER changes (the same discipline as
 * `useJobsWaitingToMerge`), so a job heartbeat or a branch re-measure that
 * moves no verdict cannot re-render the surfaces counting through it.
 */
export function useSettledMergeJobs(projectIds: readonly string[]): ReadonlySet<string> {
  const jobs = useJobStore((s) => s.jobs);
  const pulls = useBranchStatusStore((s) => s.pulls);
  const branches = useBranchStatusStore((s) => s.branches);

  const idsKey = projectIds.join(',');
  const settled = useMemo(() => {
    const wanted = new Set(projectIds);
    const out = new Set<string>();
    for (const [id, job] of jobs) {
      // No branch, no merge question — `isJobWaitingToMerge` leaves those jobs
      // out before it ever asks this set.
      if (!wanted.has(job.projectId) || !job.gitBranch) continue;
      const projectPulls = pulls.get(job.projectId);
      const pr = pickHeaderPr(projectPulls?.byHeadRef.get(job.gitBranch));
      const status = branches.get(branchKey(job.projectId, job.gitBranch))?.status ?? null;
      const branch = { mergedIntoBase: status?.mergedIntoBase ?? null, ahead: status?.ahead ?? null };
      // "The PR list hasn't loaded" and "this branch has no PR" both read as a
      // null `pr`; only the second is an answer.
      const prsLoaded = projectPulls?.fetchedAt != null;
      const tone = jobRowPrTone(pr, branch, prsLoaded);
      if ((tone && toneSettlesMerge(tone)) || branchHasNothingToMerge(pr, branch, prsLoaded)) out.add(id);
    }
    return out;
    // `idsKey` stands in for the array, which callers may rebuild per render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey, jobs, pulls, branches]);

  const settledKey = [...settled].sort().join(',');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => settled, [settledKey]);
}
