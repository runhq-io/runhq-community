import { describe, it, expect, vi } from 'vitest';
import { lastDeployAuditPass, type DeployAudit, type DeployAuditAnswer, type DeployRecord } from '@runhq/server-protocol';
import { DeployService, DeployAuditReportError } from './DeployService.js';
import { DeployAuditRunError, DeployAuditRunner, type DeployAuditPlan, type DeployAuditPlanRequest, type DeployAuditRunRequest } from './deployAudits/DeployAuditRunner.js';
import type { DeployAuditJobStartRequest } from './deployAudits/DeployAuditJobs.js';

/*
 * Whole-project deploy audits run as jobs: the deploy waits for a gating one's
 * `runhq audit report`, goes on without a report-only one, and every road out
 * of the wait (report, Stop, the job ending, the bound, a restart) leaves the
 * run saying what happened. And every audit's answer is judged by its coverage:
 * a partial review is `incomplete`, never `passed`.
 */

function makeTerminalManager() {
  const handlers = new Set<(sessionId: string, code: number, signal?: number) => void>();
  const sessions = new Map<string, { agentId: string }>();
  let n = 0;
  return {
    createSession: vi.fn((agentId: string, _options: any) => { const id = `term${++n}`; sessions.set(id, { agentId }); return id; }),
    getCleanLog: vi.fn((id: string) => `log-${id}`),
    getCleanLineCount: vi.fn(() => 0),
    wasInterrupted: vi.fn(() => false),
    getSession: vi.fn((id: string) => sessions.get(id)),
    write: vi.fn(),
    close: vi.fn(),
    on: vi.fn((e: string, h: any) => { if (e === 'exit') handlers.add(h); }),
    off: vi.fn((e: string, h: any) => { if (e === 'exit') handlers.delete(h); }),
    emitExit: (id: string, code: number, signal = 0) => { for (const h of [...handlers]) h(id, code, signal); sessions.delete(id); },
  };
}

const ANSWER = (summary: string, findings: DeployAuditAnswer['findings'] = [], coverage: DeployAuditAnswer['coverage'] = { complete: true, notReviewed: null }): DeployAuditAnswer =>
  ({ summary, findings, coverage });

/** An inline runner whose `changes` audits answer at once with `answer`; `project` audits go to a job. */
function makeRunner(tm: ReturnType<typeof makeTerminalManager>, answer: () => DeployAuditAnswer = () => ANSWER('ok'), opts: { widen?: boolean } = {}) {
  return {
    plan: vi.fn(async (req: DeployAuditPlanRequest): Promise<DeployAuditPlan> => {
      if (req.audit.scope === 'project') return { review: 'job', job: { kind: 'project', widenedReason: null } };
      if (opts.widen) return { review: 'job', job: { kind: 'project', widenedReason: 'it has not passed before' } };
      return { review: 'inline', changes: { fromSha: 'a', toSha: 'b', since: 'deploy', files: [], fileCount: 0, diff: '', truncated: false } };
    }),
    run: vi.fn(async (req: DeployAuditRunRequest) => {
      const tid = tm.createSession(req.agentId, {});
      req.onSession(tid);
      tm.emitExit(tid, 0);
      return answer();
    }),
  };
}

/** The audit-jobs double: each start makes a job the test can end, archive or delete. */
function makeAuditJobs() {
  const jobs = new Map<string, { id: string; projectId: string; endedAt: number | null; archivedAt: number | null }>();
  let n = 0;
  const starts: DeployAuditJobStartRequest[] = [];
  return {
    jobs,
    starts,
    start: vi.fn(async (req: DeployAuditJobStartRequest) => {
      starts.push(req);
      const id = `job${++n}`;
      jobs.set(id, { id, projectId: req.projectId, endedAt: null, archivedAt: null });
      return { jobId: id, worktreePath: `/wt/audit-${n}` };
    }),
    stop: vi.fn(async (jobId: string) => { const j = jobs.get(jobId); if (j) j.endedAt = Date.now(); }),
    finish: vi.fn(),
  };
}

