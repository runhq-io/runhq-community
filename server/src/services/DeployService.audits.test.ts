import { describe, it, expect, vi } from 'vitest';
import { DeployService } from './DeployService.js';
import type { DeployAudit, DeployAuditAnswer, DeployRecord } from '@runhq/server-protocol';
import { DeployAuditRunError, type DeployAuditPlan, type DeployAuditPlanRequest, type DeployAuditRunRequest } from './deployAudits/DeployAuditRunner.js';

/** An auditor's answer; a complete review unless `coverage` says otherwise. */
const ANSWER = (summary: string, findings: DeployAuditAnswer['findings'] = [], coverage: DeployAuditAnswer['coverage'] = { complete: true, notReviewed: null }): DeployAuditAnswer =>
  ({ summary, findings, coverage });

/**
 * The runner's plan, as the real one decides it for these tests: a `project`
 * audit reviews the whole project; a `changes` audit its changes (the tests
 * that need the widening pass `widen`). Every request is kept.
 */
function makePlanner(widen = false) {
  const requests: DeployAuditPlanRequest[] = [];
  const plan = vi.fn(async (req: DeployAuditPlanRequest): Promise<DeployAuditPlan> => {
    requests.push(req);
    if (req.audit.scope === 'project') return { review: 'job', job: { kind: 'project', widenedReason: null } };
    if (widen) return { review: 'job', job: { kind: 'project', widenedReason: 'it has not passed before' } };
    return { review: 'inline', changes: { fromSha: 'a', toSha: 'b', since: 'deploy', files: [], fileCount: 0, diff: '', truncated: false } };
  });
  return { plan, requests };
}

/** Terminal double: distinct session id per createSession, exit routed by id. */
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

/**
 * An audit runner double. Each call opens a terminal the way the real one does
 * (`onSession` before it answers) and waits until the test settles it.
 */
function makeAuditRunner(tm: ReturnType<typeof makeTerminalManager>) {
  const calls: Array<{ req: DeployAuditRunRequest; terminalId: string; resolve: (a: DeployAuditAnswer) => void; reject: (e: Error) => void }> = [];
  const planner = makePlanner();
  return {
    calls,
    plans: planner.requests,
    plan: planner.plan,
    run: vi.fn((req: DeployAuditRunRequest) => new Promise<DeployAuditAnswer>((resolve, reject) => {
      const terminalId = tm.createSession(req.agentId, { label: 'audit' });
      req.onSession(terminalId);
      calls.push({ req, terminalId, resolve, reject });
    })),
  };
}

const AUDIT = (over: Partial<DeployAudit> = {}): DeployAudit => ({
  id: 'daud_sec', name: 'Security', kind: 'security', instructions: 'find holes', scope: 'changes',
  blockAt: 'high', enabled: true, ...over,
});

function makeService(opts: { env: any; audits: DeployAudit[]; tm: ReturnType<typeof makeTerminalManager>; runner?: any; history?: DeployRecord[] }) {
  const history: DeployRecord[] = opts.history ?? [];
  const projectService = {
    get: () => ({ id: 'p1', name: 'Proj', startingFolder: process.cwd(), deployConfig: { environments: [opts.env], audits: opts.audits } }),
    list: () => [],
    getDeployHistory: () => history,
    addDeployRecord: (_p: string, r: DeployRecord) => { history.unshift(r); },
    updateDeployRecord: (_p: string, id: string, patch: Partial<DeployRecord>) => {
      const r = history.find((x) => x.id === id); if (!r) return null; Object.assign(r, patch); return r;
    },
  };
  const deps: any = {
    serverId: 's1', projectService, terminalManager: opts.tm, eventBus: { emit: vi.fn() },
    canonicalTaskApi: { syncDeploy: vi.fn().mockResolvedValue(undefined) },
    ...(opts.runner ? { auditRunner: opts.runner } : {}),
  };
  return { svc: new DeployService(deps), history };
}

const ENV = (over: any = {}) => ({ id: 'stg', name: 'staging', branch: 'main', command: 'echo deploy', onDeploySuccess: 'none', ...over });
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

