/**
 * The tool counts joined to the branch verdicts (`useSettledMergeJobs`).
 *
 * The shared counting in `../lib/toolCounts` REQUIRES the settled set, so a
 * surface cannot count on the ticket alone while the Jobs list beside it leaves
 * closed-PR and already-landed jobs out. These are that join, done once, for
 * every host: the web client re-exports them under the plain names
 * (`client/src/hooks/useToolCounts.ts`), the app imports them directly. The
 * pill's number and the list that has to show you the same jobs stay one answer.
 */
import { useMemo } from 'react';
import {
  useProjectToolCounts,
  useJobsWaitingToMerge,
  type ProjectToolCounts,
} from '../lib/toolCounts';
import { useSettledMergeJobs } from './useSettledMergeJobs';

/** The counts of every listed project, as one map, merge verdicts applied. */
export function useMergeAwareProjectToolCounts(
  projectIds: readonly string[],
): ReadonlyMap<string, ProjectToolCounts> {
  return useProjectToolCounts(projectIds, useSettledMergeJobs(projectIds));
}

/** WHICH of a project's jobs are waiting on a merge decision, merge verdicts applied. */
export function useMergeAwareJobsWaitingToMerge(projectId: string | null | undefined): ReadonlySet<string> {
  const projectIds = useMemo(() => (projectId ? [projectId] : []), [projectId]);
  return useJobsWaitingToMerge(projectId, useSettledMergeJobs(projectIds));
}
