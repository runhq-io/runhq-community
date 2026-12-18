import type { Job, PrAudit } from '@runhq/server-protocol';

/**
 * The audit running on this job's pull request right now, or null.
 *
 * Matched by the job it was started for (`jobId`, set on the audits a job's
 * completion starts) or by the job's branch (`headRef`, set on every audit
 * that names one). A running audit is what stands between a finished job and
 * its merge, so the header must say so — "Done" with no merge read as stuck.
 */
export function runningAuditForJob(
  byPr: ReadonlyMap<number, PrAudit>,
  job: Pick<Job, 'id' | 'gitBranch'>,
): PrAudit | null {
  for (const audit of byPr.values()) {
    if (audit.status !== 'running') continue;
    if (audit.jobId === job.id || (!!job.gitBranch && audit.headRef === job.gitBranch)) return audit;
  }
  return null;
}
