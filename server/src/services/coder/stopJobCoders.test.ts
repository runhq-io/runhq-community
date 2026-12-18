import { describe, it, expect, vi } from 'vitest';
import { stopJobCoders } from './stopJobCoders.js';
import { coderPidsUnderShell, type ProcTable } from '../../workflow/coderPtyOwnership.js';

/** A fake machine: which pids exist, and how they answer signals. */
function machine(opts: { pids: Record<number, 'claude' | 'codex'>; ignoresTerm?: number[]; unkillable?: number[]; noProc?: boolean; children?: Record<number, number[]>; pendingLaunch?: 'claude' | 'codex'; forksAtMs?: number }) {
  const alive = new Set(Object.keys(opts.pids).map(Number));
  for (const kids of Object.values(opts.children ?? {})) for (const k of kids) alive.add(k);
  const kills: Array<[number, string]> = [];
  const released: string[] = [];
  let clock = 0;
  const childrenOf = new Map<number, number[]>(Object.entries(opts.children ?? {}).map(([p, kids]) => [Number(p), kids]));
  return {
    alive,
    kills,
    released,
    deps: {
      shellsOf: () => [{ sessionId: 'term-1', pid: 1000 }],
      readTable: () => (opts.noProc ? null : { childrenOf, cmdlineOf: new Map() }),
      coderPids: (_shell: number, kind: 'claude' | 'codex', table: unknown) => {
        if (table === null) return [];
        // A coder still forking appears only once the clock passes forksAtMs.
        if (opts.forksAtMs !== undefined && clock < opts.forksAtMs) return [];
        return Object.entries(opts.pids).filter(([, k]) => k === kind).map(([pid]) => Number(pid));
      },
      launchPending: () => opts.pendingLaunch ?? null,
      release: (sessionId: string) => { released.push(sessionId); },
      kill: (pid: number, signal: 'SIGTERM' | 'SIGKILL') => {
        kills.push([pid, signal]);
        if (opts.unkillable?.includes(pid)) return;
        if (signal === 'SIGKILL' || !opts.ignoresTerm?.includes(pid)) alive.delete(pid);
      },
      alive: (pid: number) => alive.has(pid),
      sleep: async (ms: number) => { clock += ms; },
      now: () => clock,
    },
  };
}

