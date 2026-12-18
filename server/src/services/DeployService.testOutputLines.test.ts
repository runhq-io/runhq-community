/**
 * The deploy record carries how many lines the test command printed over its
 * WHOLE run (`testOutputLines`), which is what the "Improve test output" rule
 * judges. The saved `testLogTail` and the session's rolling clean log are both
 * bounded, so the count must come from the session's own running counter —
 * these tests drive REAL PTYs through the real TerminalSessionManager to prove
 * a long run is counted in full and a redrawn progress bar is not.
 */
import { describe, it, expect, afterEach } from 'vitest';
import type { DeployRecord } from '@runhq/server-protocol';
import { DeployService } from './DeployService.js';
import { TerminalSessionManager } from './TerminalSessionManager.js';

function makeHarness(testCommand: string) {
  const terminalManager = new TerminalSessionManager({ defaultCwd: process.cwd() });
  const ENV = { id: 'prod', name: 'production', branch: 'main', command: 'true', testCommand, onDeploySuccess: 'none' };
  const history: DeployRecord[] = [];
  const projectService = {
    get: () => ({ id: 'p1', startingFolder: process.cwd(), deployConfig: { environments: [ENV] } }),
    getDeployHistory: () => history,
    addDeployRecord: (_p: string, rec: DeployRecord) => { history.unshift(rec); },
    updateDeployRecord: (_p: string, id: string, patch: Partial<DeployRecord>) => {
      const rec = history.find((r) => r.id === id);
      if (!rec) return null;
      Object.assign(rec, patch);
      return rec;
    },
  };
  const deps: any = {
    serverId: 's1', projectService, terminalManager, eventBus: { emit: () => {} },
    canonicalTaskApi: { syncDeploy: async () => {} },
  };
  return { service: new DeployService(deps), history, terminalManager };
}

/** Resolve once the test phase has an outcome (or time out). */
async function testPhaseDone(history: DeployRecord[], timeoutMs = 15_000): Promise<DeployRecord> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (history[0]?.testOutcome) return history[0];
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`test phase never finished (outcome=${history[0]?.outcome})`);
}

describe('DeployService — test output line count', () => {
  let harness: ReturnType<typeof makeHarness> | null = null;
  afterEach(() => { harness?.terminalManager.closeAll(); harness = null; });

  it('counts every line of a long run, beyond the bounded log tail', async () => {
    // 3000 lines ≈ 170KB: far past the 16KB tail and the 50KB clean log. The
    // `sleep` lets the reader drain before exit — node-pty drops output still
    // unread 200ms after the process exits, a separate loss this test is not about.
    harness = makeHarness('for i in $(seq 1 3000); do echo "PASS test number $i with a long descriptive name"; done; sleep 1; exit 1');
    const { service, history } = harness;
    await service.trigger({ projectId: 'p1', environmentId: 'prod' });
    const rec = await testPhaseDone(history);
    expect(rec.testOutcome).toBe('failed');
    expect(rec.testCommand).toContain('seq 1 3000');
    expect(rec.testOutputLines).toBeGreaterThanOrEqual(3000);
    expect(rec.testLogTail!.split('\n').length).toBeLessThan(3000);
  }, 30_000);

  it('counts a progress bar redrawn in place as one line', async () => {
    harness = makeHarness("for i in $(seq 1 500); do printf '\\r[%3d/500]' $i; done; printf '\\n500 passed\\n'");
    const { service, history } = harness;
    await service.trigger({ projectId: 'p1', environmentId: 'prod' });
    const rec = await testPhaseDone(history);
    expect(rec.testOutcome).toBe('passed');
    // The progress line + the summary, plus whatever the shell echoes around them.
    expect(rec.testOutputLines).toBeLessThan(10);
  }, 30_000);
});
