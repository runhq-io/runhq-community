import { describe, it, expect } from 'vitest';
import { auditRunsConfined, type AuditConfinementDeps, type AuditConfinementJob } from './auditConfinement.js';

function deps(jobs: Record<string, AuditConfinementJob>, branches: Record<string, AuditConfinementJob>, rulesOn: Set<string>): AuditConfinementDeps {
  return {
    getJob: (id) => jobs[id] ?? null,
    getJobByBranch: (branch) => branches[branch] ?? null,
    confinesUntrustedJobs: (pid) => rulesOn.has(pid),
  };
}

const widgetJob: AuditConfinementJob = { untrusted: true, projectId: 'p1' };
const personJob: AuditConfinementJob = { untrusted: false, projectId: 'p1' };

describe('auditRunsConfined', () => {
  it('confines an untrusted job\'s PR when the project confines untrusted jobs', () => {
    const d = deps({ j: widgetJob }, {}, new Set(['p1']));
    expect(auditRunsConfined('p1', { jobId: 'j', headRef: 'feat/x' }, d)).toBe(true);
  });

  it('does not confine it when the project lets untrusted jobs run unconfined — the job itself did', () => {
    const d = deps({ j: widgetJob }, {}, new Set());
    expect(auditRunsConfined('p1', { jobId: 'j', headRef: 'feat/x' }, d)).toBe(false);
  });

  it('never confines a trusted job\'s PR', () => {
    const d = deps({ j: personJob }, {}, new Set(['p1']));
    expect(auditRunsConfined('p1', { jobId: 'j', headRef: 'feat/x' }, d)).toBe(false);
  });

  it('finds the untrusted job by head branch when the audit has no job', () => {
    const d = deps({}, { 'feat/x': widgetJob }, new Set(['p1']));
    expect(auditRunsConfined('p1', { jobId: null, headRef: 'feat/x' }, d)).toBe(true);
  });

  it('ignores a branch match from another project', () => {
    const d = deps({}, { 'feat/x': { untrusted: true, projectId: 'p2' } }, new Set(['p1', 'p2']));
    expect(auditRunsConfined('p1', { jobId: null, headRef: 'feat/x' }, d)).toBe(false);
  });
});