const AUDIT = (over: Partial<DeployAudit> = {}): DeployAudit => ({
  id: 'daud_sec', name: 'Security', kind: 'security', instructions: 'find holes', scope: 'project',
  blockAt: 'high', enabled: true, ...over,
});
const ENV = (over: any = {}) => ({ id: 'stg', name: 'staging', branch: 'main', command: 'echo deploy', onDeploySuccess: 'none', ...over });
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

function makeService(opts: {
  audits: DeployAudit[];
  envs?: any[];
  tm?: ReturnType<typeof makeTerminalManager>;
  runner?: any;
  auditJobs?: ReturnType<typeof makeAuditJobs> | null;
  history?: DeployRecord[];
  waitMs?: number;
}) {
  const tm = opts.tm ?? makeTerminalManager();
  const history: DeployRecord[] = opts.history ?? [];
  const envs = opts.envs ?? [ENV()];
  const auditJobs = opts.auditJobs === undefined ? makeAuditJobs() : opts.auditJobs;
  const projectService = {
    get: () => ({ id: 'p1', name: 'Proj', startingFolder: process.cwd(), deployConfig: { environments: envs, audits: opts.audits } }),
    list: () => [{ id: 'p1' }],
    getDeployHistory: () => history,
    addDeployRecord: (_p: string, r: DeployRecord) => { history.unshift(r); },
    updateDeployRecord: (_p: string, id: string, patch: Partial<DeployRecord>) => {
      const r = history.find((x) => x.id === id); if (!r) return null; Object.assign(r, patch); return r;
    },
  };
  const eventBus = { emit: vi.fn() };
  const deps: any = {
    serverId: 's1', projectService, terminalManager: tm, eventBus,
    canonicalTaskApi: { syncDeploy: vi.fn().mockResolvedValue(undefined) },
    auditRunner: opts.runner ?? makeRunner(tm),
    ...(auditJobs ? { auditJobs } : {}),
    getJob: (id: string) => auditJobs?.jobs.get(id) ?? null,
    ...(opts.waitMs !== undefined ? { auditJobWaitMs: opts.waitMs } : {}),
  };
  return { svc: new DeployService(deps), history, tm, auditJobs: auditJobs!, eventBus };
}

const REPORT = (over: Record<string, unknown> = {}) => ({
  summary: 'Full audit, all units covered.',
  findings: [],
  coverage: { complete: true, notReviewed: null },
  ...over,
});

