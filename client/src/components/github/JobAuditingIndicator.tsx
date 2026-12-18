import React, { useEffect } from 'react';
import { Shield } from 'lucide-react';
import type { Job } from '@runhq/server-protocol';
import { runningAuditForJob } from '@runhq/ui';

export { runningAuditForJob };
import { usePrAuditStore, useProjectPrAudits } from '../../stores/prAuditStore';
import { usePrefersReducedMotion } from '../../hooks/usePrefersReducedMotion';

/**
 * A small pulsing shield beside the job's status while its pull request is
 * being audited. Reads the project's audits from the shared store (one
 * project-wide read, kept live by `pr-audit:updated` pushes).
 */
export const JobAuditingIndicator: React.FC<{ job: Pick<Job, 'id' | 'projectId' | 'gitBranch'> }> = ({ job }) => {
  const ensureAudits = usePrAuditStore((s) => s.ensureAudits);
  const { byPr } = useProjectPrAudits(job.projectId);
  const still = usePrefersReducedMotion();

  useEffect(() => {
    if (job.projectId && job.gitBranch) void ensureAudits(job.projectId);
  }, [job.projectId, job.gitBranch, ensureAudits]);

  if (!job.gitBranch) return null;
  const audit = runningAuditForJob(byPr, job);
  if (!audit) return null;
  const label = `Auditing pull request #${audit.prNumber}`;
  return (
    <span
      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-blue-300"
      title={label}
      role="status"
      aria-label={label}
      data-testid="job-auditing-indicator"
    >
      <Shield className={`h-4 w-4 ${still ? '' : 'animate-pulse'}`} aria-hidden />
    </span>
  );
};
