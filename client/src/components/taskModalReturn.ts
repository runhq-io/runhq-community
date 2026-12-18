import { buildTabPath } from '../pages/serverPath';

/**
 * Return-to-job target for a closing task detail modal.
 *
 * A task opened from a job's "View Task" link carries the originating job id in
 * the `fromJob` query param (set by JobView and preserved through the
 * legacy-channel → canonical-Todo bridge in useServerTabRouting). Closing that
 * modal must land the user back on the job page they came from — not strand
 * them on the Todo tab. This resolves the canonical job-tab path to return to,
 * or null when there's nothing to return to (a normal in-list close, or the
 * job no longer exists).
 *
 * Pure so the return logic is unit-testable without mounting the routing stack.
 */
export interface TaskModalReturnTarget {
  jobId: string;
  projectId: string;
  path: string;
}

export function taskModalCloseTarget(
  search: string,
  serverId: string | null | undefined,
  jobProjectId: (jobId: string) => string | null | undefined,
): TaskModalReturnTarget | null {
  const fromJob = new URLSearchParams(search).get('fromJob');
  if (!fromJob || !serverId) return null;
  const projectId = jobProjectId(fromJob);
  if (!projectId) return null;
  return { jobId: fromJob, projectId, path: buildTabPath(serverId, projectId, 'jobs', fromJob) };
}
