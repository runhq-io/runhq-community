import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { DeployService } from './DeployService.js';
import type { DeployEnvironment, DeployRecord } from '@runhq/server-protocol';
import type { TerminalInputWait } from './TerminalSessionManager.js';

/**
 * A deploy whose command stops on a question ("Ok to proceed? (Y/n)") says so
 * on its record — the Deploy tab's status — instead of reading "Running", and
 * stops saying so when it is answered or the run ends. The terminal manager is
 * a double: what is under test is the mirroring, not the detection (see
 * TerminalSessionManager.inputWait.test.ts / terminalInputWait.test.ts).
 */

const ENV: DeployEnvironment = { id: 'prod', name: 'production', branch: 'main', command: 'wrangler d1 migrations apply db && wrangler deploy', testCommand: 'pnpm test' } as DeployEnvironment;

function makeTerminalManager() {
  const emitter = new EventEmitter();
  let n = 0;
  const live = new Set<string>();
  return Object.assign(emitter, {
    createSession: vi.fn(() => { const id = `term${++n}`; live.add(id); return id; }),
    write: vi.fn(),
    getCleanLog: vi.fn(() => 'output\n'),
    getCleanLineCount: vi.fn(() => 1),
    wasInterrupted: vi.fn(() => false),
    getSession: vi.fn((id: string) => (live.has(id) ? { id, agentId: 'deploy-p1' } : undefined)),
    close: vi.fn(),
    wait(id: string, wait: TerminalInputWait | null) { emitter.emit('input-wait', id, wait); },
    exit(id: string, code: number) {
      // The real manager ends a wait before announcing the exit.
      live.delete(id);
      emitter.emit('exit', id, code, 0);
    },
  });
}

function makeService(tm: ReturnType<typeof makeTerminalManager>) {
  const history: DeployRecord[] = [];
  const projectService = {
    get: () => ({ id: 'p1', startingFolder: process.cwd(), deployConfig: { environments: [ENV] } }),
    getDeployHistory: () => history,
    addDeployRecord: (_pid: string, rec: DeployRecord) => { history.unshift(rec); },
    updateDeployRecord: (_pid: string, recordId: string, patch: Partial<DeployRecord>) => {
      const rec = history.find((r) => r.id === recordId);
      if (!rec) return null;
      Object.assign(rec, patch);
      return rec;
    },
  };
  const emit = vi.fn();
  const service = new DeployService({
    serverId: 's1', projectService, terminalManager: tm, eventBus: { emit },
    projectSecretsService: { read: () => [{ name: 'CLOUDFLARE_API_TOKEN', value: 'tok-secret-123' }] },
  } as any);
  return { service, history, emit };
}

const question = (prompt: string): TerminalInputWait => ({ since: 1_000, prompt, process: 'node' });

describe('DeployService input waits', () => {
  it('watches both phase terminals for input', async () => {
    const tm = makeTerminalManager();
    const { service } = makeService(tm);
    await service.trigger({ projectId: 'p1', environmentId: 'prod' });
    tm.exit('term1', 0);
    for (const call of tm.createSession.mock.calls as unknown as Array<[string, { watchForInput?: boolean }]>) {
      expect(call[1].watchForInput).toBe(true);
    }
    expect(tm.createSession).toHaveBeenCalledTimes(2);
  });

  it('marks the run waiting with the question, then clears it when answered', async () => {
    const tm = makeTerminalManager();
    const { service, history, emit } = makeService(tm);
    await service.trigger({ projectId: 'p1', environmentId: 'prod' });
    tm.exit('term1', 0); // tests passed → deploy phase on term2

    emit.mockClear();
    tm.wait('term2', question('? About to apply 1 migration(s) continue? › (Y/n)'));
    expect(history[0].waitingForInput).toEqual({ since: 1_000, prompt: '? About to apply 1 migration(s) continue? › (Y/n)', process: 'node' });
    expect(history[0].outcome).toBe('running');
    // Broadcast, so every open Deploy tab changes its status at once.
    expect(emit).toHaveBeenCalled();

    tm.wait('term2', null);
    expect(history[0].waitingForInput).toBeNull();
  });

  it('redacts project secrets out of the question', async () => {
    const tm = makeTerminalManager();
    const { service, history } = makeService(tm);
    await service.trigger({ projectId: 'p1', environmentId: 'prod', skipTests: true });
    tm.wait('term1', question('Use token tok-secret-123? (y/N)'));
    expect(history[0].waitingForInput?.prompt).toBe('Use token [redacted]? (y/N)');
  });

  it('redacts before shortening, so a secret straddling the cut cannot leak its prefix', async () => {
    const tm = makeTerminalManager();
    const { service, history } = makeService(tm);
    await service.trigger({ projectId: 'p1', environmentId: 'prod', skipTests: true });
    tm.wait('term1', question(`${'x'.repeat(235)}tok-secret-123 continue?`));
    const prompt = history[0].waitingForInput!.prompt!;
    expect(prompt).not.toContain('tok-se');
    expect(prompt.length).toBeLessThanOrEqual(240);
  });

  it('clears the wait when the run ends, and ignores waits from a phase it has left', async () => {
    const tm = makeTerminalManager();
    const { service, history } = makeService(tm);
    await service.trigger({ projectId: 'p1', environmentId: 'prod' });
    tm.wait('term1', question('Update snapshots? (y/N)'));
    expect(history[0].waitingForInput?.prompt).toBe('Update snapshots? (y/N)');

    tm.exit('term1', 0); // the test phase ends → the wait goes with it
    expect(history[0].phase).toBe('deploying');
    expect(history[0].waitingForInput).toBeNull();
    tm.wait('term1', question('stale')); // the old terminal no longer speaks for the run
    expect(history[0].waitingForInput).toBeNull();

    tm.wait('term2', question('Ok to proceed? (Y/n)'));
    tm.exit('term2', 1);
    expect(history[0].outcome).toBe('failure');
    expect(history[0].waitingForInput).toBeNull();
  });
});
