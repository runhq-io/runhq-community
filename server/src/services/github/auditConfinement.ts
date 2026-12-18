/**
 * Whether a PR audit must review its pull request confined.
 *
 * A pull request an untrusted job opened (a widget ticket's job, working from a
 * visitor's words) carries model-written text into the reviewer's prompt. The
 * job itself ran strictly confined only when its project's worktree rules are
 * on (`ProjectWorktreeRulesService.confinesUntrustedJobs`); with them off the
 * owner has let that job's coder run like any other. The audit follows the
 * same rule: holding the review stricter than the work it reviews protects
 * nothing — the unconfined coder already ran on the same words — and only
 * refuses the audit on a host that cannot sandbox.
 */

/** The slice of a job this rule reads. */
export interface AuditConfinementJob {
  untrusted: boolean;
  projectId?: string | null;
}

export interface AuditConfinementDeps {
  getJob: (jobId: string) => AuditConfinementJob | null | undefined;
  getJobByBranch: (branch: string) => AuditConfinementJob | null | undefined;
  /** The project's rule for untrusted jobs — the one their coder ran under. */
  confinesUntrustedJobs: (projectId: string) => boolean;
}

/**
 * The untrusted job behind the pull request: the job the audit is recorded
 * against, or the one in this project holding its head branch. Null when the
 * PR is no untrusted job's.
 */
function untrustedJobOf(
  projectId: string,
  pr: { jobId: string | null; headRef: string },
  deps: AuditConfinementDeps,
): AuditConfinementJob | null {
  const byId = pr.jobId ? deps.getJob(pr.jobId) : null;
  if (byId?.untrusted) return byId;
  const onBranch = pr.headRef ? deps.getJobByBranch(pr.headRef) : null;
  return onBranch?.untrusted && onBranch.projectId === projectId ? onBranch : null;
}

export function auditRunsConfined(
  projectId: string,
  pr: { jobId: string | null; headRef: string },
  deps: AuditConfinementDeps,
): boolean {
  const job = untrustedJobOf(projectId, pr, deps);
  return !!job && deps.confinesUntrustedJobs(job.projectId ?? projectId);
}
