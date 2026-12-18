// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import type { PrAudit } from '@runhq/server-protocol';
import { JobAuditingIndicator, runningAuditForJob } from './JobAuditingIndicator';
import { usePrAuditStore } from '../../stores/prAuditStore';

const audit = (over: Partial<PrAudit>): PrAudit => ({
  id: 'a', projectId: 'p1', prNumber: 1300, status: 'running', verdict: null, summary: null, issues: [],
  error: null, trigger: 'auto', jobId: null, headRef: null, headSha: null, model: null, createdAt: 0, updatedAt: 0, ...over,
}) as PrAudit;
const job = { id: 'job_1', projectId: 'p1', gitBranch: 'ticket-e0000033' };

describe('runningAuditForJob', () => {
  it('finds the running audit started by the job, or one on its branch', () => {
    expect(runningAuditForJob(new Map([[1, audit({ jobId: 'job_1' })]]), job)?.prNumber).toBe(1300);
    expect(runningAuditForJob(new Map([[1, audit({ headRef: 'ticket-e0000033' })]]), job)?.prNumber).toBe(1300);
  });

  it('ignores finished audits and other jobs’ audits', () => {
    expect(runningAuditForJob(new Map([[1, audit({ jobId: 'job_1', status: 'completed', verdict: 'pass' })]]), job)).toBeNull();
    expect(runningAuditForJob(new Map([[1, audit({ jobId: 'job_2', headRef: 'ticket-other' })]]), job)).toBeNull();
    expect(runningAuditForJob(new Map([[1, audit({ headRef: null })]]), { id: 'job_1', gitBranch: null })).toBeNull();
  });
});

describe('JobAuditingIndicator', () => {
  const seed = (byPr: Map<number, PrAudit>) => usePrAuditStore.setState({
    audits: new Map([['p1', { byPr, fetchedAt: Date.now(), fetching: false }]]),
    ensureAudits: async () => {},
  });
  beforeEach(() => usePrAuditStore.setState({ audits: new Map() }));
  afterEach(() => cleanup());

  it('shows a shield beside the status while the job’s PR is audited, and goes when the audit finishes', () => {
    seed(new Map([[1300, audit({ jobId: 'job_1' })]]));
    render(<JobAuditingIndicator job={job} />);
    expect(screen.getByTestId('job-auditing-indicator').getAttribute('title')).toBe('Auditing pull request #1300');

    act(() => { seed(new Map([[1300, audit({ jobId: 'job_1', status: 'completed', verdict: 'pass' })]])); });
    expect(screen.queryByTestId('job-auditing-indicator')).toBeNull();
  });

  it('shows nothing when no audit is running', () => {
    seed(new Map());
    render(<JobAuditingIndicator job={job} />);
    expect(screen.queryByTestId('job-auditing-indicator')).toBeNull();
  });
});