describe('stopJobCoders', () => {
  it('terminates the coder under the job shell and reports which coder it was', async () => {
    const m = machine({ pids: { 4242: 'claude' } });
    const result = await stopJobCoders(m.deps, 'job-1');
    expect(result).toEqual({ stopped: ['claude'], forced: [], survivors: [], probed: true, starting: [] });
    expect(m.kills).toEqual([[4242, 'SIGTERM']]);
    expect(m.alive.size).toBe(0);
  });

  /**
   * The ownership record: a launch marks the PTY coder-owned for a 20 s boot
   * grace whenever the process probe cannot see a coder. After the kill it
   * cannot — so without a release, the next launch into that PTY (the whole
   * point of stopping) is skipped as "coder owns this PTY" until the grace
   * runs out, and a switch made within 20 s of the last launch does nothing.
   */
  it('releases the PTY ownership record of every shell whose coder it stopped', async () => {
    const m = machine({ pids: { 4242: 'claude' } });
    await stopJobCoders(m.deps, 'job-1');
    expect(m.released).toEqual(['term-1']);
  });

  it('does nothing — and says so — when no coder is running', async () => {
    const m = machine({ pids: {} });
    expect(await stopJobCoders(m.deps, 'job-1')).toEqual({ stopped: [], forced: [], survivors: [], probed: true, starting: [] });
    expect(m.kills).toEqual([]);
    expect(m.released).toEqual([]);
  });

  it('kills a coder that ignores SIGTERM once the grace has passed, and only then resolves', async () => {
    const m = machine({ pids: { 7: 'codex' }, ignoresTerm: [7] });
    const result = await stopJobCoders(m.deps, 'job-1', { graceMs: 1_000 });
    expect(result).toEqual({ stopped: ['codex'], forced: [7], survivors: [], probed: true, starting: [] });
    expect(m.kills).toEqual([[7, 'SIGTERM'], [7, 'SIGKILL']]);
    expect(m.alive.size).toBe(0);
  });

  it('reports a pid that outlives SIGKILL as a survivor and keeps the PTY owned', async () => {
    const m = machine({ pids: { 7: 'codex' }, unkillable: [7] });
    const result = await stopJobCoders(m.deps, 'job-1', { graceMs: 500 });
    expect(result).toMatchObject({ stopped: ['codex'], forced: [7], survivors: [7], probed: true });
    expect(m.released).toEqual([]);
  });

  it('says it could not look when the process table is unreadable, rather than "nothing running"', async () => {
    const m = machine({ pids: { 4242: 'claude' }, noProc: true });
    const result = await stopJobCoders(m.deps, 'job-1');
    expect(result).toEqual({ stopped: [], forced: [], survivors: [], probed: false, starting: [] });
    expect(m.kills).toEqual([]);
  });

  it('reads the process table once for every shell and kind', async () => {
    const m = machine({ pids: { 1: 'claude' } });
    const readTable = vi.fn(m.deps.readTable);
    await stopJobCoders({ ...m.deps, readTable, shellsOf: () => [{ sessionId: 'a', pid: 1 }, { sessionId: 'b', pid: 2 }, { sessionId: 'c', pid: 3 }] }, 'job-1');
    expect(readTable).toHaveBeenCalledTimes(1);
  });

  /**
   * A launch written into the PTY moments ago may not have forked yet. The
   * old answer — "no process, nothing to stop" — let the switch save the
   * new graph and launch, and then the OLD coder appeared: the UI said one
   * coder while the other owned the terminal.
   */
  it('waits for a coder that was just launched to appear, then stops it', async () => {
    const m = machine({ pids: { 5: 'claude' }, pendingLaunch: 'claude', forksAtMs: 600 });
    const result = await stopJobCoders(m.deps, 'job-1');
    expect(result).toMatchObject({ stopped: ['claude'], starting: [] });
    expect(m.kills).toEqual([[5, 'SIGTERM']]);
    expect(m.released).toEqual(['term-1']);
  });

  it('reports a shell whose launched coder never appeared as STARTING, and keeps its record', async () => {
    const m = machine({ pids: { 5: 'claude' }, pendingLaunch: 'claude', forksAtMs: 60_000 });
    const result = await stopJobCoders(m.deps, 'job-1');
    expect(result).toMatchObject({ stopped: [], starting: ['term-1'] });
    expect(m.kills).toEqual([]);
    expect(m.released).toEqual([]);
  });

  it('stops the coder\'s own subprocesses with it — a test run it left going would keep the PTY', async () => {
    const m = machine({ pids: { 5: 'claude' }, children: { 5: [51], 51: [511] } });
    const result = await stopJobCoders(m.deps, 'job-1');
    expect(result).toMatchObject({ stopped: ['claude'], survivors: [] });
    expect(m.kills.map(([pid]) => pid).sort()).toEqual([5, 51, 511]);
  });

  it('stops a coder of either kind it finds — a switch must not assume which one is running', async () => {
    const m = machine({ pids: { 1: 'claude', 2: 'codex' } });
    const result = await stopJobCoders(m.deps, 'job-1');
    expect(result.stopped.sort()).toEqual(['claude', 'codex']);
    expect(m.kills.map(([pid]) => pid).sort()).toEqual([1, 2]);
  });

  it('never types into the PTY: only signals are sent', async () => {
    const m = machine({ pids: { 4242: 'claude' } });
    const write = vi.fn();
    await stopJobCoders({ ...m.deps, shellsOf: () => { write(); return [{ sessionId: 'term-1', pid: 1000 }]; } }, 'job-1');
    // The only interaction with the terminal is asking for its shell.
    expect(write).toHaveBeenCalledTimes(1);
    expect(m.kills.every(([, signal]) => signal === 'SIGTERM' || signal === 'SIGKILL')).toBe(true);
  });
});

describe('coderPidsUnderShell', () => {
  // shell 100 → claude 200 → (bash 300 → node 400); another shell 500 → codex 600
  const table: ProcTable = {
    childrenOf: new Map([
      [100, [200]],
      [200, [300]],
      [300, [400]],
      [500, [600]],
    ]),
    cmdlineOf: new Map([
      [100, 'bash'],
      [200, 'claude --name task:abc'],
      [300, 'bash -c pnpm test'],
      [400, 'node vitest'],
      [500, 'bash'],
      [600, 'codex --sandbox danger-full-access'],
    ]),
  };

  it('finds the coder under its own shell and not the one under another', () => {
    expect(coderPidsUnderShell(100, 'claude', table)).toEqual([200]);
    expect(coderPidsUnderShell(100, 'codex', table)).toEqual([]);
    expect(coderPidsUnderShell(500, 'codex', table)).toEqual([600]);
  });

  it('is empty when /proc could not be read — the safe answer is "nothing to stop"', () => {
    expect(coderPidsUnderShell(100, 'claude', null)).toEqual([]);
  });
});
