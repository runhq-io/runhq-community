/**
 * TerminalProcessReaper — unit tests for the tag-matching + signal escalation.
 *
 * All OS boundaries (/proc listing, environ reads, kill, timer) are injected so
 * these tests are deterministic and never touch real processes. The end-to-end
 * behaviour against REAL detached processes is covered in
 * TerminalSessionManager.reap.test.ts.
 */

import { describe, it, expect, vi } from 'vitest';
import { TerminalProcessReaper } from './TerminalProcessReaper.js';

/** Build a reaper over a fake process table: pid → env pairs. */
function makeReaper(
  table: Record<number, Record<string, string>>,
  opts: { selfPid?: number } = {},
) {
  const kill = vi.fn<(pid: number, signal: NodeJS.Signals) => void>();
  const scheduled: Array<() => void> = [];
  const reaper = new TerminalProcessReaper({
    selfPid: opts.selfPid ?? 999999,
    listPids: () => Object.keys(table).map(Number),
    readEnviron: (pid) => {
      const env = table[pid];
      if (!env) return null;
      return Object.entries(env)
        .map(([k, v]) => `${k}=${v}`)
        .join('\0');
    },
    kill,
    schedule: (fn) => { scheduled.push(fn); },
  });
  return { reaper, kill, runScheduled: () => drain(scheduled) };
}

/** Run every scheduled sweep, including the ones those sweeps schedule. */
function drain(scheduled: Array<() => void>): number {
  let runs = 0;
  while (scheduled.length > 0) {
    scheduled.shift()!();
    runs += 1;
  }
  return runs;
}