describe('DeployService — inline audits are judged by their coverage', () => {
  it('a gating partial review is never a pass: its changes go to a job, whose report decides', async () => {
    const tm = makeTerminalManager();
    const partial = ANSWER('read the newest changes', [], { complete: false, notReviewed: 'the api/ v2 controllers' });
    const { svc, history, auditJobs } = makeService({ audits: [AUDIT({ scope: 'changes' })], tm, runner: makeRunner(tm, () => partial) });
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    // Not a dead end: the deploy holds while a job reviews the same commits.
    expect(auditJobs.starts).toHaveLength(1);
    expect(auditJobs.starts[0].review).toMatchObject({
      kind: 'changes', fromSha: 'a', toSha: 'b', since: 'deploy',
      why: expect.stringContaining('it did not review: the api/ v2 controllers'),
    });
    expect(history[0].audits![0]).toMatchObject({ outcome: 'running', jobId: 'job1', jobChanges: { fromSha: 'a', toSha: 'b' }, summary: null, coverage: null });
    expect(history[0]).toMatchObject({ outcome: 'running', phase: 'auditing' });
    expect(lastDeployAuditPass(history, 'daud_sec')).toBeNull();

    svc.receiveAuditJobReport({ id: 'job1', projectId: 'p1' }, REPORT({ summary: 'Every changed file reviewed.' }));
    await flush();
    expect(history[0].audits![0]).toMatchObject({ outcome: 'passed', summary: 'Every changed file reviewed.' });
    expect(history[0].phase).toBe('deploying');
    expect(lastDeployAuditPass(history, 'daud_sec')).not.toBeNull();
  });

  it('a job that is incomplete too blocks a gating audit', async () => {
    const tm = makeTerminalManager();
    const partial = ANSWER('partial', [], { complete: false, notReviewed: 'deps' });
    const { svc, history } = makeService({ audits: [AUDIT({ scope: 'changes' })], tm, runner: makeRunner(tm, () => partial) });
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    svc.receiveAuditJobReport({ id: 'job1', projectId: 'p1' }, REPORT({ coverage: { complete: false, notReviewed: 'the vendored bundle' } }));
    await flush();
    expect(history[0].audits![0]).toMatchObject({ outcome: 'incomplete', coverage: { notReviewed: 'the vendored bundle' } });
    expect(history[0].outcome).toBe('failure');
  });

  it('without a job service, a gating partial review cannot be handed on and the audit says why', async () => {
    const tm = makeTerminalManager();
    const partial = ANSWER('read the newest changes', [], { complete: false, notReviewed: 'the api/ v2 controllers' });
    const { svc, history } = makeService({ audits: [AUDIT({ scope: 'changes' })], tm, runner: makeRunner(tm, () => partial), auditJobs: null });
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    expect(history[0].audits![0]).toMatchObject({ outcome: 'error', error: expect.stringContaining('cannot run audit jobs') });
    expect(history[0].outcome).toBe('failure');
    expect(lastDeployAuditPass(history, 'daud_sec')).toBeNull();
  });

  it('changes too many for an inline pass are planned as a changes job; it joins only a job on the same commits', async () => {
    const tm = makeTerminalManager();
    const runner = makeRunner(tm);
    runner.plan.mockImplementation(async () => ({
      review: 'job', job: { kind: 'changes', fromSha: 'a', toSha: 'b', since: 'audit', fileCount: 376, why: 'too many' },
    }));
    const envs = [ENV(), ENV({ id: 'prd', name: 'production' }), ENV({ id: 'dev', name: 'dev' })];
    const { svc, history, auditJobs } = makeService({ audits: [AUDIT({ scope: 'changes' })], tm, runner, envs });
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    expect(runner.run).not.toHaveBeenCalled();
    expect(history[0].audits![0]).toMatchObject({ outcome: 'running', jobId: 'job1', jobChanges: { fromSha: 'a', toSha: 'b' } });

    // Same commits elsewhere: one job answers both.
    await svc.trigger({ projectId: 'p1', environmentId: 'prd' });
    await flush();
    expect(auditJobs.start).toHaveBeenCalledTimes(1);
    expect(history[0].audits![0]).toMatchObject({ jobId: 'job1', jobChanges: { fromSha: 'a', toSha: 'b' } });

    // A whole-project review is not covered by a changes job: a job of its own.
    runner.plan.mockImplementation(async () => ({ review: 'job', job: { kind: 'project', widenedReason: null } }));
    await svc.trigger({ projectId: 'p1', environmentId: 'dev' });
    await flush();
    expect(auditJobs.start).toHaveBeenCalledTimes(2);
    expect(history[0].audits![0]).toMatchObject({ jobId: 'job2', jobChanges: null });
  });

  it('a report-only audit that is incomplete is shown as such, and the deploy goes on', async () => {
    const tm = makeTerminalManager();
    const partial = ANSWER('partial', [], { complete: false, notReviewed: 'half of it' });
    const { svc, history } = makeService({ audits: [AUDIT({ scope: 'changes', blockAt: null })], tm, runner: makeRunner(tm, () => partial), auditJobs: null });
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    expect(history[0].audits![0].outcome).toBe('incomplete');
    expect(history[0].phase).toBe('deploying');
  });

  it('blocking findings block whatever the coverage says', async () => {
    const tm = makeTerminalManager();
    const answer = ANSWER('found one', [{ severity: 'critical', title: 'rce', detail: 'd' }], { complete: false, notReviewed: 'rest' });
    const { svc, history } = makeService({ audits: [AUDIT({ scope: 'changes' })], tm, runner: makeRunner(tm, () => answer), auditJobs: null });
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    expect(history[0].audits![0].outcome).toBe('blocked');
  });
});

