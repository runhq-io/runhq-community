import { describe, it, expect, vi } from 'vitest';
import { DeployService } from './DeployService.js';
import type { DeployRecord } from '@runhq/server-protocol';

/** Terminal double: distinct session id per createSession, exit routed by id. */
function makeTerminalManager(logs: Record<string, string> = {}) {
  const handlers = new Set<(sessionId: string, code: number) => void>();
  let n = 0;
  const created: string[] = [];
  return {
    createSession: vi.fn((_agentId: string, _options: any) => { const id = `term${++n}`; created.push(id); return id; }),
    getCleanLog: vi.fn((id: string) => logs[id] ?? `log-${id}`),
    getCleanLineCount: vi.fn(() => 0),
    // No Ctrl+C was typed into these PTYs — the halt paths under test are the
    // Stop button and the process's own exit.
    wasInterrupted: vi.fn(() => false),
    getSession: vi.fn(() => undefined),
    write: vi.fn(),
    close: vi.fn(),
    on: vi.fn((e: string, h: any) => { if (e === 'exit') handlers.add(h); }),
    off: vi.fn((e: string, h: any) => { if (e === 'exit') handlers.delete(h); }),
    created,
    emitExit: (id: string, code: number) => { for (const h of [...handlers]) h(id, code); },
  };
}

function makeService(env: any, tm: ReturnType<typeof makeTerminalManager>, parser?: any, summarizer?: any) {
  const history: DeployRecord[] = [];
  const projectService = {
    get: () => ({ id: 'p1', name: 'Proj', startingFolder: process.cwd(), deployConfig: { environments: [env] } }),
    getDeployHistory: () => history,
    addDeployRecord: (_p: string, r: DeployRecord) => { history.unshift(r); },
    updateDeployRecord: (_p: string, id: string, patch: Partial<DeployRecord>) => {
      const r = history.find((x) => x.id === id); if (!r) return null; Object.assign(r, patch); return r;
    },
  };
  const deps: any = {
    serverId: 's1', projectService, terminalManager: tm, eventBus: { emit: vi.fn() },
    canonicalTaskApi: { syncDeploy: vi.fn().mockResolvedValue(undefined) },
  };
  const svc = new DeployService(deps);
  if (parser) svc.setTestResultParser(parser);
  if (summarizer) svc.setDeployFailureSummarizer(summarizer);
  return { svc, history };
}

const ENV = (over: any = {}) => ({ id: 'stg', name: 'staging', branch: 'main', command: 'echo deploy', onDeploySuccess: 'none', ...over });

