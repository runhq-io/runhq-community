import type { JobStatus, PrAudit, RepoPullRequest } from '@runhq/server-protocol';
import type { Job } from '@runhq/server-protocol';

/**
 * Job statuses from which a job still advances, on its own, to the 'completed'
 * that fires an auto-audit (`PrAuditService.maybeAuditForJob`).
 *
 * The complement — 'idle' / 'needs_help' / 'completed' — is exactly the set the
 * server's `JobActivityMonitor` calls "resting" and never re-polls: a job parked
 * there does NOT reach 'completed' until fresh activity (a chat message, a resume,
 * a "Fix issues" dispatch) moves it, so no audit is coming and the badge must not
 * promise one. 'closing' IS inbound — a close finalizes 'closing' → 'completed'
 * (JobService.completeClose), which triggers the audit like any other completion.
 *
 * Enumerating the inbound set (rather than "anything but resting") is the
 * conservative choice: a status added later defaults to NOT pulsing, i.e. to the
 * safe side of this ticket's bug, which was the badge over-promising a review.
 */
const AUDIT_INBOUND_JOB_STATUSES: ReadonlySet<JobStatus> = new Set<JobStatus>([
  'working', 'running', 'queued', 'closing',
]);

/**
 * Single source of truth for "is an auto-audit actually on its way for this PR?"
 * — the condition behind the pulsing "Auto-audit" badge.
 *
 * The server starts an auto-audit from exactly one place:
 * `PrAuditService.maybeAuditForJob`, which fires when a job reaches 'completed'
 * on the PR's head branch and the project's link has `autoAuditEnabled`. A
 * review is therefore only coming while such a job is still on its way to
 * completing — which is precisely what the badge's tooltip promises ("the AI
 * review runs when the agent finishes").
 *
 * The badge used to be gated on the absence of an audit row instead
 * (`open PR && autoAuditEnabled && !audit`), which is not the same question. It
 * animates in every case where a review will never arrive: a PR pushed by hand
 * with no job behind it, a job that finished before auto-audit was switched on,
 * a completion the workspace slept through (the Fly stop/resume the service
 * itself calls out), or an audit the server declined to run. In all of those the
 * badge pulses indefinitely at a PR nothing is going to review.
 *
 * `settled` is the other half. The audit and the project link come from two
 * independent fetches, and treating "not fetched yet" as "no audit" / "auto-audit
 * off" flips an infinite CSS animation on and off during load — an
 * already-audited PR visibly flashes the pending pill before settling into its
 * real verdict. Until both inputs have landed the answer is "don't know", which
 * must render as no animation rather than a guess.
 */
export interface AutoAuditPendingInput {
  /** The PR being described. Only an open PR can receive an auto-audit. */
  prState: RepoPullRequest['state'] | undefined;
  /** `autoAuditEnabled` on the project's GitHub link. */
  autoAuditEnabled: boolean;
  /** Both async inputs (project link + this PR's audit) have resolved. */
  settled: boolean;
  /** The PR's stored audit. Once a row exists, its own status drives the badge. */
  audit: PrAudit | null | undefined;
  /**
   * Status of the job on the PR's head branch, or undefined when no job in this
   * workspace owns that branch (nothing will ever complete on it, so no audit is
   * coming). The audit fires on this job's next 'completed', so a review is only
   * ahead of us while that job is still INBOUND to completion — see
   * {@link AUDIT_INBOUND_JOB_STATUSES}. A job resting in 'idle' / 'needs_help'
   * (or already 'completed' with no audit) is not producing one.
   */
  branchJobStatus: JobStatus | undefined;
}

export function isAutoAuditPending(i: AutoAuditPendingInput): boolean {
  // Still loading — never animate a guess.
  if (!i.settled) return false;
  // A row exists: 'running' / 'fixing' / the verdict speak for themselves.
  if (i.audit) return false;
  if (i.prState !== 'open') return false;
  if (!i.autoAuditEnabled) return false;
  // No job owns this branch → no completion → no auto-audit, ever.
  if (i.branchJobStatus === undefined) return false;
  // Pulse only while the branch job is still heading toward the 'completed' that
  // fires the audit. A job that has already completed without one — or is resting
  // in 'idle' / 'needs_help', which the server never auto-advances — is not going
  // to produce a review, so the badge falls back to the static "Audit" button.
  return AUDIT_INBOUND_JOB_STATUSES.has(i.branchJobStatus);
}

/**
 * Status of the job whose completion would trigger `branch`'s auto-audit, for a
 * caller (the Pull Requests tab) that holds no job in hand and must find it in
 * the store.
 *
 * `projectId` is REQUIRED and load-bearing: the job store is server-wide across
 * every project, and branch names (`main`, `dev`, shared feature names) collide
 * freely between them. Matching on branch alone lets another project's job drive
 * this PR's badge. This mirrors the project-scoped sibling lookup elsewhere in
 * GitView (`j.projectId === projectId && j.gitBranch === headRef`).
 *
 * A branch can carry more than one job over its life (a job is reopened by the
 * next chat message, and older rounds linger). An audit is owed if ANY of them
 * is still inbound to completion, so an inbound job (see
 * {@link AUDIT_INBOUND_JOB_STATUSES}) wins over a resting one regardless of
 * iteration order; with no inbound job we surface a resting status so the badge
 * stays static. `undefined` means no job in this project owns the branch — the
 * case the badge must not animate for.
 */
export function branchJobStatus(
  jobs: Iterable<Job>,
  projectId: string,
  branch: string | null | undefined,
): JobStatus | undefined {
  if (!branch) return undefined;
  let resting: JobStatus | undefined;
  for (const job of jobs) {
    if (job.projectId !== projectId || job.gitBranch !== branch) continue;
    if (AUDIT_INBOUND_JOB_STATUSES.has(job.status)) return job.status;
    resting = job.status;
  }
  return resting;
}
