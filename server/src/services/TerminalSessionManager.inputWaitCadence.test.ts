import { describe, it, expect, vi, afterEach } from 'vitest';
import type { IPty } from 'node-pty';
import { TerminalSessionManager, type TerminalInputWait } from './TerminalSessionManager.js';
import type { ProbeTarget, TerminalProbedActivity } from './terminalStateProbe.js';

/**
 * The input-wait check runs on its own, slower cadence (every 10 s) than the
 * 2 s activity probe — but an answer is still noticed on the next 2 s tick,
 * and a wait is never started from a reading carried between checks.
 */

function fakePty() {
  let emit: (data: string) => void = () => {};
  const pty = {
    onData: (cb: (data: string) => void) => { emit = cb; return { dispose() {} }; },
    onExit: () => ({ dispose() {} }),
    write() {}, kill() {}, pause() {}, resume() {}, resize() {},
    pid: 100, cols: 80, rows: 24, process: 'bash', handleFlowControl: false,
  } as unknown as IPty;
  return { pty, output: (data: string) => emit(data) };
}

afterEach(() => vi.useRealTimers());

function rig() {
  vi.useFakeTimers();
  let reading = true; // is a process parked reading the terminal right now?
  const checks: number[] = [];
  const probe = vi.fn((targets: ProbeTarget[]) => new Map(targets.map((t): [string, TerminalProbedActivity] => {
    if (t.watchForInput) checks.push(Date.now());
    return [t.sessionId, {
      foreground: null, claude: null, claudeUnidentified: false, codex: null, codexUnidentified: false,
      inputReader: t.watchForInput && reading ? { pid: 7, comm: 'node', via: 'epoll' } : null,
    }];
  })));
  const p = fakePty();
  const mgr = new TerminalSessionManager({
    defaultCwd: process.cwd(), ptySpawn: vi.fn(() => p.pty), stateProbe: probe,
    stateProbeIntervalMs: 2_000, inputWaitProbeIntervalMs: 10_000, claudeHomeDir: '/home/test',
  });
  const waits: Array<TerminalInputWait | null> = [];
  mgr.on('input-wait', (_id: string, w: TerminalInputWait | null) => waits.push(w));
  const id = mgr.createSession('deploy-p1', { command: 'deploy', watchForInput: true });
  return { mgr, id, p, checks, waits, setReading: (r: boolean) => { reading = r; } };
}

describe('TerminalSessionManager input-wait cadence', () => {
  it('checks for a reader every 10 s, not on every 2 s activity tick', () => {
    const { mgr, checks } = rig();
    const start = Date.now();
    vi.advanceTimersByTime(30_000);
    expect(checks.length).toBe(3);
    for (let i = 1; i < checks.length; i++) expect(checks[i] - checks[i - 1]).toBeGreaterThanOrEqual(10_000);
    expect(checks[0] - start).toBeLessThanOrEqual(10_000);
    mgr.closeAll();
  });

  // Checks fall on the first activity tick (2 s) and every 10 s after: 12 s, 22 s…
  it('ends a wait on the next 2 s tick after output, and only a check starts one', () => {
    const { mgr, id, p, waits } = rig();
    p.output('Ok to proceed? (Y/n) ');
    vi.advanceTimersByTime(2_000); // check at 2 s: reader, quiet 2 s
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ prompt: 'Ok to proceed? (Y/n)' });

    // Answered: the echo arrives; the next tick (4 s, no check) ends the wait.
    p.output('y\r\n');
    vi.advanceTimersByTime(2_000);
    expect(waits).toHaveLength(2);
    expect(waits[1]).toBeNull();
    expect(mgr.getState(id)?.waitingForInput).toBeNull();

    // The carried reading still says "reader", and the command is quiet — but
    // between checks nothing may start a wait.
    vi.advanceTimersByTime(7_900); // to 11.9 s
    expect(waits).toHaveLength(2);
    vi.advanceTimersByTime(100); // the 12 s check decides afresh
    expect(waits).toHaveLength(3);
    mgr.closeAll();
  });

  it('notices a question at the next check, not before', () => {
    const { mgr, p, waits, setReading } = rig();
    setReading(false);
    vi.advanceTimersByTime(2_000); // check at 2 s: nobody reading
    setReading(true);
    p.output('Continue? ');
    vi.advanceTimersByTime(9_900); // to 11.9 s: quiet, but no check yet
    expect(waits).toEqual([]);
    vi.advanceTimersByTime(100); // the 12 s check sees it
    expect(waits).toHaveLength(1);
    mgr.closeAll();
  });
});
