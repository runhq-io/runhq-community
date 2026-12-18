import { describe, it, expect, vi, afterEach } from 'vitest';
import type { IPty } from 'node-pty';
import { TerminalSessionManager } from './TerminalSessionManager.js';

/**
 * `lastOutputAt` is what JobActivityMonitor reads as "this job's terminal is
 * doing work". Output an interactive shell prints before anything was written
 * to it — its rc files, its first prompt — is the shell starting, not work,
 * however late it is handled: at server boot every active job's terminal is
 * respawned while the event loop is busy with the rest of startup, and its
 * first prompt is handled seconds after the spawn.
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

function makeManager() {
  const ptys: Array<ReturnType<typeof fakePty>> = [];
  const mgr = new TerminalSessionManager({
    defaultCwd: process.cwd(),
    ptySpawn: vi.fn(() => {
      const p = fakePty();
      ptys.push(p);
      return p.pty;
    }),
    stateProbe: () => new Map(),
    claudeHomeDir: '/home/test',
  });
  return { mgr, lastPty: () => ptys[ptys.length - 1] };
}

afterEach(() => vi.useRealTimers());

describe('TerminalSessionManager output activity', () => {
  it('does not count an interactive shell\'s output before its first input, however late it arrives', () => {
    vi.useFakeTimers();
    const { mgr, lastPty } = makeManager();
    const id = mgr.createSession('agent-1', { jobId: 'job-1', initialScrollback: 'old output\r\n$ ' });

    vi.advanceTimersByTime(3_000); // the event loop was busy with the rest of boot
    lastPty().output('\x1b]0;root@ws: ~\x07root@ws:~# ');

    expect(mgr.getSession(id)!.lastOutputAt).toBe(0);
    mgr.closeAll();
  });

  it('counts output once the shell has been given input', () => {
    vi.useFakeTimers();
    const { mgr, lastPty } = makeManager();
    const id = mgr.createSession('agent-1', { jobId: 'job-1' });
    vi.advanceTimersByTime(3_000);
    lastPty().output('$ ');

    mgr.write(id, 'npm test\r');
    lastPty().output('npm test\r\n> vitest run\r\n');

    expect(mgr.getSession(id)!.lastOutputAt).toBe(Date.now());
    mgr.closeAll();
  });

  it('counts a one-shot command session\'s output from the start — it runs without input', () => {
    vi.useFakeTimers();
    const { mgr, lastPty } = makeManager();
    const id = mgr.createSession('agent-1', { jobId: 'job-1', command: 'npm run build' });

    lastPty().output('> build\r\n');

    expect(mgr.getSession(id)!.lastOutputAt).toBe(Date.now());
    mgr.closeAll();
  });

  it('still ignores the redraw that follows a resize', () => {
    vi.useFakeTimers();
    const { mgr, lastPty } = makeManager();
    const id = mgr.createSession('agent-1', { jobId: 'job-1' });
    mgr.write(id, 'ls\r');
    lastPty().output('a b c\r\n$ ');
    const before = mgr.getSession(id)!.lastOutputAt;

    vi.advanceTimersByTime(10_000);
    mgr.resize(id, 100, 40);
    lastPty().output('$ ');

    expect(mgr.getSession(id)!.lastOutputAt).toBe(before);
    mgr.closeAll();
  });
});
