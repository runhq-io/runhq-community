import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DeployService } from './DeployService.js';
import type { DeployRecord } from '@runhq/server-protocol';

/**
 * Per-phase timing: a two-phase run must date its test phase and its deploy
 * phase separately, so the UI can say how long each command took instead of
 * only how long the whole run took.
 *
 * The clock is faked so every assertion is an exact span rather than a
 * tolerance window.
 */

/**
 * Terminal double: distinct session id per createSession, exit routed by id.
 *
 * Ctrl+C provenance is modelled the way the real TerminalSessionManager records
 * it — an ETX byte written into a session's stdin marks that session
 * interrupted, and `wasInterrupted` reports it from the exit handler. Nothing
 * here types Ctrl+C directly, but `DeployService.interrupt()` (the Stop button)
 * does, so the halt path under test reaches this the same way production does.
 */
function makeTerminalManager() {
  const handlers = new Set<(sessionId: string, code: number) => void>();
  const interrupted = new Set<string>();
  let n = 0;
  return {
    createSession: vi.fn(() => `term${++n}`),
    getCleanLog: vi.fn((id: string) => `log-${id}`),
    getCleanLineCount: vi.fn(() => 0),
    getSession: vi.fn(() => undefined),
    write: vi.fn((id: string, data: string) => { if (data.includes('\x03')) interrupted.add(id); }),
    wasInterrupted: vi.fn((id: string) => interrupted.has(id)),
    close: vi.fn(),
    on: vi.fn((e: string, h: any) => { if (e === 'exit') handlers.add(h); }),
    off: vi.fn((e: string, h: any) => { if (e === 'exit') handlers.delete(h); }),
    emitExit: (id: string, code: number) => { for (const h of [...handlers]) h(id, code); },
  };
}

function makeService(env: any, tm: ReturnType<typeof makeTerminalManager>) {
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
  return { svc: new DeployService(deps), history };
}

const ENV = (over: any = {}) => ({ id: 'stg', name: 'staging', branch: 'main', command: 'echo deploy', onDeploySuccess: 'none', ...over });

const T0 = 1_700_000_000_000;
const SECOND = 1000;

describe('DeployService — per-phase timing', () => {
  beforeEach(() => { vi.useFakeTimers({ now: T0 }); });
  afterEach(() => { vi.useRealTimers(); });

  it('dates the test phase and the deploy phase separately on a passing run', async () => {
    const tm = makeTerminalManager();
    const { svc, history } = makeService(ENV({ testCommand: 'npm test' }), tm);
    const rec = await svc.trigger({ projectId: 'p1', environmentId: 'stg' });

    // The test phase runs first, so it starts when the run does and has no
    // start stamp of its own; the deploy phase has not begun.
    expect(rec.startedAt).toBe(T0);
    expect(rec.testFinishedAt).toBeNull();
    expect(rec.deployStartedAt).toBeNull();

    vi.setSystemTime(T0 + 30 * SECOND);
    tm.emitExit('term1', 0); // tests pass → deploy phase spawns

    expect(history[0].testFinishedAt).toBe(T0 + 30 * SECOND);
    expect(history[0].deployStartedAt).toBe(T0 + 30 * SECOND);

    vi.setSystemTime(T0 + 90 * SECOND);
    tm.emitExit('term2', 0); // deploy succeeds

    expect(history[0].finishedAt).toBe(T0 + 90 * SECOND);
    // tests 30s, deploy 60s, total 90s — the three spans the UI renders.
    expect(history[0].testFinishedAt! - history[0].startedAt).toBe(30 * SECOND);
    expect(history[0].finishedAt! - history[0].deployStartedAt!).toBe(60 * SECOND);
  });

  it('dates a FAILED test phase, and leaves the deploy phase unstarted', async () => {
    const tm = makeTerminalManager();
    const { svc, history } = makeService(ENV({ testCommand: 'npm test' }), tm);
    await svc.trigger({ projectId: 'p1', environmentId: 'stg' });

    vi.setSystemTime(T0 + 12 * SECOND);
    tm.emitExit('term1', 1); // tests fail → deploy blocked

    expect(history[0].testFinishedAt).toBe(T0 + 12 * SECOND);
    // The deploy command never ran, so it has no span to report.
    expect(history[0].deployStartedAt).toBeNull();
  });

  it('dates a test phase halted by the operator — the exit was still observed', async () => {
    const tm = makeTerminalManager();
    const { svc, history } = makeService(ENV({ testCommand: 'npm test' }), tm);
    const rec = await svc.trigger({ projectId: 'p1', environmentId: 'stg' });

    svc.interrupt({ projectId: 'p1', recordId: rec.id });
    vi.setSystemTime(T0 + 7 * SECOND);
    tm.emitExit('term1', 130);

    expect(history[0].outcome).toBe('cancelled');
    expect(history[0].testFinishedAt).toBe(T0 + 7 * SECOND);
    expect(history[0].deployStartedAt).toBeNull();
  });

  it('starts the deploy phase at the run start when there is no test phase', async () => {
    const tm = makeTerminalManager();
    const { svc, history } = makeService(ENV(), tm); // no testCommand
    const rec = await svc.trigger({ projectId: 'p1', environmentId: 'stg' });

    // Single-phase run: the deploy phase IS the run, so its span must equal the
    // run's exactly — not a hair less because of a second clock read.
    expect(rec.deployStartedAt).toBe(rec.startedAt);
    expect(rec.testFinishedAt).toBeNull();

    vi.setSystemTime(T0 + 45 * SECOND);
    tm.emitExit('term1', 0);
    expect(history[0].finishedAt! - history[0].deployStartedAt!).toBe(45 * SECOND);
  });

  it('starts the deploy phase at the run start when tests are skipped by force-deploy', async () => {
    const tm = makeTerminalManager();
    const { svc } = makeService(ENV({ testCommand: 'npm test' }), tm);
    const rec = await svc.trigger({ projectId: 'p1', environmentId: 'stg', skipTests: true });
    expect(rec.deployStartedAt).toBe(rec.startedAt);
    expect(rec.testFinishedAt).toBeNull();
  });
});
