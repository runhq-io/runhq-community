import { describe, it, expect } from 'vitest';
import { auditCooldownLabel, auditCooldownNote, auditJobStatus, auditReportedAfterDeploy, formatCooldownSpan } from './deployAuditLabels';

const M = 60_000;
const H = 60 * M;

describe('audit cooldown labels', () => {
  it('reads a span to the minute, time left rounded up and time elapsed down', () => {
    expect(formatCooldownSpan(54 * H - 1)).toBe('2d 6h');
    expect(formatCooldownSpan(48 * H)).toBe('2d');
    expect(formatCooldownSpan(5 * H + 10 * M)).toBe('5h 10m');
    expect(formatCooldownSpan(40 * M)).toBe('40m');
    expect(formatCooldownSpan(5_000)).toBe('1m');
    expect(formatCooldownSpan(18 * H + 1, 'down')).toBe('18h');
  });

  it('names a cooldown in days when it is whole days', () => {
    expect(auditCooldownLabel(72)).toBe('3 days');
    expect(auditCooldownLabel(24)).toBe('1 day');
    expect(auditCooldownLabel(36)).toBe('36 hours');
    expect(auditCooldownLabel(1)).toBe('1 hour');
  });

  it('says when it passed and when it is due', () => {
    const now = 100 * H;
    expect(auditCooldownNote({ passedAt: now - 18 * H, dueAt: now + 54 * H }, now))
      .toBe('Cooling down · passed 18h ago, due in 2d 6h');
  });
});

describe('auditJobStatus', () => {
  const job = { jobId: 'job_1', blockAt: 'high' as const, outcome: 'running' as const };
  it('says whether the deploy waits for a running job audit', () => {
    expect(auditJobStatus(job, { outcome: 'running' })).toBe('Auditing in a job · the deploy waits for its report');
    expect(auditJobStatus({ ...job, blockAt: null }, { outcome: 'running' })).toBe('Auditing in a job · the deploy does not wait');
    expect(auditJobStatus({ ...job, blockAt: null }, { outcome: 'success' })).toBe('Auditing in a job · the deploy does not wait');
    expect(auditJobStatus(job, { outcome: 'failure' })).toBe('Auditing in a job · the deploy has ended');
  });
  it('says when the job reviews a deploy\'s changes', () => {
    expect(auditJobStatus({ ...job, jobChanges: { fromSha: 'a', toSha: 'b' } }, { outcome: 'running' }))
      .toBe('Reviewing the changes in a job · the deploy waits for its report');
  });
  it('is null for an inline audit or a finished one', () => {
    expect(auditJobStatus({ ...job, jobId: null }, { outcome: 'running' })).toBeNull();
    expect(auditJobStatus({ ...job, outcome: 'passed' }, { outcome: 'running' })).toBeNull();
  });
});

describe('auditReportedAfterDeploy', () => {
  it('is true only when the report came after the run ended', () => {
    expect(auditReportedAfterDeploy({ reportedAt: 5 }, { finishedAt: 4 })).toBe(true);
    expect(auditReportedAfterDeploy({ reportedAt: 4 }, { finishedAt: 4 })).toBe(false);
    expect(auditReportedAfterDeploy({ reportedAt: 5 }, { finishedAt: null })).toBe(false);
    expect(auditReportedAfterDeploy({ reportedAt: null }, { finishedAt: 4 })).toBe(false);
  });
});
