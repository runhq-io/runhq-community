import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { unaccountedRootProcesses, type ProcInfo, type ProcTable } from './rootCensus.js';
import { BootTaint, bootIdentity } from './bootTaint.js';

function table(procs: Partial<ProcInfo>[]): ProcTable {
  const all = procs.map((p) => ({ root: true, kernel: false, cmd: `p${p.pid}`, start: 0, ppid: 1, ...p }) as ProcInfo);
  return { pids: () => all.map((p) => p.pid), info: (pid) => all.find((p) => p.pid === pid) ?? null, nowTicks: () => 1000 };
}

describe('the root census', () => {
  // init(1) → entrypoint(10) → pm2(20) → server(30); tunnel(21) under pm2 and a loop(11) under the entrypoint, from boot.
  const base = [
    { pid: 1, ppid: 0, start: 1 },
    { pid: 2, ppid: 0, start: 1, kernel: true },
    { pid: 10, ppid: 1, start: 5 },
    { pid: 11, ppid: 10, start: 6 },
    { pid: 20, ppid: 10, start: 7 },
    { pid: 21, ppid: 20, start: 8 },
    { pid: 30, ppid: 20, start: 9 },
  ];
  const baseline = new Set(['1:1', '10:5', '11:6', '20:7', '21:8', '30:9']);
  const census = (extra: Partial<ProcInfo>[], epochTicks = 500) =>
    unaccountedRootProcesses({ table: table([...base, ...extra]), serverPid: 30, epochTicks, baseline }).map((p) => p.pid);

  it('accounts for the machine’s own tree: the server, its ancestors, the baseline and what grows under it', () => {
    expect(census([{ pid: 12, ppid: 11, start: 900 }, { pid: 3, ppid: 2, start: 2, kernel: true }])).toEqual([]);
  });

  it('accounts for the server’s own children started after the switch went on, and their children', () => {
    expect(census([{ pid: 40, ppid: 30, start: 600 }, { pid: 41, ppid: 40, start: 601 }])).toEqual([]);
  });

  it('flags a root child the server started before the switch went on (a root-era workload), and its children', () => {
    expect(census([{ pid: 40, ppid: 30, start: 400 }, { pid: 41, ppid: 40, start: 700 }])).toEqual([40, 41]);
  });

  it('flags an orphan re-parented to init, and an app started under the server’s own pm2', () => {
    expect(census([{ pid: 50, ppid: 1, start: 700 }, { pid: 51, ppid: 20, start: 700 }])).toEqual([50, 51]);
  });

  it('flags a root process under a non-root one (a setuid escalation), never a non-root one', () => {
    expect(census([{ pid: 60, ppid: 30, start: 600, root: false }, { pid: 61, ppid: 60, start: 601 }, { pid: 62, ppid: 60, start: 602, root: false }])).toEqual([61]);
  });

  it('catches pid reuse: a baseline pid with another start time is not the baseline process', () => {
    expect(unaccountedRootProcesses({ table: table([...base.filter((p) => p.pid !== 21), { pid: 21, ppid: 1, start: 800 }]), serverPid: 30, epochTicks: 500, baseline }).map((p) => p.pid)).toEqual([21]);
  });

  it('with no baseline, nothing outside the server’s own tree is accounted for', () => {
    expect(unaccountedRootProcesses({ table: table(base), serverPid: 30, epochTicks: 500, baseline: null }).map((p) => p.pid)).toEqual([11, 21]);
  });
});

describe('the boot taint record', () => {
  const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'boot-taint-'));

  it('reads the boot identity off /proc (the command name may hold spaces and parentheses)', () => {
    const files: Record<string, string> = {
      '/proc/sys/kernel/random/boot_id': 'abc\n',
      '/proc/1/stat': '1 (my (init) x) S 0 1 1 0 -1 4194560 1 2 3 4 5 6 7 8 20 0 1 0 4242 1000 10\n',
    };
    expect(bootIdentity((p) => files[p])).toBe('abc:4242');
  });

  it.runIf(process.platform === 'linux')('records once per boot, ignores another boot’s record, and fails closed on a record it cannot trust', () => {
    const dir = tmp();
    try {
      const run = path.join(dir, 'run');
      const a = new BootTaint(run, () => 'boot-a', () => undefined);
      expect(a.read()).toBeNull();
      a.record('first');
      a.record('second');
      expect(new BootTaint(run, () => 'boot-a', () => undefined).read()?.reasons).toEqual(['first']);
      expect(new BootTaint(run, () => 'boot-b', () => undefined).read()).toBeNull();
      if (process.getuid?.() === 0) {
        fs.chownSync(path.join(run, 'unisolated'), 12345, 12345);
        expect(new BootTaint(run, () => 'boot-a', () => undefined).read()?.untrustworthy).toBe(true);
      }
      fs.rmSync(path.join(run, 'unisolated'));
      fs.symlinkSync('/etc/hostname', path.join(run, 'unisolated'));
      expect(new BootTaint(run, () => 'boot-a', () => undefined).read()?.untrustworthy).toBe(true);
      // A process that recorded keeps its taint in memory even if the file is removed.
      fs.rmSync(path.join(run, 'unisolated'));
      expect(a.read()?.reasons).toEqual(['first', 'second']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === 'linux')('keeps one process baseline per boot', () => {
    const dir = tmp();
    try {
      const run = path.join(dir, 'run');
      expect([...new BootTaint(run, () => 'b1', () => undefined).baseline(() => ['1:1', '7:9'])!]).toEqual(['1:1', '7:9']);
      expect([...new BootTaint(run, () => 'b1', () => undefined).baseline(() => ['changed'])!]).toEqual(['1:1', '7:9']);
      expect([...new BootTaint(run, () => 'b2', () => undefined).baseline(() => ['new:1'])!]).toEqual(['new:1']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
