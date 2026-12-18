import { describe, it, expect, vi, afterEach } from 'vitest';
import type { IPty } from 'node-pty';
import { TerminalSessionManager } from './TerminalSessionManager.js';
import type { ProbeTarget, TerminalProbedActivity } from './terminalStateProbe.js';

/**
 * The manager's activity state — what the "● Running" pill and the
 * terminal → chat switch are driven by. The probe is injected: what is under
 * test is when it runs, what the manager reports, and that a change is
 * announced exactly once.
 */

const SID = '0e000016-0000-4000-8000-000000000000';
const idle: TerminalProbedActivity = { foreground: null, claude: null, claudeUnidentified: false, codex: null, codexUnidentified: false, inputReader: null };
const runningClaude: TerminalProbedActivity = {
  foreground: { pid: 300, name: 'claude' },
  claude: { pid: 300, procStart: '1', claudeSessionId: SID, name: 'task:x', activity: 'idle', cwd: '/w', source: 'registry' },
  claudeUnidentified: false,
  codex: null,
  codexUnidentified: false, inputReader: null
};

function fakePty(pid: number): IPty {
  return {
    onData: () => ({ dispose() {} }),
    onExit: () => ({ dispose() {} }),
    write() {}, kill() {}, pause() {}, resume() {}, resize() {},
    pid, cols: 80, rows: 24, process: 'sh', handleFlowControl: false,
  } as unknown as IPty;
}

function makeManager(answer: () => TerminalProbedActivity) {
  const probe = vi.fn((targets: ProbeTarget[]) => new Map(targets.map((t) => [t.sessionId, answer()])));
  let nextPid = 100;
  const mgr = new TerminalSessionManager({
    defaultCwd: process.cwd(),
    ptySpawn: vi.fn(() => fakePty(nextPid++)),
    stateProbe: probe,
    stateProbeIntervalMs: 50,
    claudeHomeDir: '/home/test',
  });
  return { mgr, probe };
}

afterEach(() => vi.useRealTimers());

describe('TerminalSessionManager activity', () => {
  it('reports an idle shell as not running, with no claude', () => {
    const { mgr, probe } = makeManager(() => idle);
    const id = mgr.createSession('agent-1');
    expect(mgr.getState(id)).toEqual({ cwd: process.cwd(), title: null, isRunning: false, currentCommand: null, claude: null, claudeUnidentified: false, codex: null, codexUnidentified: false, waitingForInput: null });
    expect(probe).toHaveBeenCalled();
    mgr.closeAll();
  });

  it('probes with the PTY pid and the claude home for that session', () => {
    const { mgr, probe } = makeManager(() => idle);
    const id = mgr.createSession('agent-1');
    mgr.getState(id);
    const targets = probe.mock.calls[0][0];
    expect(targets).toEqual([{ sessionId: id, ptyPid: 100, claudeHomeDir: '/home/test', expectedClaudeSessionId: null, watchForInput: false }]);
    mgr.closeAll();
  });

  it('surfaces the running process and the claude conversation it is on', () => {
    const { mgr } = makeManager(() => runningClaude);
    const id = mgr.createSession('agent-1');
    expect(mgr.getState(id)).toMatchObject({
      isRunning: true,
      currentCommand: 'claude',
      claude: { claudeSessionId: SID, name: 'task:x', activity: 'idle' },
    });
    mgr.closeAll();
  });

  it('emits `state` once when the activity changes, and not while it stays the same', () => {
    vi.useFakeTimers();
    let current = idle;
    const { mgr } = makeManager(() => current);
    const id = mgr.createSession('agent-1');
    // A client connecting reads the state first (terminal:connect does); from
    // then on the timer only speaks when something changes.
    mgr.getState(id);
    const seen: unknown[] = [];
    mgr.on('state', (sessionId: string, state: unknown) => seen.push({ sessionId, state }));

    vi.advanceTimersByTime(120); // two idle ticks after the initial probe: nothing new
    expect(seen).toEqual([]);

    current = runningClaude;
    vi.advanceTimersByTime(60);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ sessionId: id, state: { isRunning: true, currentCommand: 'claude', claude: { claudeSessionId: SID } } });

    vi.advanceTimersByTime(120); // unchanged: silent
    expect(seen).toHaveLength(1);

    current = idle;
    vi.advanceTimersByTime(60);
    expect(seen).toHaveLength(2);
    expect(seen[1]).toMatchObject({ state: { isRunning: false, claude: null } });
    mgr.closeAll();
  });

  it('runs the probe only while sessions exist', () => {
    vi.useFakeTimers();
    const { mgr, probe } = makeManager(() => idle);
    vi.advanceTimersByTime(200);
    expect(probe).not.toHaveBeenCalled();
    const id = mgr.createSession('agent-1');
    vi.advanceTimersByTime(120);
    const calls = probe.mock.calls.length;
    expect(calls).toBeGreaterThanOrEqual(2);
    mgr.close(id);
    vi.advanceTimersByTime(200);
    expect(probe.mock.calls.length).toBe(calls);
  });
});
