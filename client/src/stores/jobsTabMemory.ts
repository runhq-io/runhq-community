/**
 * jobsTabMemory — session-scoped, per-project memory of the jobs-tab view.
 *
 * `useJobStore.selectedJobId` is a single global, but "which job view did I
 * have open" is per-project state: switching to another project and back must
 * restore the job the user was looking at, and project A's selection must
 * never leak into project B's jobs URL. This module records the last SETTLED
 * jobs-tab view per project (a job id, or null after the user explicitly
 * closed the job view) so the routing layer can re-scope the global selection
 * on every project entry.
 *
 * Deliberately session-only (a plain module map, not persisted): it restores
 * the in-session round-trip the user expects, while a cold open still lands on
 * the remembered TAB (persisted layout) with the jobs list. Entries are
 * validated against the live job store on read, so stale ids (deleted jobs,
 * a server switch) degrade to "no job" rather than a broken view.
 */
import { useJobStore } from '@runhq/ui';

/** projectId → last settled jobs view: a job id, or null = explicitly closed. */
const memory = new Map<string, string | null>();

/** Record the settled jobs-tab view for a project. */
export function rememberJobsView(projectId: string, jobId: string | null): void {
  memory.set(projectId, jobId);
}

/**
 * Resolve which job (if any) the jobs view should show when ENTERING a
 * project with no explicit deep-link:
 *
 *   1. the current global selection, if it belongs to this project (live
 *      truth — e.g. re-entering the project the user is already in);
 *   2. the remembered view for this project, if that job still exists and
 *      still belongs to it;
 *   3. otherwise none (bare jobs list) — including when the remembered view
 *      was an explicit close.
 */
export function resolveJobsViewJob(projectId: string): string | undefined {
  const { getJob, selectedJobId } = useJobStore.getState();
  const valid = (id: string | null | undefined): string | undefined =>
    id && getJob(id)?.projectId === projectId ? id : undefined;
  return valid(selectedJobId) ?? valid(memory.get(projectId));
}

/** Test hook: drop all recorded views. */
export function resetJobsViewMemory(): void {
  memory.clear();
}