describe('TerminalProcessReaper', () => {
  it('SIGTERMs only processes carrying ALL tags, then SIGKILLs survivors', () => {
    const { reaper, kill, runScheduled } = makeReaper({
      100: { RUNHQ_AGENT_ID: 'a1', RUNHQ_TERMINAL_ID: 't1', X: '1' }, // match
      101: { RUNHQ_AGENT_ID: 'a1', RUNHQ_TERMINAL_ID: 't1' },         // match
      102: { RUNHQ_AGENT_ID: 'a1', RUNHQ_TERMINAL_ID: 't2' },         // wrong terminal
      103: { RUNHQ_AGENT_ID: 'a2', RUNHQ_TERMINAL_ID: 't1' },         // wrong agent
      104: {},                                                        // untagged
    });

    const n = reaper.reap({ RUNHQ_AGENT_ID: 'a1', RUNHQ_TERMINAL_ID: 't1' });
    expect(n).toBe(2);
    expect(kill.mock.calls).toEqual([
      [100, 'SIGTERM'],
      [101, 'SIGTERM'],
    ]);

    runScheduled(); // grace-period escalation
    expect(kill).toHaveBeenCalledWith(100, 'SIGKILL');
    expect(kill).toHaveBeenCalledWith(101, 'SIGKILL');
    // Nothing else was ever touched.
    expect(kill).not.toHaveBeenCalledWith(102, expect.anything());
    expect(kill).not.toHaveBeenCalledWith(103, expect.anything());
    expect(kill).not.toHaveBeenCalledWith(104, expect.anything());
  });

  it('never signals the reaper process itself even if it carries the tags', () => {
    const { reaper, kill } = makeReaper(
      { 42: { RUNHQ_AGENT_ID: 'a1', RUNHQ_TERMINAL_ID: 't1' } },
      { selfPid: 42 },
    );
    expect(reaper.reap({ RUNHQ_AGENT_ID: 'a1', RUNHQ_TERMINAL_ID: 't1' })).toBe(0);
    expect(kill).not.toHaveBeenCalled();
  });

  it('still escalates when the first scan sees nothing (process mid-exec)', () => {
    // A process inside execve() reads back an EMPTY environ until the kernel has
    // set up its new stack, so the immediate sweep can miss the only survivor
    // of a detached chain. Real repro: ~7% of `nohup setsid bash -c 'exec …'`
    // chains closed right after launch. An empty scan must not end the reap.
    let reads = 0;
    const kill = vi.fn();
    const scheduled: Array<() => void> = [];
    const reaper = new TerminalProcessReaper({
      selfPid: 1,
      listPids: () => [300],
      readEnviron: () => (reads++ === 0 ? '' : 'RUNHQ_TERMINAL_ID=t1'),
      kill,
      schedule: (fn) => { scheduled.push(fn); },
    });

    expect(reaper.reap({ RUNHQ_TERMINAL_ID: 't1' })).toBe(0);
    expect(kill).not.toHaveBeenCalled();

    drain(scheduled);
    expect(kill).toHaveBeenCalledWith(300, 'SIGKILL');
  });

  it('keeps sweeping until the subtree stays empty on consecutive scans', () => {
    // 400 is SIGKILLed on the first escalation sweep, but a child it forked is
    // only listed by the next scan; the reap must outlast it.
    const live = new Set([400]);
    const kill = vi.fn((pid: number, signal: NodeJS.Signals) => {
      if (signal !== 'SIGKILL') return;
      live.delete(pid);
      if (pid === 400) live.add(401);
    });
    const scheduled: Array<() => void> = [];
    const reaper = new TerminalProcessReaper({
      selfPid: 1,
      listPids: () => [...live],
      readEnviron: () => 'RUNHQ_TERMINAL_ID=t1',
      kill,
      schedule: (fn) => { scheduled.push(fn); },
    });

    reaper.reap({ RUNHQ_TERMINAL_ID: 't1' });
    const sweeps = drain(scheduled);

    expect(kill).toHaveBeenCalledWith(400, 'SIGKILL');
    expect(kill).toHaveBeenCalledWith(401, 'SIGKILL');
    expect(live.size).toBe(0);
    // kill 400 → kill 401 → empty → empty: done, no further sweeps.
    expect(sweeps).toBe(4);
  });

  it('gives up after a bounded number of sweeps if processes never stop appearing', () => {
    let next = 500;
    const kill = vi.fn();
    const scheduled: Array<() => void> = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reaper = new TerminalProcessReaper({
      selfPid: 1,
      listPids: () => [next++],
      readEnviron: () => 'RUNHQ_TERMINAL_ID=t1',
      kill,
      schedule: (fn) => { scheduled.push(fn); },
    });

    reaper.reap({ RUNHQ_TERMINAL_ID: 't1' });
    expect(drain(scheduled)).toBe(50);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('signals nothing when nothing matches, and stops after the quiet confirmation', () => {
    const scheduled: Array<() => void> = [];
    const kill = vi.fn();
    const reaper = new TerminalProcessReaper({
      selfPid: 1,
      listPids: () => [200],
      readEnviron: () => 'FOO=bar',
      kill,
      schedule: (fn) => { scheduled.push(fn); },
    });
    expect(reaper.reap({ RUNHQ_TERMINAL_ID: 't1' })).toBe(0);
    expect(drain(scheduled)).toBe(2); // two empty confirmation scans, then done
    expect(kill).not.toHaveBeenCalled();
  });

  it('refuses to match every process when given empty tags', () => {
    const { reaper, kill } = makeReaper({
      1: { RUNHQ_TERMINAL_ID: 't1' },
      2: { RUNHQ_TERMINAL_ID: 't2' },
    });
    expect(reaper.reap({})).toBe(0);
    expect(kill).not.toHaveBeenCalled();
  });

  it('swallows kill errors (ESRCH) so one dead pid does not abort the sweep', () => {
    const kill = vi.fn((pid: number) => {
      if (pid === 100) { const e: NodeJS.ErrnoException = new Error('no such process'); e.code = 'ESRCH'; throw e; }
    });
    const reaper = new TerminalProcessReaper({
      selfPid: 1,
      listPids: () => [100, 101],
      readEnviron: () => 'RUNHQ_TERMINAL_ID=t1',
      kill,
      schedule: () => {},
    });
    expect(() => reaper.reap({ RUNHQ_TERMINAL_ID: 't1' })).not.toThrow();
    expect(kill).toHaveBeenCalledWith(100, 'SIGTERM');
    expect(kill).toHaveBeenCalledWith(101, 'SIGTERM'); // continued past the throw
  });
});
