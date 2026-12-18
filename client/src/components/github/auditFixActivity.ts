import { useEffect, useState } from 'react';
import { useJobStore } from '@runhq/ui';
import type { JobStatus, PrAudit } from '@runhq/server-protocol';

/**
 * Is the coder that was handed a set of audit findings actually working on them
 * right now?
 *
 * `pr_audits.status === 'fixing'` records ONE fact: the findings were dispatched
 * to a job. It is a durable flag, not a heartbeat — nothing about the row changes
 * when the agent's session stops, so a badge that renders it as a spinning
 * "Fixing…" is asserting live activity it never checked. The server does recover
 * a dead fix round (`PrAuditService.recheckStrandedFixLater` /
 * `maybeAuditForJob`'s idle path / `reconcileStrandedAudits`), but only after `STRANDED_FIX_MIN_AGE_MS`
 * and only once the job emits a status change — and a round that ends in
 * `needs_help` is not recovered at all (`isJobActive` counts it as active, and
 * the idle recheck never arms), so it spins until someone happens to look. In
 * all of those windows the pill claims work is happening when it isn't.
 *
 * The liveness signal exists, it was simply never joined to the badge: the audit
 * names its `jobId`, and the job's status is already live in the job store. This
 * module is that join, so the badge can say what it knows ("sent for fix") and
 * claim activity ("Fixing…") only when a running job backs the claim.
 */
export type AuditFixActivity =
  /** A live job is running the fix round — "Fixing…" is backed by something. */
  | 'working'
  /** Handed off, nothing observed yet — the normal state for the first seconds after dispatch. */
  | 'dispatched'
  /**
   * The job is idle, finished, or waiting on the user: whatever the round was,
   * nothing is running it now. These are one state and not three because they
   * are one answer to the only question the badge is asked — is work happening?
   * — and what to do about it is the same either way: pick the job back up.
   */
  | 'stopped';

/**
 * How long after dispatch an IDLE job still reads as 'dispatched' rather than
 * 'stopped'. Applies to no other status — see {@link auditFixActivity}.
 *
 * `JobActivityMonitor` demotes a freshly-reopened 'working' job to 'idle' within
 * one 3s tick when no tool output has arrived yet — which is exactly a healthy
 * fix round during the agent's startup. Reporting "not running" there would be
 * the same lie in the opposite direction. Mirrors the server's
 * `STRANDED_FIX_MIN_AGE_MS`, which exists for this identical reason and is the
 * point at which the server itself stops believing the round.
 */
export const FIX_DISPATCH_GRACE_MS = 2 * 60_000;

/**
 * The activity reading for a dispatched fix round.
 *
 * `jobStatus` is null when the audit names no job, or when the job isn't in the
 * store (archived, deleted, or a cockpit row for another workspace) — all cases
 * where we genuinely cannot tell, which is 'dispatched', never 'working'.
 */
export function auditFixActivity(
  jobStatus: JobStatus | null,
  dispatchedAt: number | null,
  now: number,
): AuditFixActivity {
  switch (jobStatus) {
    case 'working':
    case 'running':
      return 'working';
    // Held by `JobAdmissionController` waiting for a CPU/memory slot — the
    // coder has not been started at all, and may not be for a long time. This
    // is the change's own bug in miniature: claiming "the agent is working"
    // here would assert exactly the thing nothing is doing. It is a genuine
    // hand-off that WILL run, though, so it reads as dispatched, and never
    // ages into 'stopped' the way an idle job does.
    case 'queued':
      return 'dispatched';
    // No grace for these three, unlike the idle below — none of them can ever
    // mean "the coder hasn't started talking yet", which is the only thing the
    // grace exists to cover. 'needs_help' is the OUTPUT of a stall assessment;
    // 'completed' is conclusive; and 'closing' is `JobLifecycleService.close`
    // having already begun teardown, whose first act is to stop the agent — a
    // slow teardown would otherwise keep claiming "Fixing…" while the runtime
    // it names is being destroyed.
    case 'needs_help':
    case 'completed':
    case 'closing':
      return 'stopped';
    case 'idle':
      return dispatchedAt != null && now - dispatchedAt < FIX_DISPATCH_GRACE_MS
        ? 'dispatched'
        : 'stopped';
    default:
      return 'dispatched';
  }
}

/**
 * Live {@link auditFixActivity} for the audit a badge is rendering.
 *
 * Returns 'dispatched' for anything that isn't a fix round, so a caller can read
 * it unconditionally. The one timer it arms fires ONCE, at the moment the
 * dispatch grace expires — without it a fix whose job went idle inside the grace
 * would keep the softer wording forever, because a job at rest emits no further
 * change to re-render on.
 */
export function useAuditFixActivity(audit: PrAudit | undefined): AuditFixActivity {
  const fixing = audit?.status === 'fixing';
  const jobId = fixing ? audit.jobId : null;
  const dispatchedAt = fixing ? audit.updatedAt : null;
  // Selects a primitive, so an unrelated job:change can't churn this subscription.
  const jobStatus = useJobStore((s) => (jobId ? s.jobs.get(jobId)?.status ?? null : null));

  // The fix job may not be in the map at all, and one case is routine rather
  // than exotic: list hydration excludes ARCHIVED jobs, and an idle job is
  // auto-archived. Reopening it for a fix does not un-archive it, so after the
  // next page load the very job this badge is reporting on is missing — the
  // reading degrades to 'dispatched' permanently, so the badge never reports
  // that the session stopped. `ensureJob` exists for exactly this
  // (it backfills one job by id, and remembers a 404 rather than refetching),
  // so ask for it instead of silently answering "unknown" forever.
  const ensureJob = useJobStore((s) => s.ensureJob);
  const inStore = useJobStore((s) => (jobId ? s.jobs.has(jobId) : true));
  useEffect(() => {
    if (jobId && !inStore) void ensureJob(jobId);
  }, [jobId, inStore, ensureJob]);

  const [, tick] = useState(0);
  useEffect(() => {
    if (dispatchedAt == null) return;
    const remaining = dispatchedAt + FIX_DISPATCH_GRACE_MS - Date.now();
    if (remaining <= 0) return;
    const timer = setTimeout(() => tick((n) => n + 1), remaining);
    return () => clearTimeout(timer);
  }, [dispatchedAt]);

  return auditFixActivity(jobStatus, dispatchedAt, Date.now());
}

