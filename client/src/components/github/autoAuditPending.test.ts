import { describe, it, expect } from 'vitest';
import type { Job, JobStatus, PrAudit } from '@runhq/server-protocol';
import { isAutoAuditPending, branchJobStatus, type AutoAuditPendingInput } from './autoAuditPending';

/** An open PR in an auto-audit project with no audit yet and an agent still working. */
const base: AutoAuditPendingInput = {
  prState: 'open',
  autoAuditEnabled: true,
  settled: true,
  audit: null,
  branchJobStatus: 'working',
};

const audit = (over: Partial<PrAudit> = {}): PrAudit => ({
  id: 'a1', projectId: 'p1', prNumber: 42, status: 'completed', verdict: 'pass',
  summary: null, issues: [], error: null, trigger: 'auto', jobId: null, headRef: null,
  ...over,
} as unknown as PrAudit);

const job = (over: Partial<Job>): Job => ({ id: 'j1', projectId: 'p1', status: 'working', ...over } as unknown as Job);

describe('isAutoAuditPending', () => {
  it('pulses while the agent is still working — a completion really will trigger the audit', () => {
    expect(isAutoAuditPending(base)).toBe(true);
  });

  // The states from which a job still advances, on its own, to the 'completed'
  // that fires the audit.
  it.each<JobStatus>(['working', 'running', 'queued', 'closing'])(
    'pulses for an inbound job in %s — it has a completion ahead of it',
    (status) => expect(isAutoAuditPending({ ...base, branchJobStatus: status })).toBe(true),
  );

  // The server only audits on 'completed', and its JobActivityMonitor never
  // auto-advances a job resting in idle / needs_help — so no audit is coming
  // until fresh activity moves it, and the badge must not promise one.
  it.each<JobStatus>(['idle', 'needs_help'])(
    'does NOT pulse for a job resting in %s — nothing will complete it on its own',
    (status) => expect(isAutoAuditPending({ ...base, branchJobStatus: status })).toBe(false),
  );

  // The bug: the audit fires ON completion. A job that has already completed
  // without leaving an audit row is never going to leave one.
  it('does NOT pulse once the job has completed with no audit — none is coming', () => {
    expect(isAutoAuditPending({ ...base, branchJobStatus: 'completed' })).toBe(false);
  });

  it('does NOT pulse when no job owns the branch (hand-pushed PR)', () => {
    expect(isAutoAuditPending({ ...base, branchJobStatus: undefined })).toBe(false);
  });

  it('does NOT pulse while the audit / link are still loading', () => {
    expect(isAutoAuditPending({ ...base, settled: false })).toBe(false);
  });

  // The flicker: an already-audited PR must never flash the pending pill just
  // because its fetch has not landed yet.
  it('does NOT pulse for a PR that already has an audit', () => {
    expect(isAutoAuditPending({ ...base, audit: audit() })).toBe(false);
    expect(isAutoAuditPending({ ...base, audit: audit({ status: 'running' }) })).toBe(false);
  });

  it('does NOT pulse when auto-audit is off, or the PR is not open', () => {
    expect(isAutoAuditPending({ ...base, autoAuditEnabled: false })).toBe(false);
    expect(isAutoAuditPending({ ...base, prState: 'merged' })).toBe(false);
    expect(isAutoAuditPending({ ...base, prState: 'closed' })).toBe(false);
  });
});

describe('branchJobStatus', () => {
  it('is undefined when no job in this project owns the branch', () => {
    expect(branchJobStatus([job({ gitBranch: 'other' })], 'p1', 'ticket-a')).toBeUndefined();
    expect(branchJobStatus([], 'p1', 'ticket-a')).toBeUndefined();
    expect(branchJobStatus([job({ gitBranch: 'ticket-a' })], 'p1', null)).toBeUndefined();
  });

  it('reports the branch job’s status', () => {
    expect(branchJobStatus([job({ gitBranch: 'ticket-a', status: 'completed' })], 'p1', 'ticket-a')).toBe('completed');
  });

  // A branch outlives any one round of work: a job is reopened by the next chat
  // message. An inbound round still owes an audit, so it wins over a resting one
  // regardless of which job the store yields first.
  it('prefers an inbound job over a resting one on the same branch, order-independently', () => {
    const jobs = [job({ gitBranch: 'ticket-a', status: 'completed' }), job({ gitBranch: 'ticket-a', status: 'working' })];
    expect(branchJobStatus(jobs, 'p1', 'ticket-a')).toBe('working');
    expect(branchJobStatus([...jobs].reverse(), 'p1', 'ticket-a')).toBe('working');
    // idle is resting, working is inbound — the inbound one must win even when
    // idle comes first.
    const withIdle = [job({ gitBranch: 'ticket-a', status: 'idle' }), job({ gitBranch: 'ticket-a', status: 'working' })];
    expect(branchJobStatus(withIdle, 'p1', 'ticket-a')).toBe('working');
  });

  // The cross-project bug: branch names collide across projects and the job
  // store is server-wide. A same-named branch in another project must not drive
  // this project's badge.
  it('ignores a same-named branch in a different project', () => {
    const jobs = [job({ projectId: 'p2', gitBranch: 'ticket-a', status: 'working' })];
    expect(branchJobStatus(jobs, 'p1', 'ticket-a')).toBeUndefined();
  });

  it('is undefined when the only branch job rests, but never cross-matches', () => {
    const jobs = [
      job({ projectId: 'p1', gitBranch: 'ticket-a', status: 'completed' }),
      job({ projectId: 'p2', gitBranch: 'ticket-a', status: 'working' }),
    ];
    expect(branchJobStatus(jobs, 'p1', 'ticket-a')).toBe('completed');
  });
});
