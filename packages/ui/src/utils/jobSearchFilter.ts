import type { Job } from '@runhq/server-protocol';

/**
 * Filter jobs for the sidebar search. A job is included when its name or
 * objective contains `query` (case-insensitive substring) OR its id is in
 * `chatMatchIds` (jobs the server flagged as matching by chat content). An
 * empty/whitespace query returns the original array reference unchanged so
 * callers can cheaply detect "no filtering".
 */
export function filterJobs(
  jobs: Job[],
  query: string,
  chatMatchIds: ReadonlySet<string>,
): Job[] {
  const q = query.trim().toLowerCase();
  if (!q) return jobs;
  return jobs.filter(
    (j) =>
      (j.name ?? '').toLowerCase().includes(q) ||
      (j.objective ?? '').toLowerCase().includes(q) ||
      chatMatchIds.has(j.id),
  );
}