describe('DeployService.trigger — two-phase test gate', () => {
  it('skips the test phase when no testCommand (single deploy PTY, testOutcome skipped)', async () => {
    const tm = makeTerminalManager();
    const { svc, history } = makeService(ENV(), tm);
    const rec = await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    expect(tm.createSession).toHaveBeenCalledTimes(1);
    expect(rec.phase).toBe('deploying');
    tm.emitExit('term1', 0);
    expect(history[0].outcome).toBe('success');
    expect(history[0].testOutcome).toBe('skipped');
  });

  it('runs tests first; a non-zero test exit blocks the deploy command', async () => {
    const parser = { parse: vi.fn().mockResolvedValue({ summary: '1 failed', failingTests: [{ name: 't', error: 'boom' }], parseConfidence: 'high' }) };
    const tm = makeTerminalManager();
    const { svc, history } = makeService(ENV({ testCommand: 'npm test' }), tm, parser);
    const rec = await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    expect(rec.phase).toBe('testing');
    expect(tm.createSession).toHaveBeenCalledTimes(1); // test PTY only

    tm.emitExit('term1', 1); // tests fail
    expect(tm.createSession).toHaveBeenCalledTimes(1); // deploy PTY NEVER created
    expect(history[0].outcome).toBe('failure');
    expect(history[0].testOutcome).toBe('failed');
    expect(history[0].testReportPending).toBe(true);
    expect(history[0].testLogTail).toBe('log-term1');

    await Promise.resolve(); await Promise.resolve();
    expect(parser.parse).toHaveBeenCalledWith({ testCommand: 'npm test', output: 'log-term1' });
    expect(history[0].testReport?.summary).toBe('1 failed');
    expect(history[0].testReportPending).toBe(false);
  });

  it('records a failure with no parser attached, leaving testReport null', async () => {
    const tm = makeTerminalManager();
    const { svc, history } = makeService(ENV({ testCommand: 'npm test' }), tm); // no parser
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    tm.emitExit('term1', 2);
    await Promise.resolve(); await Promise.resolve();
    expect(history[0].outcome).toBe('failure');
    expect(history[0].testReport).toBeNull();
    expect(history[0].testReportPending).toBe(false);
  });

  it('runs the deploy command after tests pass, re-pointing the terminal', async () => {
    const tm = makeTerminalManager();
    const { svc, history } = makeService(ENV({ testCommand: 'npm test' }), tm);
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    tm.emitExit('term1', 0); // tests pass → deploy phase spawns
    expect(tm.createSession).toHaveBeenCalledTimes(2);
    expect(history[0].phase).toBe('deploying');
    expect(history[0].testOutcome).toBe('passed');
    expect(history[0].terminalId).toBe('term2');
    tm.emitExit('term2', 0);
    expect(history[0].outcome).toBe('success');
  });

  it('threads the triggering user id into the deploy-phase session (git identity attribution)', async () => {
    const tm = makeTerminalManager();
    const { svc, history } = makeService(ENV({ testCommand: 'npm test' }), tm);
    await svc.trigger({ projectId: 'p1', environmentId: 'stg', userId: 'user-42' });
    expect(tm.createSession).toHaveBeenCalledTimes(1); // test PTY only so far
    const testSessionOptions = tm.createSession.mock.calls[0][1];
    expect(testSessionOptions.userId).toBe('user-42');

    tm.emitExit('term1', 0); // tests pass → deploy phase spawns
    expect(tm.createSession).toHaveBeenCalledTimes(2);
    const deploySessionOptions = tm.createSession.mock.calls[1][1];
    expect(deploySessionOptions.command).toBe('echo deploy');
    expect(deploySessionOptions.userId).toBe('user-42');
    expect(history[0].terminalId).toBe('term2');
  });

  it('a deploy-command failure after passing tests is a failure, not a test failure', async () => {
    const tm = makeTerminalManager();
    const { svc, history } = makeService(ENV({ testCommand: 'npm test' }), tm);
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    tm.emitExit('term1', 0); // tests pass
    tm.emitExit('term2', 1); // deploy fails
    expect(history[0].outcome).toBe('failure');
    expect(history[0].testOutcome).toBe('passed');
    expect(history[0].logTail).toBe('log-term2');
  });

  it('summarizes why a failed deploy command failed, from its log', async () => {
    const summarizer = { summarize: vi.fn().mockResolvedValue('The Docker build failed at `npm ci`.') };
    const tm = makeTerminalManager();
    const { svc, history } = makeService(ENV({ testCommand: 'npm test' }), tm, undefined, summarizer);
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    tm.emitExit('term1', 0); // tests pass
    tm.emitExit('term2', 1); // deploy fails
    expect(history[0].deployFailureSummaryPending).toBe(true);
    await Promise.resolve(); await Promise.resolve();
    expect(summarizer.summarize).toHaveBeenCalledWith({ command: 'echo deploy', exitCode: 1, output: 'log-term2' });
    expect(history[0].deployFailureSummary).toBe('The Docker build failed at `npm ci`.');
    expect(history[0].deployFailureSummaryPending).toBe(false);
  });

  it('a summary that cannot be made leaves the log alone and stops pending', async () => {
    const summarizer = { summarize: vi.fn().mockRejectedValue(new Error('boom')) };
    const tm = makeTerminalManager();
    const { svc, history } = makeService(ENV(), tm, undefined, summarizer);
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    tm.emitExit('term1', 1);
    await Promise.resolve(); await Promise.resolve();
    expect(history[0].deployFailureSummary).toBeNull();
    expect(history[0].deployFailureSummaryPending).toBe(false);
    expect(history[0].logTail).toBe('log-term1');
  });

  it('does not summarize a deploy that succeeded, or a failure that printed nothing', async () => {
    const summarizer = { summarize: vi.fn() };
    const tm = makeTerminalManager({ term2: '' });
    const { svc, history } = makeService(ENV(), tm, undefined, summarizer);
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    tm.emitExit('term1', 0);
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    tm.emitExit('term2', 1);
    await Promise.resolve();
    expect(summarizer.summarize).not.toHaveBeenCalled();
    expect(history.every((r) => !r.deployFailureSummaryPending)).toBe(true);
  });

  it('on startup, settles a failed run whose analysis a previous server never finished', () => {
    const tm = makeTerminalManager();
    const { svc, history } = makeService(ENV(), tm);
    (svc as any).deps.projectService.list = () => [{ id: 'p1' }];
    history.push(
      { id: 'old', projectId: 'p1', environmentId: 'stg', environmentName: 'staging', branch: 'main', command: 'x', startedAt: 1,
        outcome: 'failure', testReportPending: true, deployFailureSummaryPending: true } as DeployRecord,
    );
    svc.reconcileOrphanedRuns();
    expect(history[0].testReportPending).toBe(false);
    expect(history[0].deployFailureSummaryPending).toBe(false);
  });

  it('halting during the test phase finalizes cancelled and never deploys', async () => {
    const tm = makeTerminalManager();
    const { svc, history } = makeService(ENV({ testCommand: 'npm test' }), tm);
    const rec = await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    svc.interrupt({ projectId: 'p1', recordId: rec.id });
    expect(tm.write).toHaveBeenCalledWith('term1', '\x03');
    tm.emitExit('term1', 130);
    expect(history[0].outcome).toBe('cancelled');
    // The output the operator stopped on is kept for review.
    expect(history[0].testLogTail).toBe('log-term1');
    expect(history[0].phase).toBe('testing');
    expect(tm.createSession).toHaveBeenCalledTimes(1);
  });

  it('reads a stopped run\'s output for failures — stopping is not failing', async () => {
    const parser = { parse: vi.fn().mockResolvedValue({ summary: 'No tests had failed.', failingTests: [], parseConfidence: 'high' }) };
    const tm = makeTerminalManager();
    const { svc, history } = makeService(ENV({ testCommand: 'npm test' }), tm, parser);
    const rec = await svc.trigger({ projectId: 'p1', environmentId: 'stg' });
    svc.interrupt({ projectId: 'p1', recordId: rec.id });
    tm.emitExit('term1', 130);
    expect(history[0].outcome).toBe('cancelled');
    expect(history[0].testOutcome).toBeUndefined();
    expect(history[0].testReportPending).toBe(true);

    await Promise.resolve(); await Promise.resolve();
    expect(parser.parse).toHaveBeenCalledWith({ testCommand: 'npm test', output: 'log-term1', stopped: true });
    expect(history[0].testReport?.failingTests).toEqual([]);
    expect(history[0].testReportPending).toBe(false);
  });

  it('skipTests starts at the deploy phase and marks tests skipped', async () => {
    const tm = makeTerminalManager();
    const env = ENV({ testCommand: 'npm test' });
    const { svc, history } = makeService(env, tm);
    const rec = await svc.trigger({ projectId: 'p1', environmentId: 'stg', skipTests: true });
    expect(rec.phase).toBe('deploying');
    expect(rec.testOutcome).toBe('skipped');
    // Only one session ever gets created — for the deploy command, not the test
    // command — because the gate was bypassed rather than run-and-passed.
    expect(tm.createSession).toHaveBeenCalledTimes(1);
    const createdSessions = tm.createSession.mock.calls.map(([, options]) => options);
    expect(createdSessions[0].command).toBe(env.command);
    expect(createdSessions[0].env.DEPLOY_SKIP_TESTS).toBe('1');
    expect(createdSessions.some((s) => s.command === env.testCommand)).toBe(false);
    tm.emitExit('term1', 0);
    expect(history[0].outcome).toBe('success');
  });
});
