import { describe, expect, it } from 'vitest';
import { deployProjectAuditReview, type DeployAuditFinding, type DeployAuditRun } from './deployAudits.js';

const H = 3_600_000;
const T = Date.parse('2026-12-13T12:00:00Z');
const audit = { id: 'aud_sec', cooldownHours: 120, blockAt: 'high' as const };

const high: DeployAuditFinding = { severity: 'high', title: 'Token in URL', file: 'api/auth.ts', line: 12, detail: 'Leaks via Referer.' };
const low: DeployAuditFinding = { severity: 'low', title: 'Verbose error', detail: 'Stack in 500 body.' };

type Run = Pick<DeployAuditRun, 'auditId' | 'outcome' | 'finishedAt'> &
  Partial<Pick<DeployAuditRun, 'scope' | 'coverage' | 'jobId' | 'jobChanges' | 'findings'>>;
const record = (commitSha: string | null, run: Partial<Run>) => ({
  commitSha,
  audits: [{ auditId: 'aud_sec', scope: 'project' as const, jobId: 'job_1', outcome: 'blocked' as const, finishedAt: T, findings: [high, low], ...run }],
});

describe('deployProjectAuditReview', () => {
  it('reviews the whole project when it never has', () => {
    expect(deployProjectAuditReview(audit, [], 'c1', T)).toEqual({ kind: 'full' });
  });

  it('after a whole-project review that blocked, reviews the changes since and re-checks its blocking findings', () => {
    // Blocked at one commit, then Deploy until it works redeployed a later one.
    const review = deployProjectAuditReview(audit, [record('aaaa1111', { finishedAt: T })], 'bbbb2222', T + 7 * H);
    expect(review).toEqual({ kind: 'changes', fromSha: 'aaaa1111', fullReviewAt: T, fullReviewDueAt: T + 120 * H, recheck: [high] });
  });

  it('a deploy of a commit already reviewed only re-checks (empty diff), it does not review the project again', () => {
    const review = deployProjectAuditReview(audit, [record('bbbb2222', { finishedAt: T })], 'bbbb2222', T + 4 * H);
    expect(review).toMatchObject({ kind: 'changes', fromSha: 'bbbb2222', recheck: [high] });
  });

  it('reviews the whole project again once the cooldown is over, whatever the verdict', () => {
    expect(deployProjectAuditReview(audit, [record('c1', { finishedAt: T })], 'c2', T + 120 * H)).toEqual({ kind: 'full' });
    expect(deployProjectAuditReview(audit, [record('c1', { finishedAt: T, outcome: 'passed', findings: [] })], 'c2', T + 121 * H)).toEqual({ kind: 'full' });
  });

  it('with no cooldown, every deploy reviews the whole project (as configured)', () => {
    expect(deployProjectAuditReview({ ...audit, cooldownHours: undefined }, [record('c1', {})], 'c2', T + H)).toEqual({ kind: 'full' });
  });

  it('diffs from the latest review that covered its changes, with that review\'s open findings', () => {
    const fixed: DeployAuditFinding = { ...high, title: 'Still open' };
    const history = [
      record('c1', { finishedAt: T }),
      record('c2', { finishedAt: T + 5 * H, jobChanges: { fromSha: 'c1', toSha: 'c2' }, coverage: { complete: true, notReviewed: null }, findings: [fixed] }),
      // A later changes review that did not cover its changes does not move the base.
      record('c3', { finishedAt: T + 8 * H, jobChanges: { fromSha: 'c2', toSha: 'c3' }, coverage: { complete: false, notReviewed: 'x' }, outcome: 'incomplete', findings: [] }),
    ];
    expect(deployProjectAuditReview(audit, history, 'c4', T + 9 * H)).toMatchObject({ kind: 'changes', fromSha: 'c2', fullReviewAt: T, recheck: [fixed] });
  });

  it('ignores runs that reviewed nothing, other audits and inline (pre-job) runs', () => {
    const history = [
      record('c1', { outcome: 'error' }),
      record('c1', { outcome: 'cancelled' }),
      record('c1', { jobId: null }),
      { commitSha: 'c1', audits: [{ auditId: 'other', scope: 'project' as const, jobId: 'j', outcome: 'blocked' as const, finishedAt: T }] },
    ];
    expect(deployProjectAuditReview(audit, history, 'c2', T + H)).toEqual({ kind: 'full' });
  });

  it('cannot diff without the commit being deployed: reviews the whole project', () => {
    expect(deployProjectAuditReview(audit, [record('c1', {})], null, T + H)).toEqual({ kind: 'full' });
  });
});
