/**
 * Regression: a deploy that is Ctrl+C'd DIRECTLY IN ITS TERMINAL (rather than
 * via the Deploy tab's Stop button) must never be recorded as a success.
 *
 * node-pty reports a signal death as `{exitCode: 0, signal: N}` — the wait(2)
 * status has no exit code at all — so a pipeline that only looks at `exitCode`
 * reads "killed by SIGINT" as "exited cleanly". These tests drive REAL PTYs
 * through the real TerminalSessionManager so the exit shape is the production
 * one, not a hand-written double's guess at it.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import type { DeployRecord } from '@runhq/server-protocol';
import { DeployService } from './DeployService.js';
import { TerminalSessionManager } from './TerminalSessionManager.js';

const CTRL_C = '\x03';

/**
 * How a SIGINT-trapping command waits to be stopped: short sleeps in a loop, not
 * one `sleep 30`. bash runs a trapped SIGINT only once its foreground child
 * exits. A Ctrl+C that lands after bash forks `sleep` but before the child
 * execs it is taken by the child's copy of bash's trap handler, so `sleep 30`
 * runs to the end and the test times out. That happened under full-suite load,
 * and in 2 of 150 raw-PTY tries under CPU load. With 0.1 s sleeps the pending
 * trap runs within 100 ms, however the Ctrl+C lands.
 */
const TRAPPED_WAIT = 'while :; do sleep 0.1; done';

function makeHarness(env: { command: string; testCommand?: string }) {
  const terminalManager = new TerminalSessionManager({ defaultCwd: process.cwd() });
  const ENV = {
    id: 'prod', name: 'production', branch: 'main',
    command: env.command, testCommand: env.testCommand, onDeploySuccess: 'none',
  };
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

/** Resolve once the record reaches a terminal outcome (or time out). */
async function settle(history: DeployRecord[], timeoutMs = 15_000): Promise<DeployRecord> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (history[0] && history[0].outcome !== 'running') return history[0];
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`deploy never finalized (outcome=${history[0]?.outcome})`);
}

/** Wait until the PTY's shell has actually started the command. */
async function waitForOutput(terminalManager: TerminalSessionManager, sessionId: string, marker: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if ((terminalManager.getCleanLog(sessionId) ?? '').includes(marker)) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`marker ${JSON.stringify(marker)} never appeared`);
}

describe('DeployService — Ctrl+C typed into the deploy PTY', () => {
  let harness: ReturnType<typeof makeHarness> | null = null;
  afterEach(() => { harness?.terminalManager.closeAll(); harness = null; });

  it('records a Ctrl+C-ed deploy as cancelled, never success', async () => {
    harness = makeHarness({ command: 'echo DEPLOY_STARTED; sleep 30; echo NEVER' });
    const { service, history, terminalManager } = harness;

    const rec = await service.trigger({ projectId: 'p1', environmentId: 'prod' });
    await waitForOutput(terminalManager, rec.terminalId!, 'DEPLOY_STARTED');

    // Exactly what the user did: typed Ctrl+C in the deploy terminal.
    terminalManager.write(rec.terminalId!, CTRL_C);

    const final = await settle(history);
    expect(final.outcome).toBe('cancelled');
    expect(final.outcome).not.toBe('success');
  }, 30_000);

  it('records a deploy killed by a signal (not SIGINT) as a failure with a 128+N code', async () => {
    harness = makeHarness({ command: 'echo DEPLOY_STARTED; sleep 1; kill -TERM $$; sleep 30' });
    const { service, history, terminalManager } = harness;

    const rec = await service.trigger({ projectId: 'p1', environmentId: 'prod' });
    await waitForOutput(terminalManager, rec.terminalId!, 'DEPLOY_STARTED');

    const final = await settle(history);
    expect(final.outcome).toBe('failure');
    expect(final.exitCode).toBe(143); // 128 + SIGTERM(15)
  }, 30_000);

  // A command that traps SIGINT and exits 0 turns the signal death into a clean
  // exit — node-pty then reports {exitCode: 0, signal: 0}, which is byte-for-byte
  // what a genuinely successful deploy looks like. The halt cannot be inferred
  // from the exit at all; it is only knowable from the fact that a human typed
  // Ctrl+C into this PTY, which is why that is recorded when it happens.
  it('records a Ctrl+C-ed deploy as cancelled even when the command traps SIGINT and exits 0', async () => {
    harness = makeHarness({
      command: `trap 'echo CLEANUP; exit 0' INT; echo DEPLOY_STARTED; ${TRAPPED_WAIT}`,
    });
    const { service, history, terminalManager } = harness;

    const rec = await service.trigger({ projectId: 'p1', environmentId: 'prod' });
    await waitForOutput(terminalManager, rec.terminalId!, 'DEPLOY_STARTED');

    terminalManager.write(rec.terminalId!, CTRL_C);

    const final = await settle(history);
    expect(final.exitCode).toBe(0); // the command really did exit cleanly...
    expect(final.outcome).toBe('cancelled'); // ...but the user still stopped it
  }, 30_000);

  it('does NOT run the deploy command when a SIGINT-trapping TEST phase is Ctrl+C-ed', async () => {
    harness = makeHarness({
      testCommand: `trap 'exit 0' INT; echo TESTS_STARTED; ${TRAPPED_WAIT}`,
      command: 'echo DEPLOY_RAN_ANYWAY',
    });
    const { service, history, terminalManager } = harness;

    const createSession = vi.spyOn(terminalManager, 'createSession');

    const rec = await service.trigger({ projectId: 'p1', environmentId: 'prod' });
    await waitForOutput(terminalManager, rec.terminalId!, 'TESTS_STARTED');

    terminalManager.write(rec.terminalId!, CTRL_C);

    const final = await settle(history);
    expect(final.outcome).toBe('cancelled');
    expect(final.testOutcome).not.toBe('passed');
    expect(createSession).toHaveBeenCalledTimes(1);
  }, 30_000);

  it('does NOT run the deploy command when the TEST phase is Ctrl+C-ed', async () => {
    harness = makeHarness({
      testCommand: 'echo TESTS_STARTED; sleep 30',
      command: 'echo DEPLOY_RAN_ANYWAY',
    });
    const { service, history, terminalManager } = harness;

    const createSession = vi.spyOn(terminalManager, 'createSession');

    const rec = await service.trigger({ projectId: 'p1', environmentId: 'prod' });
    await waitForOutput(terminalManager, rec.terminalId!, 'TESTS_STARTED');

    terminalManager.write(rec.terminalId!, CTRL_C);

    const final = await settle(history);
    expect(final.outcome).toBe('cancelled');
    expect(final.testOutcome).not.toBe('passed');
    // Still in the test phase: the deploy phase never got its own PTY, so the
    // deploy command never ran.
    expect(final.phase).toBe('testing');
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(createSession.mock.calls[0][1]?.command).toBe('echo TESTS_STARTED; sleep 30');
  }, 30_000);
});
