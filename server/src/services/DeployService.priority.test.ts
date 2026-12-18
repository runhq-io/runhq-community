import { describe, it, expect, vi } from 'vitest';
import { DeployService } from './DeployService.js';
import type { DeployRecord } from '@runhq/server-protocol';

/**
 * A deploy run is the work someone is waiting on, and its test gate has
 * wall-clock timeouts. Launched as an ordinary workload it shared one low-weight
 * CPU group with every job's builds, and a single concurrent Android build
 * failed the server suite at its 5 s test timeouts (see workloadPriority.ts,
 * "Priority classes"). Both of its phases must launch in the `deploy` class.
 */

function makeTerminalManager() {
  const handlers = new Set<(sessionId: string, code: number) => void>();
  let n = 0;
  return {
    createSession: vi.fn((_agentId: string, _opts: Record<string, unknown>) => `term${++n}`),
    getCleanLog: vi.fn(() => ''),
    getCleanLineCount: vi.fn(() => 0),
    getSession: vi.fn(() => undefined),
    write: vi.fn(),
    wasInterrupted: vi.fn(() => false),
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
  return new DeployService(deps);
}

const ENV = (over: any = {}) => ({ id: 'prod', name: 'production', branch: 'main', command: 'echo deploy', onDeploySuccess: 'none', ...over });

describe('DeployService — CPU priority of a run', () => {
  it('launches the test gate and then the deploy command in the deploy priority class', async () => {
    const tm = makeTerminalManager();
    const svc = makeService(ENV({ testCommand: 'npm test' }), tm);
    await svc.trigger({ projectId: 'p1', environmentId: 'prod' });

    expect(tm.createSession).toHaveBeenCalledTimes(1);
    expect(tm.createSession.mock.calls[0][1]).toMatchObject({ command: 'npm test', priority: 'deploy' });

    tm.emitExit('term1', 0); // tests pass → deploy phase spawns
    await vi.waitFor(() => expect(tm.createSession).toHaveBeenCalledTimes(2));
    expect(tm.createSession.mock.calls[1][1]).toMatchObject({ command: 'echo deploy', priority: 'deploy' });
  });

  it('launches a run without a test gate in the deploy priority class', async () => {
    const tm = makeTerminalManager();
    const svc = makeService(ENV(), tm);
    await svc.trigger({ projectId: 'p1', environmentId: 'prod' });

    expect(tm.createSession.mock.calls[0][1]).toMatchObject({ command: 'echo deploy', priority: 'deploy' });
  });
});
