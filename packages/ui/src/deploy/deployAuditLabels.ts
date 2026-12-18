import { deployWaitsForAuditJob, isJobDeployAudit } from '@runhq/server-protocol';
import type {
  DeployAuditCooldown, DeployAuditOutcome, DeployAuditRun, DeployAuditScope, DeployAuditSeverity, DeployRecord,
} from '@runhq/server-protocol';

/*
 * The words and tones the Deploy launcher and a run's Audits tab use for
 * audits — one set, rendered by the web Deploy tab and the native Deploy pane.
 */

/** A status tone both platforms' chips render. */
export type DeployAuditTone = 'neutral' | 'good' | 'warn' | 'bad' | 'info';

/** What an audit's `blockAt` means for the deploy. */
export function auditBlockLabel(blockAt: DeployAuditSeverity | null): string {
  if (!blockAt) return 'report only';
  if (blockAt === 'critical') return 'blocks on critical';
  if (blockAt === 'info') return 'blocks on any finding';
  return `blocks on ${blockAt} or worse`;
}

/** A skill's short name for display: its `skillName`, else the repo's last path segment. */
export function auditSkillLabel(skillUrl: string | null | undefined, skillName?: string | null): string | null {
  if (!skillUrl) return null;
  if (skillName) return skillName;
  const last = skillUrl.replace(/\/+$/, '').split('/').pop();
  return last || skillUrl;
}

/** What an audit reads, as the launcher and the audit's settings say it. Whole-project reviews run as a job of their own. */
export const AUDIT_SCOPE_LABEL: Record<DeployAuditScope, string> = {
  changes: 'Changes since it last passed',
  project: 'Whole project · runs as a job',
};

/**
 * A job-backed audit's status line while its job runs: whether the deploy is
 * holding for the report. Null for an inline audit or one that has finished.
 */
export function auditJobStatus(
  audit: Pick<DeployAuditRun, 'jobId' | 'blockAt' | 'outcome'> & Partial<Pick<DeployAuditRun, 'jobChanges'>>,
  record: Pick<DeployRecord, 'outcome'>,
): string | null {
  if (!isJobDeployAudit(audit) || audit.outcome !== 'running') return null;
  const what = audit.jobChanges ? 'Reviewing the changes in a job' : 'Auditing in a job';
  if (!deployWaitsForAuditJob(audit)) return `${what} · the deploy does not wait`;
  return record.outcome === 'running'
    ? `${what} · the deploy waits for its report`
    : `${what} · the deploy has ended`;
}

/** Did the job's report arrive after the deploy run had already ended? */
export function auditReportedAfterDeploy(
  audit: Pick<DeployAuditRun, 'reportedAt'>,
  record: Pick<DeployRecord, 'finishedAt'>,
): boolean {
  return audit.reportedAt != null && record.finishedAt != null && audit.reportedAt > record.finishedAt;
}

export const AUDIT_OUTCOME_LABEL: Record<DeployAuditOutcome, string> = {
  queued: 'Queued',
  running: 'Auditing',
  passed: 'Passed',
  blocked: 'Blocked deploy',
  incomplete: 'Incomplete',
  error: 'Could not run',
  cancelled: 'Stopped',
  skipped: 'Skipped',
};

export const AUDIT_OUTCOME_TONE: Record<DeployAuditOutcome, DeployAuditTone> = {
  queued: 'neutral',
  running: 'neutral',
  passed: 'good',
  blocked: 'bad',
  incomplete: 'warn',
  error: 'warn',
  cancelled: 'warn',
  skipped: 'neutral',
};

export const SEVERITY_TONE: Record<DeployAuditSeverity, DeployAuditTone> = {
  critical: 'bad',
  high: 'bad',
  medium: 'warn',
  low: 'info',
  info: 'neutral',
};

/** One audit's span: start → end (elapsed so far while it runs). Null before it starts. */
export function auditDurationMs(a: DeployAuditRun, now: number): number | null {
  if (a.startedAt == null) return null;
  const end = a.outcome === 'running' ? now : a.finishedAt;
  if (end == null) return null;
  const span = end - a.startedAt;
  return span >= 0 ? span : null;
}

/**
 * A span as the cooldown line reads it, to the minute: `2d 4h`, `5h 10m`,
 * `40m`. Time left rounds up (never "due in 0m" while it is not), time
 * elapsed down (never older than it is).
 */
export function formatCooldownSpan(ms: number, round: 'up' | 'down' = 'up'): string {
  const minutes = Math.max(1, (round === 'up' ? Math.ceil : Math.floor)(ms / 60_000));
  const d = Math.floor(minutes / 1440);
  const h = Math.floor((minutes % 1440) / 60);
  const m = minutes % 60;
  if (d) return h ? `${d}d ${h}h` : `${d}d`;
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

/** A cooldown setting in words: `3 days`, `12 hours`. */
export function auditCooldownLabel(hours: number): string {
  if (hours % 24 === 0) {
    const days = hours / 24;
    return `${days} day${days === 1 ? '' : 's'}`;
  }
  return `${hours} hour${hours === 1 ? '' : 's'}`;
}

/** The launcher's line for an audit cooling down: `Cooling down · passed 18h ago, due in 2d 6h`. */
export function auditCooldownNote(cooldown: DeployAuditCooldown, now: number): string {
  return `Cooling down · passed ${formatCooldownSpan(now - cooldown.passedAt, 'down')} ago, due in ${formatCooldownSpan(cooldown.dueAt - now)}`;
}