describe('DeployService — whole-project audits run as jobs', () => {
  it('starts a job for a gating project audit, waits for its report, then deploys', async () => {
    const { svc, history, auditJobs, tm } = makeService({ audits: [AUDIT()] });
    const rec = await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();

    expect(auditJobs.start).toHaveBeenCalledTimes(1);
    expect(auditJobs.starts[0]).toMatchObject({ projectId: 'p1', projectName: 'Proj', environmentName: 'staging', branch: 'main', review: { kind: 'project', widenedReason: null }, deployWaits: true });
    expect(history[0].audits![0]).toMatchObject({ outcome: 'running', jobId: 'job1' });
    expect(history[0]).toMatchObject({ outcome: 'running', phase: 'auditing', terminalId: null });
    // Waiting on the job is a live run, not an orphan.
    expect(svc.isRunning('p1', 'stg')).toBe(true);
    expect(svc.auditJobAwaitingReport({ id: 'job1', projectId: 'p1' })).toBe(true);
    expect(tm.createSession).not.toHaveBeenCalled();

    const answer = svc.receiveAuditJobReport({ id: 'job1', projectId: 'p1' }, REPORT({ findings: [{ severity: 'medium', title: 'm', detail: 'd', file: null, line: null, fix: null }] }));
    expect(answer).toEqual({ outcome: 'passed', runs: [{ recordId: rec.id, environmentName: 'staging', deployRunning: true }] });
    await flush();

    expect(history[0].audits![0]).toMatchObject({ outcome: 'passed', summary: 'Full audit, all units covered.', coverage: { complete: true, notReviewed: null }, jobId: 'job1' });
    expect(history[0].audits![0].reportedAt).toEqual(expect.any(Number));
    expect(auditJobs.finish).toHaveBeenCalledWith('job1', 'Audit reported: passed · 1 finding');
    expect(svc.auditJobAwaitingReport({ id: 'job1', projectId: 'p1' })).toBe(false);
    expect(history[0].phase).toBe('deploying');
    expect(tm.createSession.mock.calls.at(-1)![1].command).toBe('echo deploy');
    // A whole-project pass counts as a pass (cooldown, the next changes audit's base).
    expect(lastDeployAuditPass(history, 'daud_sec')).not.toBeNull();
  });

  it('a changes audit with nothing to diff against widens to a job too — never an inline skim', async () => {
    const tm = makeTerminalManager();
    const runner = makeRunner(tm, () => ANSWER('ok'), { widen: true });
    const { svc, auditJobs } = makeService({ audits: [AUDIT({ scope: 'changes' })], tm, runner });
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    expect(runner.run).not.toHaveBeenCalled();
    expect(auditJobs.starts[0].review).toEqual({ kind: 'project', widenedReason: 'it has not passed before' });
  });

  it('blocking findings in the report stop the deploy', async () => {
    const { svc, history, tm } = makeService({ audits: [AUDIT()] });
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    const r = svc.receiveAuditJobReport({ id: 'job1', projectId: 'p1' }, REPORT({ findings: [{ severity: 'high', title: 'idor', detail: 'invoices', file: 'api/inv.php', line: 8, fix: 'scope it' }] }));
    expect(r.outcome).toBe('blocked');
    await flush();
    expect(history[0].outcome).toBe('failure');
    expect(history[0].audits![0].outcome).toBe('blocked');
    expect(tm.createSession).not.toHaveBeenCalled();
  });

  it('an incomplete report blocks a gating audit', async () => {
    const { svc, history } = makeService({ audits: [AUDIT()] });
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    expect(svc.receiveAuditJobReport({ id: 'job1', projectId: 'p1' }, REPORT({ coverage: { complete: false, notReviewed: 'the Node apps' } })).outcome).toBe('incomplete');
    await flush();
    expect(history[0].outcome).toBe('failure');
  });

  it('a report-only project audit does not hold the deploy; its report lands on the run later', async () => {
    const { svc, history, tm, auditJobs } = makeService({ audits: [AUDIT({ blockAt: null })] });
    const rec = await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    expect(auditJobs.starts[0].deployWaits).toBe(false);
    expect(history[0].phase).toBe('deploying');
    tm.emitExit(history[0].terminalId!, 0);
    await flush();
    expect(history[0].outcome).toBe('success');
    // The job's audit is the job's: the deploy ending does not cancel it.
    expect(history[0].audits![0]).toMatchObject({ outcome: 'running', jobId: 'job1' });

    const r = svc.receiveAuditJobReport({ id: 'job1', projectId: 'p1' }, REPORT());
    expect(r.runs).toEqual([{ recordId: rec.id, environmentName: 'staging', deployRunning: false }]);
    expect(history[0].audits![0].outcome).toBe('passed');
    expect(history[0].audits![0].reportedAt!).toBeGreaterThanOrEqual(history[0].finishedAt!);
  });

  it('a deploy command that fails does not cancel a report-only audit still with its job', async () => {
    const { svc, history, tm } = makeService({ audits: [AUDIT({ blockAt: null })] });
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    tm.emitExit(history[0].terminalId!, 1);
    await flush();
    expect(history[0].outcome).toBe('failure');
    expect(history[0].audits![0]).toMatchObject({ outcome: 'running', jobId: 'job1' });
    expect(svc.receiveAuditJobReport({ id: 'job1', projectId: 'p1' }, REPORT()).outcome).toBe('passed');
  });

  it('Stop while waiting ends the job and cancels the run', async () => {
    const { svc, history, auditJobs } = makeService({ audits: [AUDIT()] });
    const rec = await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    expect(svc.interrupt({ projectId: 'p1', recordId: rec.id }).id).toBe(rec.id);
    await flush();
    expect(auditJobs.stop).toHaveBeenCalledWith('job1');
    expect(history[0].outcome).toBe('cancelled');
    expect(history[0].audits![0].outcome).toBe('cancelled');
    // A stopped audit takes no report.
    expect(() => svc.receiveAuditJobReport({ id: 'job1', projectId: 'p1' }, REPORT())).toThrow(/was stopped/);
  });

  it('a job ended, archived or deleted before it reported fails the audit, and the deploy stops waiting', async () => {
    for (const end of ['ended', 'archived', 'deleted'] as const) {
      const { svc, history, auditJobs } = makeService({ audits: [AUDIT()] });
      await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
      await flush();
      const job = auditJobs.jobs.get('job1')!;
      if (end === 'ended') job.endedAt = Date.now();
      if (end === 'archived') job.archivedAt = Date.now();
      svc.onAuditJobChange(job, end === 'deleted' ? 'deleted' : 'updated');
      await flush();
      expect(history[0].audits![0]).toMatchObject({ outcome: 'error', error: expect.stringContaining('before it reported') });
      expect(history[0].outcome).toBe('failure');
    }
  });

  it('a job status change that is not an end changes nothing', async () => {
    const { svc, history, auditJobs } = makeService({ audits: [AUDIT()] });
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    svc.onAuditJobChange(auditJobs.jobs.get('job1')!, 'updated');
    svc.onAuditJobChange({ id: 'unrelated', endedAt: 1, archivedAt: null }, 'updated');
    await flush();
    expect(history[0].audits![0].outcome).toBe('running');
    expect(history[0].outcome).toBe('running');
  });

  it('past the wait bound the deploy fails, the job goes on, and its late report still lands', async () => {
    vi.useFakeTimers();
    try {
      const { svc, history, auditJobs } = makeService({ audits: [AUDIT()], waitMs: 60_000 });
      await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
      await flush();
      await vi.advanceTimersByTimeAsync(60_001);
      await flush();
      expect(history[0].outcome).toBe('failure');
      expect(history[0].audits![0]).toMatchObject({ outcome: 'error', error: expect.stringContaining('stopped waiting') });
      expect(auditJobs.stop).not.toHaveBeenCalled();

      expect(svc.receiveAuditJobReport({ id: 'job1', projectId: 'p1' }, REPORT()).outcome).toBe('passed');
      expect(history[0].audits![0]).toMatchObject({ outcome: 'passed', error: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a second deploy joins the job already doing the audit, and one report answers both', async () => {
    const tm = makeTerminalManager();
    const envs = [ENV(), ENV({ id: 'prod', name: 'production' })];
    const { svc, history, auditJobs } = makeService({ audits: [AUDIT()], envs, tm });
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    await svc.trigger({ projectId: 'p1', environmentId: 'prod' });
    await flush();
    expect(auditJobs.start).toHaveBeenCalledTimes(1);
    expect(history.map((r) => r.audits![0].jobId)).toEqual(['job1', 'job1']);

    const r = svc.receiveAuditJobReport({ id: 'job1', projectId: 'p1' }, REPORT());
    expect(r.runs.map((x) => x.environmentName).sort()).toEqual(['production', 'staging']);
    await flush();
    expect(history.map((x) => x.phase)).toEqual(['deploying', 'deploying']);
  });

  it('lists a reported audit job once, on the latest deploy its report is recorded on — and none still awaiting a report', async () => {
    const tm = makeTerminalManager();
    const envs = [ENV(), ENV({ id: 'prod', name: 'production' })];
    const { svc, history } = makeService({ audits: [AUDIT()], envs, tm });
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    await svc.trigger({ projectId: 'p1', environmentId: 'prod' });
    await flush();
    expect(svc.reportedAuditJobs()).toEqual([]);

    svc.receiveAuditJobReport({ id: 'job1', projectId: 'p1' }, REPORT());
    const latest = history[0];
    expect(svc.reportedAuditJobs()).toEqual([{
      jobId: 'job1', projectId: 'p1', reportedAt: latest.audits![0].reportedAt, auditName: 'Security',
      deployId: latest.id, deployStartedAt: latest.startedAt, environmentName: 'production',
    }]);
  });

  it('Stop on one of two deploys sharing a job leaves the job to the other', async () => {
    const envs = [ENV(), ENV({ id: 'prod', name: 'production' })];
    const { svc, history, auditJobs } = makeService({ audits: [AUDIT()], envs });
    const first = await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    await svc.trigger({ projectId: 'p1', environmentId: 'prod' });
    await flush();
    svc.interrupt({ projectId: 'p1', recordId: first.id });
    await flush();
    expect(auditJobs.stop).not.toHaveBeenCalled();
    expect(history.find((r) => r.id === first.id)!.outcome).toBe('cancelled');
    expect(svc.receiveAuditJobReport({ id: 'job1', projectId: 'p1' }, REPORT()).runs.map((x) => x.environmentName)).toEqual(['production']);
  });

  it('refuses a report that does not hold to the contract, saying what to correct', async () => {
    const { svc } = makeService({ audits: [AUDIT()] });
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    const job = { id: 'job1', projectId: 'p1' };
    const refusal = (raw: unknown) => { try { svc.receiveAuditJobReport(job, raw); return null; } catch (e) { return e as DeployAuditReportError; } };

    expect(refusal([])?.status).toBe(400);
    expect(refusal(REPORT({ coverage: undefined }))?.message).toMatch(/`coverage.complete` must be true or false/);
    expect(refusal(REPORT({ coverage: { complete: false, notReviewed: '' } }))?.message).toMatch(/`coverage.notReviewed` must say what was not reviewed/);
    expect(refusal(REPORT({ summary: '' }))?.message).toMatch(/`summary` must be a non-empty string/);
    expect(refusal(REPORT({ findings: [{ severity: 'urgent', title: 't', detail: 'd' }, { severity: 'low', title: 'ok', detail: 'd' }] }))?.message)
      .toMatch(/finding 1 needs a `severity`/);
    // Nothing was recorded by a refusal; a correct report still goes in once.
    expect(svc.auditJobAwaitingReport(job)).toBe(true);
    expect(refusal(REPORT())).toBeNull();
    expect(refusal(REPORT())?.status).toBe(409);
    expect(refusal(REPORT())?.message).toMatch(/already reported/);
  });

  it('a job that is not a deploy audit cannot report one', () => {
    const { svc } = makeService({ audits: [AUDIT()] });
    expect(() => svc.receiveAuditJobReport({ id: 'other', projectId: 'p1' }, REPORT())).toThrow(DeployAuditReportError);
    expect(svc.auditJobAwaitingReport({ id: 'other', projectId: 'p1' })).toBe(false);
  });

  it('a job that cannot be started is the audit\'s error, naming the coder to sign in', async () => {
    const auditJobs = makeAuditJobs();
    auditJobs.start.mockRejectedValueOnce(new DeployAuditRunError('No coder is signed in on this workspace', { signInNeeded: 'claude' }));
    const { svc, history } = makeService({ audits: [AUDIT()], auditJobs });
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    expect(history[0].audits![0]).toMatchObject({ outcome: 'error', signInNeeded: 'claude' });
    expect(history[0].outcome).toBe('failure');
  });

  it('a workspace with no job service records an error rather than skimming inline', async () => {
    const tm = makeTerminalManager();
    const runner = makeRunner(tm);
    const { svc, history } = makeService({ audits: [AUDIT()], tm, runner, auditJobs: null });
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    expect(runner.run).not.toHaveBeenCalled();
    expect(history[0].audits![0]).toMatchObject({ outcome: 'error', error: expect.stringContaining('cannot run audit jobs') });
  });

  it('after a restart: a run waiting on a job is finalized interrupted, the audit stays the job\'s, and a gone job is recorded', async () => {
    const auditJobs = makeAuditJobs();
    const audit = (jobId: string) => ({ auditId: 'daud_sec', name: 'Security', kind: 'security', blockAt: 'high', scope: 'project', outcome: 'running', jobId, startedAt: 1 });
    const history = [
      { id: 'r-live', projectId: 'p1', environmentId: 'stg', environmentName: 'staging', branch: 'main', command: 'x', startedAt: 2, outcome: 'running', phase: 'auditing', terminalId: null, terminalAgentId: 'deploy-p1', audits: [audit('job-live')] },
      { id: 'r-gone', projectId: 'p1', environmentId: 'prod', environmentName: 'production', branch: 'main', command: 'x', startedAt: 1, outcome: 'failure', finishedAt: 1, audits: [audit('job-gone')] },
    ] as unknown as DeployRecord[];
    auditJobs.jobs.set('job-live', { id: 'job-live', projectId: 'p1', endedAt: null, archivedAt: null });
    const { svc } = makeService({ audits: [AUDIT()], auditJobs, history });

    svc.reconcileOrphanedRuns();
    const live = history.find((r) => r.id === 'r-live')!;
    expect(live).toMatchObject({ outcome: 'failure', interrupted: true });
    expect(live.audits![0]).toMatchObject({ outcome: 'running', jobId: 'job-live' });
    expect(history.find((r) => r.id === 'r-gone')!.audits![0]).toMatchObject({ outcome: 'error', error: expect.stringContaining('no longer exists') });

    // Watched again: its end is heard, and its report still lands.
    expect(svc.receiveAuditJobReport({ id: 'job-live', projectId: 'p1' }, REPORT()).outcome).toBe('passed');
    expect(live.audits![0].outcome).toBe('passed');
  });
});

describe('DeployService — a whole-project audit reviews the whole project once per cooldown', () => {
  // Regression: with a 120 h cooldown and every whole-project review blocked, each redeploy by Deploy until it works
  // (once on the very same commit) reviewed all 2,200 files again: 4 whole-project jobs in 24 h.
  const HIGH = { severity: 'high' as const, title: 'Token in URL', detail: 'Leaks via Referer.', file: 'api/auth.ts', line: 12, fix: 'Move it to a header.' };
  const realRunner = () => new DeployAuditRunner({
    terminal: {} as any, skills: { resolve: vi.fn() }, resolveCoder: () => 'claude', preferredCoder: () => 'claude', runInTerminal: vi.fn(),
    git: vi.fn(async () => ''),
  });
  // The deploy's commit is this checkout's HEAD.
  const envs = [ENV({ branch: 'HEAD' }), ENV({ id: 'prod', name: 'production', branch: 'HEAD' })];

  it('after a blocked whole-project review, a redeploy reviews only the changes since and re-checks the open findings', async () => {
    const { svc, history, auditJobs, tm } = makeService({ audits: [AUDIT({ cooldownHours: 120 })], envs, runner: realRunner() });
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    expect(auditJobs.starts[0].review).toEqual({ kind: 'project', widenedReason: null });
    expect(svc.receiveAuditJobReport({ id: 'job1', projectId: 'p1' }, REPORT({ findings: [HIGH], coverage: { complete: false, notReviewed: 'cross-unit round 2' } })).outcome).toBe('blocked');
    await flush();
    expect(history[0].outcome).toBe('failure');
    const sha = history[0].commitSha!;
    expect(sha).toMatch(/^[0-9a-f]{40}$/);

    // The same commit deployed again (to another environment, too): no second whole-project job.
    await svc.trigger({ projectId: 'p1', environmentId: 'prod' });
    await flush();
    expect(auditJobs.start).toHaveBeenCalledTimes(2);
    expect(auditJobs.starts[1].review).toMatchObject({
      kind: 'changes', fromSha: sha, toSha: sha, since: 'review', fileCount: 0,
      recheck: { findings: [expect.objectContaining({ severity: 'high', title: 'Token in URL' })] },
    });
    expect(history[0].audits![0]).toMatchObject({ outcome: 'running', jobId: 'job2', jobChanges: { fromSha: sha, toSha: sha } });

    // Still there: it blocks again. Fixed: the deploy goes on.
    expect(svc.receiveAuditJobReport({ id: 'job2', projectId: 'p1' }, REPORT({ findings: [HIGH] })).outcome).toBe('blocked');
    await flush();
    expect(history[0].outcome).toBe('failure');
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    expect(auditJobs.starts[2].review).toMatchObject({ kind: 'changes', recheck: { findings: [expect.objectContaining({ title: 'Token in URL' })] } });
    expect(svc.receiveAuditJobReport({ id: 'job3', projectId: 'p1' }, REPORT()).outcome).toBe('passed');
    await flush();
    expect(history[0].phase).toBe('deploying');
    expect(tm.createSession.mock.calls.at(-1)![1].command).toBe('echo deploy');
  });

  it('with no cooldown, every deploy still reviews the whole project', async () => {
    const { svc, auditJobs } = makeService({ audits: [AUDIT()], envs, runner: realRunner() });
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    svc.receiveAuditJobReport({ id: 'job1', projectId: 'p1' }, REPORT({ findings: [HIGH] }));
    await flush();
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    expect(auditJobs.starts[1].review).toEqual({ kind: 'project', widenedReason: null });
  });
});

