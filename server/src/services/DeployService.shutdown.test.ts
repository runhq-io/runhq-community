import { describe, it, expect, vi } from 'vitest';
import { DeployService } from './DeployService.js';
import type { DeployRecord } from '@runhq/server-protocol';

/**
 * The server's own shutdown hangs up every PTY (`TerminalSessionManager.closeAll`
 * → SIGHUP), and the deploy PTY's exit then arrives with code 129 — after
 * `close()` has already dropped the session, so its output is gone too. Judged
 * like any other exit, that read as "tests failed" with no output, and the
 * Deploy tab offered a "fix failing tests" ticket for a suite that never failed
 * (regression: the VM was stopped mid-test during a deploy).
 */

/** Terminal double: distinct session id per createSession, exit routed by id. */
function makeTerminalManager(logs: Record<string, string> = {}) {
  const handlers = new Set<(sessionId: string, code: number, signal?: number) => void>();
  let n = 0;
  return {
    createSession: vi.fn((_agentId: string, _options: any) => `term${++n}`),
    getCleanLog: vi.fn((id: string) => logs[id] ?? `log-${id}`),
    getCleanLineCount: vi.fn(() => 0),
    wasInterrupted: vi.fn(() => false),
    getSession: vi.fn(() => undefined),
    write: vi.fn(),
    close: vi.fn(),
    on: vi.fn((e: string, h: any) => { if (e === 'exit') handlers.add(h); }),
    off: vi.fn((e: string, h: any) => { if (e === 'exit') handlers.delete(h); }),
    /** What `close()` does: the session (and its log) is gone before the exit lands. */
    hangUp: (id: string) => { logs[id] = ''; for (const h of [...handlers]) h(id, 129, 1); },
    emitExit: (id: string, code: number) => { for (const h of [...handlers]) h(id, code); },
  };
}

function makeService(env: any, tm: ReturnType<typeof makeTerminalManager>, parser?: any) {
  const history: DeployRecord[] = [];
  const projectService = {
    get: () => ({ id: 'p1', name: 'Proj', startingFolder: process.cwd(), deployConfig: { environments: [env] } }),
    list: () => [{ id: 'p1' }],
    getDeployHistory: () => history,
    addDeployRecord: (_p: string, r: DeployRecord) => { history.unshift(r); },
    updateDeployRecord: (_p: string, id: string, patch: Partial<DeployRecord>) => {
      const r = history.find((x) => x.id === id); if (!r) return null; Object.assign(r, patch); return { ...r };
    },
  };
  const syncDeploy = vi.fn().mockResolvedValue(undefined);
  const deps: any = {
    serverId: 's1', projectService, terminalManager: tm, eventBus: { emit: vi.fn() },
    canonicalTaskApi: { syncDeploy },
  };
  const svc = new DeployService(deps);
  if (parser) svc.setTestResultParser(parser);
  return { svc, history, syncDeploy };
}

const ENV = (over: any = {}) => ({ id: 'prod', name: 'production', branch: 'main', command: 'echo deploy', onDeploySuccess: 'none', ...over });

describe('DeployService.prepareShutdown — the server going down is not a verdict', () => {
  it('a test phase cut off by shutdown is interrupted, not "tests failed", and is never parsed', async () => {
    const parser = { parse: vi.fn() };
    const tm = makeTerminalManager({ term1: 'RUN v1.6\n ✓ a.test.ts (3)\n' });
    const { svc, history } = makeService(ENV({ testCommand: 'pnpm test' }), tm, parser);
    await svc.trigger({ projectId: 'p1', environmentId: 'prod' });

    svc.prepareShutdown();
    tm.hangUp('term1');
    await Promise.resolve(); await Promise.resolve();

    const rec = history[0];
    expect(rec.outcome).toBe('failure');
    expect(rec.interrupted).toBe(true);
    expect(rec.testOutcome).toBeUndefined();
    expect(rec.testReportPending).toBeFalsy();
    expect(parser.parse).not.toHaveBeenCalled();
    // The output up to the shutdown is kept — captured while the session still existed.
    expect(rec.testLogTail).toBe('RUN v1.6\n ✓ a.test.ts (3)\n');
    expect(rec.terminalId).toBeNull();
    // The deploy command never ran.
    expect(tm.createSession).toHaveBeenCalledTimes(1);
    expect(rec.deployStartedAt).toBeNull();
  });

  it('finalizes live runs at once — before the PTYs are torn down — and mirrors them to the cloud', async () => {
    const tm = makeTerminalManager();
    const { svc, history, syncDeploy } = makeService(ENV({ testCommand: 'pnpm test' }), tm);
    await svc.trigger({ projectId: 'p1', environmentId: 'prod' });
    syncDeploy.mockClear();

    svc.prepareShutdown();

    expect(history[0].outcome).toBe('failure');
    expect(history[0].interrupted).toBe(true);
    expect(syncDeploy).toHaveBeenCalledTimes(1);
  });

  it('a deploy phase cut off by shutdown is interrupted, keeps its output, and never reads as success', async () => {
    const tm = makeTerminalManager({ term2: 'deploying…\n' });
    const { svc, history } = makeService(ENV({ testCommand: 'pnpm test' }), tm);
    await svc.trigger({ projectId: 'p1', environmentId: 'prod' });
    tm.emitExit('term1', 0); // tests pass → deploy PTY term2

    svc.prepareShutdown();
    // A deploy command that traps SIGHUP and exits 0 must still not be a release.
    tm.emitExit('term2', 0);

    const rec = history[0];
    expect(rec.testOutcome).toBe('passed');
    expect(rec.outcome).toBe('failure');
    expect(rec.interrupted).toBe(true);
    expect(rec.logTail).toBe('deploying…\n');
  });

  it('a Stop already in flight still finalizes cancelled', async () => {
    vi.useFakeTimers();
    try {
      const tm = makeTerminalManager();
      const { svc, history } = makeService(ENV({ testCommand: 'pnpm test' }), tm);
      const started = await svc.trigger({ projectId: 'p1', environmentId: 'prod' });
      svc.interrupt({ projectId: 'p1', recordId: started.id });

      svc.prepareShutdown();
      tm.hangUp('term1');

      expect(history[0].outcome).toBe('cancelled');
      expect(history[0].interrupted).toBeFalsy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves finished runs alone', async () => {
    const tm = makeTerminalManager();
    const { svc, history } = makeService(ENV(), tm);
    await svc.trigger({ projectId: 'p1', environmentId: 'prod' });
    tm.emitExit('term1', 0);

    svc.prepareShutdown();

    expect(history[0].outcome).toBe('success');
    expect(history[0].interrupted).toBeUndefined();
  });
});
