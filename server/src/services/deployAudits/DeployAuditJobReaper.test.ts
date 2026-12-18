import { describe, expect, it, vi } from 'vitest';
import type { Job } from '@runhq/server-protocol';
import type { ReportedAuditJob } from '../DeployService.js';
import { DeployAuditJobReaper, DEFAULT_AUDIT_JOB_QUIET_MS } from './DeployAuditJobReaper.js';

const REPORTED_AT = 1_000_000;
const QUIET = DEFAULT_AUDIT_JOB_QUIET_MS;

const reported = (over: Partial<ReportedAuditJob> = {}): ReportedAuditJob => ({
  jobId: 'job_a', projectId: 'p1', reportedAt: REPORTED_AT, auditName: 'Security',
  deployId: 'drun_2', deployStartedAt: 900_000, environmentName: 'production', ...over,
});

function setup(opts: { job?: Partial<Job> | null; now?: number; midTurn?: string | null; candidates?: ReportedAuditJob[] } = {}) {
  const job: Job | null = opts.job === null ? null : ({
    id: 'job_a', projectId: 'p1', status: 'completed', updatedAt: REPORTED_AT, archivedAt: null, pinnedAt: null, keptAt: null, unarchivedAt: null,
    ...opts.job,
  } as unknown as Job);
  const archive = vi.fn((_id: string, reason: unknown, now: number) => { if (job) Object.assign(job, { archivedAt: now, archiveReason: reason }); return true; });
  const reclaimSession = vi.fn(async () => ({}));
  const emit = vi.fn();
  const reaper = new DeployAuditJobReaper({
    reportedAuditJobs: () => opts.candidates ?? [reported()],
    jobService: { get: () => job, archive },
    jobLifecycleService: { reclaimSession },
    coderMidTurn: () => opts.midTurn ?? null,
    eventBus: { emit },
    now: () => opts.now ?? REPORTED_AT + QUIET,
  });
  return { reaper, archive, reclaimSession, emit, job };
}

describe('DeployAuditJobReaper', () => {
  it('ends a reported, quiet audit job’s session, removes its snapshot and archives it with the reason', async () => {
    const t = setup();
    expect(await t.reaper.tick()).toEqual(['job_a']);
    expect(t.reclaimSession).toHaveBeenCalledWith('job_a', { cleanupWorktree: true, discardWork: true });
    expect(t.archive).toHaveBeenCalledWith('job_a', {
      kind: 'deploy_audit_reported', auditName: 'Security', deployId: 'drun_2', environmentName: 'production',
    }, REPORTED_AT + QUIET, REPORTED_AT);
    expect(t.emit).toHaveBeenCalledWith('job:change', t.job, 'updated');
  });

  it('leaves it open while it is not quiet: since its report, and since the job last changed (a person asking about a finding)', async () => {
    expect(await setup({ now: REPORTED_AT + QUIET - 1 }).reaper.tick()).toEqual([]);
    const talkedTo = setup({ job: { updatedAt: REPORTED_AT + 60_000 }, now: REPORTED_AT + QUIET });
    expect(await talkedTo.reaper.tick()).toEqual([]);
    expect(talkedTo.reclaimSession).not.toHaveBeenCalled();
  });

  it('never cuts a coder off mid-turn', async () => {
    const t = setup({ midTurn: "the coder's chat turn is in flight" });
    expect(await t.reaper.tick()).toEqual([]);
    expect(t.reclaimSession).not.toHaveBeenCalled();
  });

  it('leaves jobs a person pinned, kept, archived, or un-archived since the report', async () => {
    for (const job of [{ pinnedAt: 5 }, { keptAt: 5 }, { archivedAt: 5 }, { unarchivedAt: REPORTED_AT + 1 }]) {
      const t = setup({ job });
      expect(await t.reaper.tick()).toEqual([]);
      expect(t.reclaimSession).not.toHaveBeenCalled();
    }
    // An un-archive from before the report was about an earlier verdict, not this one.
    expect(await setup({ job: { unarchivedAt: REPORTED_AT - 1 } }).reaper.tick()).toEqual(['job_a']);
  });

  it('skips a job that no longer exists, and one failing job does not stop the sweep', async () => {
    expect(await setup({ job: null }).reaper.tick()).toEqual([]);
    const t = setup({ candidates: [reported({ jobId: 'job_x' }), reported()] });
    t.reclaimSession.mockImplementationOnce(async () => { throw new Error('teardown blew up'); });
    expect(await t.reaper.tick()).toEqual(['job_a']);
  });
});