describe('DeployService — the audit phase', () => {
  it('runs tests → audits → deploy, each audit in its own terminal', async () => {
    const tm = makeTerminalManager();
    const runner = makeAuditRunner(tm);
    const { svc, history } = makeService({ env: ENV({ testCommand: 'npm test' }), audits: [AUDIT(), AUDIT({ id: 'daud_perf', name: 'Performance', blockAt: null })], tm, runner });

    const rec = await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    expect(rec.phase).toBe('testing');
    expect(rec.audits?.map((a) => [a.auditId, a.outcome])).toEqual([['daud_sec', 'queued'], ['daud_perf', 'queued']]);

    tm.emitExit('term1', 0); // tests pass
    await flush();
    expect(history[0].phase).toBe('auditing');
    expect(runner.calls).toHaveLength(1);
    expect(history[0].audits![0].outcome).toBe('running');
    expect(history[0].terminalId).toBe(runner.calls[0].terminalId);
    expect(history[0].deployStartedAt).toBeNull();

    // The security audit finds only a medium — below its "high" bar.
    tm.emitExit(runner.calls[0].terminalId, 0);
    runner.calls[0].resolve(ANSWER('ok', [{ severity: 'medium', title: 'm', detail: 'd' }]));
    await flush();
    expect(history[0].audits![0]).toMatchObject({ outcome: 'passed', summary: 'ok', logTail: `log-${runner.calls[0].terminalId}` });
    expect(runner.calls).toHaveLength(2);

    // The report-only audit finds a critical: shown, never blocking.
    tm.emitExit(runner.calls[1].terminalId, 0);
    runner.calls[1].resolve(ANSWER('slow', [{ severity: 'critical', title: 'n+1', detail: 'd' }]));
    await flush();
    expect(history[0].audits![1].outcome).toBe('passed');
    expect(history[0].phase).toBe('deploying');
    const deployTerminal = history[0].terminalId!;
    expect(tm.createSession.mock.calls.at(-1)![1].command).toBe('echo deploy');

    tm.emitExit(deployTerminal, 0);
    expect(history[0].outcome).toBe('success');
  });

  it('blocks the deploy on a finding at or above blockAt, and skips the audits after it', async () => {
    const tm = makeTerminalManager();
    const runner = makeAuditRunner(tm);
    const { svc, history } = makeService({ env: ENV(), audits: [AUDIT(), AUDIT({ id: 'daud_perf', name: 'Performance' })], tm, runner });

    const rec = await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    expect(rec.phase).toBe('auditing');
    // No PTY of the run's own: the only terminal is the auditor's.
    expect(tm.createSession).toHaveBeenCalledTimes(1);
    expect(rec.deployStartedAt).toBeNull();
    await flush();

    runner.calls[0].resolve(ANSWER('bad', [{ severity: 'high', title: 'sqli', detail: 'd', file: 'a.ts', line: 3 }]));
    await flush();
    expect(history[0].outcome).toBe('failure');
    expect(history[0].audits!.map((a) => a.outcome)).toEqual(['blocked', 'skipped']);
    expect(runner.calls).toHaveLength(1);
    // The deploy command never ran.
    expect(tm.createSession.mock.calls.every(([, o]) => o.command !== 'echo deploy')).toBe(true);
  });

  it('an audit that cannot answer blocks — unless it is report only', async () => {
    const tm = makeTerminalManager();
    const runner = makeAuditRunner(tm);
    const { svc, history } = makeService({ env: ENV(), audits: [AUDIT({ blockAt: null }), AUDIT({ id: 'daud_gate' })], tm, runner });

    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    runner.calls[0].reject(new Error('claude timed out after 1800s'));
    await flush();
    expect(history[0].audits![0]).toMatchObject({ outcome: 'error', error: 'claude timed out after 1800s', signInNeeded: null });
    expect(history[0].outcome).toBe('running'); // report-only: carries on

    // A sign-in failure names the coder to sign in — what the run's view offers.
    runner.calls[1].reject(new DeployAuditRunError('No coder is signed in', { signInNeeded: 'claude' }));
    await flush();
    expect(history[0].audits![1]).toMatchObject({ outcome: 'error', signInNeeded: 'claude' });
    expect(history[0].outcome).toBe('failure');
  });

  it('runs only the audits asked for, in configured order; unknown ids are refused', async () => {
    const tm = makeTerminalManager();
    const runner = makeAuditRunner(tm);
    const audits = [AUDIT({ id: 'a1', name: 'One' }), AUDIT({ id: 'a2', name: 'Two', enabled: false }), AUDIT({ id: 'a3', name: 'Three', environmentIds: ['prod'] })];
    const { svc } = makeService({ env: ENV(), audits, tm, runner });

    // Defaults: enabled audits of this environment only.
    const byDefault = await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    expect(byDefault.audits?.map((a) => a.auditId)).toEqual(['a1']);
    await flush();
    runner.calls[0].resolve(ANSWER(''));
    await flush();
    tm.emitExit(byDefault.terminalId ?? 'none', 0);

    await expect(svc.trigger({ projectId: 'p1', environmentId: 'stg', auditIds: ['a3'] })).rejects.toThrow(/not configured for staging/);
  });

  it('runs no audit phase when none are asked for', async () => {
    const tm = makeTerminalManager();
    const runner = makeAuditRunner(tm);
    const { svc } = makeService({ env: ENV(), audits: [AUDIT()], tm, runner });
    const rec = await svc.trigger({ projectId: 'p1', environmentId: 'stg', auditIds: [] });
    expect(rec.phase).toBe('deploying');
    expect(rec.audits).toBeUndefined();
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('an audit unticked while the tests run is not run: the run goes from tests straight to the deploy', async () => {
    const tm = makeTerminalManager();
    const runner = makeAuditRunner(tm);
    const { svc, history } = makeService({ env: ENV({ testCommand: 'npm test' }), audits: [AUDIT()], tm, runner });
    const rec = await svc.trigger({ projectId: 'p1', environmentId: 'stg' });

    const unticked = svc.setAuditSkipped({ projectId: 'p1', recordId: rec.id, auditId: 'daud_sec', skipped: true, userId: 'u1', userName: 'Ana' });
    expect(unticked.audits![0]).toMatchObject({ outcome: 'skipped', skippedBy: { userId: 'u1', userName: 'Ana' } });
    // A second click (or another viewer) is not an error.
    expect(svc.setAuditSkipped({ projectId: 'p1', recordId: rec.id, auditId: 'daud_sec', skipped: true }).audits![0].outcome).toBe('skipped');

    tm.emitExit('term1', 0); // tests pass
    await flush();
    expect(runner.plan).not.toHaveBeenCalled();
    expect(runner.run).not.toHaveBeenCalled();
    expect(history[0].phase).toBe('deploying');
    expect(tm.createSession.mock.calls.at(-1)![1].command).toBe('echo deploy');
    tm.emitExit(history[0].terminalId!, 0);
    expect(history[0].outcome).toBe('success');
    expect(history[0].audits![0]).toMatchObject({ outcome: 'skipped', skippedBy: { userId: 'u1' } });
  });

  it('ticked back before the run reaches it, an audit runs; one unticked mid-phase is passed over', async () => {
    const tm = makeTerminalManager();
    const runner = makeAuditRunner(tm);
    const audits = [AUDIT(), AUDIT({ id: 'daud_perf', name: 'Performance' }), AUDIT({ id: 'daud_deps', name: 'Deps' })];
    const { svc, history } = makeService({ env: ENV({ testCommand: 'npm test' }), audits, tm, runner });
    const rec = await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    const set = (auditId: string, skipped: boolean) => svc.setAuditSkipped({ projectId: 'p1', recordId: rec.id, auditId, skipped });

    set('daud_sec', true);
    set('daud_sec', false); // changed their mind again
    expect(history[0].audits![0]).toMatchObject({ outcome: 'queued', skippedBy: null });

    tm.emitExit('term1', 0);
    await flush();
    expect(runner.calls.map((c) => c.req.audit.id)).toEqual(['daud_sec']);
    // The running audit has started: too late for it; the ones after it are not.
    expect(() => set('daud_sec', true)).toThrow(/Security has already started/);
    set('daud_perf', true);

    tm.emitExit(runner.calls[0].terminalId, 0);
    runner.calls[0].resolve(ANSWER('ok'));
    await flush();
    expect(runner.calls.map((c) => c.req.audit.id)).toEqual(['daud_sec', 'daud_deps']);
    // Passed over: it cannot be ticked back now.
    expect(() => set('daud_perf', false)).toThrow(/already started/);
    expect(history[0].audits!.map((a) => a.outcome)).toEqual(['passed', 'skipped', 'running']);

    tm.emitExit(runner.calls[1].terminalId, 0);
    runner.calls[1].resolve(ANSWER('ok'));
    await flush();
    expect(history[0].phase).toBe('deploying');
    tm.emitExit(history[0].terminalId!, 0);
    expect(history[0].outcome).toBe('success');
    expect(() => set('daud_perf', false)).toThrow(/This deploy has ended/);
  });

  it('refuses audits on a workspace with no audit runner rather than deploying unaudited', async () => {
    const tm = makeTerminalManager();
    const { svc } = makeService({ env: ENV(), audits: [AUDIT()], tm });
    await expect(svc.trigger({ projectId: 'p1', environmentId: 'stg' })).rejects.toThrow(/cannot run deploy audits/);
  });

  it('Stop during an audit cancels the run; the remaining audits are skipped', async () => {
    const tm = makeTerminalManager();
    const runner = makeAuditRunner(tm);
    const { svc, history } = makeService({ env: ENV(), audits: [AUDIT(), AUDIT({ id: 'daud_perf' })], tm, runner });
    const rec = await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();

    const tid = runner.calls[0].terminalId;
    svc.interrupt({ projectId: 'p1', recordId: rec.id });
    expect(tm.write).toHaveBeenCalledWith(tid, '\x03');
    tm.emitExit(tid, 130, 2);
    runner.calls[0].reject(new Error('claude produced no result'));
    await flush();

    expect(history[0].outcome).toBe('cancelled');
    expect(history[0].audits!.map((a) => a.outcome)).toEqual(['cancelled', 'skipped']);
    expect(runner.calls).toHaveLength(1);
  });

  it('a running audit phase is not reaped as an orphan while it has no terminal', async () => {
    const tm = makeTerminalManager();
    let release: () => void = () => {};
    // A runner still fetching its skill: no terminal yet.
    const runner = { plan: makePlanner().plan, run: vi.fn(() => new Promise<DeployAuditAnswer>((res) => { release = () => res(ANSWER('')); })) };
    const { svc, history } = makeService({ env: ENV(), audits: [AUDIT()], tm, runner });
    const rec = await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    expect(svc.listHistory('p1')[0].outcome).toBe('running');
    expect(svc.isRunning('p1', 'stg')).toBe(true);

    // Stop between terminals is heard by the phase itself.
    expect(svc.interrupt({ projectId: 'p1', recordId: rec.id }).id).toBe(rec.id);
    release();
    await flush();
    expect(history[0].outcome).toBe('cancelled');
  });

  it('Stop before the auditor\'s terminal exists closes it as soon as it opens', async () => {
    const tm = makeTerminalManager();
    let open: () => void = () => {};
    const runner = {
      plan: makePlanner().plan,
      run: vi.fn((req: DeployAuditRunRequest) => new Promise<DeployAuditAnswer>((_res, reject) => {
        // Still fetching the skill; the terminal opens later.
        open = () => {
          const tid = tm.createSession(req.agentId, {});
          req.onSession(tid);
          tm.emitExit(tid, 129);
          reject(new Error('claude produced no result'));
        };
      })),
    };
    const { svc, history } = makeService({ env: ENV(), audits: [AUDIT()], tm, runner });
    const rec = await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    svc.interrupt({ projectId: 'p1', recordId: rec.id });
    open();
    await flush();
    expect(tm.close).toHaveBeenCalledWith('term1');
    expect(history[0].outcome).toBe('cancelled');
  });

  it('hands the auditor the commit the last successful deploy of this environment shipped', async () => {
    const tm = makeTerminalManager();
    const runner = makeAuditRunner(tm);
    const prior = { id: 'old', projectId: 'p1', environmentId: 'stg', environmentName: 'staging', branch: 'main', command: 'x', startedAt: 1, outcome: 'success', commitSha: 'abc123' } as DeployRecord;
    const { svc } = makeService({ env: ENV(), audits: [AUDIT()], tm, runner, history: [prior] });
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    await flush();
    expect(runner.plans[0].reviewFrom).toEqual({ sha: 'abc123', since: 'deploy' });
  });

  it('hands the auditor the commit it last passed on — in any environment — over the last deploy', async () => {
    const tm = makeTerminalManager();
    const runner = makeAuditRunner(tm);
    const history = [
      { id: 'newer', projectId: 'p1', environmentId: 'stg', environmentName: 'staging', branch: 'main', command: 'x', startedAt: 3, outcome: 'success', commitSha: 'deployed1' },
      { id: 'passed', projectId: 'p1', environmentId: 'prod', environmentName: 'production', branch: 'main', command: 'x', startedAt: 2, outcome: 'success', commitSha: 'audited1',
        audits: [{ auditId: 'daud_sec', name: 'Security', kind: 'security', blockAt: 'high', scope: 'changes', outcome: 'passed', finishedAt: 2 }] },
      { id: 'blocked', projectId: 'p1', environmentId: 'stg', environmentName: 'staging', branch: 'main', command: 'x', startedAt: 4, outcome: 'failure', commitSha: 'bad1',
        audits: [{ auditId: 'daud_sec', name: 'Security', kind: 'security', blockAt: 'high', scope: 'changes', outcome: 'blocked', finishedAt: 4 }] },
    ] as DeployRecord[];
    const { svc } = makeService({ env: ENV(), audits: [AUDIT()], tm, runner, history });
    await svc.trigger({ projectId: 'p1', environmentId: 'stg', auditIds: ['daud_sec'] });
    await flush();
    expect(runner.plans[0].reviewFrom).toEqual({ sha: 'audited1', since: 'audit' });
  });

  it('leaves an audit cooling down out of a run with no explicit pick, and runs it when picked', async () => {
    const passedAt = Date.now() - 3_600_000; // an hour ago
    const prior = { id: 'old', projectId: 'p1', environmentId: 'stg', environmentName: 'staging', branch: 'main', command: 'x', startedAt: passedAt, outcome: 'success', commitSha: 'abc',
      audits: [{ auditId: 'daud_sec', name: 'Security', kind: 'security', blockAt: 'high', scope: 'changes', outcome: 'passed', finishedAt: passedAt }] } as DeployRecord;

    const tm = makeTerminalManager();
    const runner = makeAuditRunner(tm);
    const { svc } = makeService({ env: ENV(), audits: [AUDIT({ cooldownHours: 72 })], tm, runner, history: [prior] });
    const auto = await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    expect(auto.audits).toBeUndefined();
    expect(auto.phase).toBe('deploying');

    const tm2 = makeTerminalManager();
    const runner2 = makeAuditRunner(tm2);
    const picked = makeService({ env: ENV(), audits: [AUDIT({ cooldownHours: 72 })], tm: tm2, runner: runner2, history: [prior] });
    const rec = await picked.svc.trigger({ projectId: 'p1', environmentId: 'stg', auditIds: ['daud_sec'] });
    expect(rec.audits?.map((a) => a.auditId)).toEqual(['daud_sec']);

    // An hour after its pass, a 1-hour cooldown is over: a default again.
    const tm3 = makeTerminalManager();
    const due = makeService({ env: ENV(), audits: [AUDIT({ cooldownHours: 1 })], tm: tm3, runner: makeAuditRunner(tm3), history: [prior] });
    expect((await due.svc.trigger({ projectId: 'p1', environmentId: 'stg' })).audits?.map((a) => a.auditId)).toEqual(['daud_sec']);
  });

  it('a failing test phase leaves its audits skipped', async () => {
    const tm = makeTerminalManager();
    const runner = makeAuditRunner(tm);
    const { svc, history } = makeService({ env: ENV({ testCommand: 'npm test' }), audits: [AUDIT()], tm, runner });
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    tm.emitExit('term1', 1);
    await flush();
    expect(history[0].testOutcome).toBe('failed');
    expect(history[0].audits![0].outcome).toBe('skipped');
    expect(runner.run).not.toHaveBeenCalled();
  });
});
