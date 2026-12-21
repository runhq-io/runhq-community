import { describe, it, expect, vi, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  detectWorkloadPriorityHost,
  workloadLaunch,
  WORKLOAD_NICENESS,
  PRIORITY_CLASSES,
  type WorkloadPriorityHost,
  type WorkloadPriorityIo,
} from './workloadPriority.js';

/** An in-memory filesystem: `files` are readable/writable, `bins` executable. */
function fakeIo(files: Record<string, string>, bins: string[] = ['/bin/sh', '/usr/bin/nice', '/usr/bin/claude'], niceness = 0) {
  const writes: Array<[string, string]> = [];
  const io: WorkloadPriorityIo = {
    exists: (p) => p in files || bins.includes(p),
    isExecutable: (p) => bins.includes(p),
    readFile: (p) => {
      if (!(p in files)) throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' });
      return files[p];
    },
    writeFile: (p, data) => {
      writes.push([p, data]);
      files[p] = data;
    },
    mkdir: (p) => {
      // A cgroup directory comes with its control files, at their defaults.
      if (p.includes('cpu,cpuacct')) files[`${p}/cpu.shares`] ??= '1024';
      else files[`${p}/cpu.weight`] ??= '100';
    },
    niceness: () => niceness,
  };
  return { io, files, writes };
}

const NO_GROUPS = { workload: null, deploy: null };

describe('detectWorkloadPriorityHost', () => {
  afterEach(() => vi.restoreAllMocks());

  it('creates one cgroup v1 cpu group per priority class (what Fly workspaces expose)', () => {
    const { io, files } = fakeIo({ '/sys/fs/cgroup/cpu,cpuacct/cpu.shares': '1024' });
    const host = detectWorkloadPriorityHost(io, 'linux');
    expect(host).toEqual({
      joinPaths: {
        workload: '/sys/fs/cgroup/cpu,cpuacct/runhq-workloads/cgroup.procs',
        deploy: '/sys/fs/cgroup/cpu,cpuacct/runhq-deploys/cgroup.procs',
      },
      sh: '/bin/sh',
      nice: '/usr/bin/nice',
      current: null,
    });
    // A tenth of one nice-0 task, for ALL workloads together.
    expect(files['/sys/fs/cgroup/cpu,cpuacct/runhq-workloads/cpu.shares']).toBe('102');
    // Half of one: deploys outrank every job together, and still yield to the server.
    expect(files['/sys/fs/cgroup/cpu,cpuacct/runhq-deploys/cpu.shares']).toBe('512');
  });

  it('ranks the classes server > deploy > workload, by weight and by niceness', () => {
    const { workload, deploy } = PRIORITY_CLASSES;
    expect(deploy.share).toBeLessThan(1);
    expect(deploy.share).toBeGreaterThan(workload.share);
    expect(deploy.niceness).toBeGreaterThan(0);
    expect(deploy.niceness).toBeLessThan(workload.niceness);
    expect(deploy.group).not.toBe(workload.group);
  });

  it('adopts existing groups without rewriting weights that are already right', () => {
    const { io, writes } = fakeIo({
      '/sys/fs/cgroup/cpu,cpuacct/cpu.shares': '1024',
      '/sys/fs/cgroup/cpu,cpuacct/runhq-workloads/cpu.shares': '102',
      '/sys/fs/cgroup/cpu,cpuacct/runhq-deploys/cpu.shares': '512',
    });
    detectWorkloadPriorityHost(io, 'linux');
    expect(writes).toEqual([]);
  });

  it('uses cpu.weight under cgroup v2 once the root delegates cpu', () => {
    const { io, files } = fakeIo({
      '/sys/fs/cgroup/cgroup.controllers': 'cpuset cpu io memory pids',
      '/sys/fs/cgroup/cgroup.subtree_control': 'memory',
    });
    const host = detectWorkloadPriorityHost(io, 'linux');
    expect(host.joinPaths).toEqual({
      workload: '/sys/fs/cgroup/runhq-workloads/cgroup.procs',
      deploy: '/sys/fs/cgroup/runhq-deploys/cgroup.procs',
    });
    expect(files['/sys/fs/cgroup/cgroup.subtree_control']).toBe('+cpu');
    expect(files['/sys/fs/cgroup/runhq-workloads/cpu.weight']).toBe('10');
    expect(files['/sys/fs/cgroup/runhq-deploys/cpu.weight']).toBe('50');
  });

  it('falls back to nice alone when v2 refuses to delegate cpu', () => {
    const { io } = fakeIo({
      '/sys/fs/cgroup/cgroup.controllers': 'cpu memory',
      '/sys/fs/cgroup/cgroup.subtree_control': '',
    });
    io.writeFile = () => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); };
    expect(detectWorkloadPriorityHost(io, 'linux')).toEqual({ joinPaths: NO_GROUPS, sh: '/bin/sh', nice: '/usr/bin/nice', current: null });
  });

  it('falls back to nice alone when the group cannot be created', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { io } = fakeIo({ '/sys/fs/cgroup/cpu,cpuacct/cpu.shares': '1024' });
    io.mkdir = () => { throw Object.assign(new Error('EROFS'), { code: 'EROFS' }); };
    expect(detectWorkloadPriorityHost(io, 'linux').joinPaths).toEqual(NO_GROUPS);
  });

  it('knows the class it already runs in from its own cpu group (v1, also seen under a container path)', () => {
    const v1 = { '/sys/fs/cgroup/cpu,cpuacct/cpu.shares': '1024' };
    const at = (group: string) => fakeIo({ ...v1, '/proc/self/cgroup': `12:memory:/\n5:cpu,cpuacct:${group}\n0::/\n` }).io;
    expect(detectWorkloadPriorityHost(at('/runhq-deploys'), 'linux').current).toBe('deploy');
    expect(detectWorkloadPriorityHost(at('/runhq-workloads'), 'linux').current).toBe('workload');
    expect(detectWorkloadPriorityHost(at('/docker/6a64/runhq-workloads'), 'linux').current).toBe('workload');
    // The server: the root group (or its container's), whatever its niceness.
    expect(detectWorkloadPriorityHost(at('/'), 'linux').current).toBeNull();
    expect(detectWorkloadPriorityHost(at('/docker/6a64'), 'linux').current).toBeNull();
    expect(detectWorkloadPriorityHost(fakeIo({ ...v1, '/proc/self/cgroup': '5:cpu,cpuacct:/\n' }, undefined, 10).io, 'linux').current).toBeNull();
    // Unreadable: treated as the server, as before.
    expect(detectWorkloadPriorityHost(fakeIo(v1).io, 'linux').current).toBeNull();
  });

  it('knows the class it already runs in from the unified group under cgroup v2', () => {
    const { io } = fakeIo({
      '/sys/fs/cgroup/cgroup.controllers': 'cpu memory',
      '/sys/fs/cgroup/cgroup.subtree_control': 'cpu',
      '/proc/self/cgroup': '0::/runhq-deploys\n',
    });
    expect(detectWorkloadPriorityHost(io, 'linux').current).toBe('deploy');
  });

  it('where there are no groups, takes a niceness at least a class\'s as running in the lowest such class', () => {
    const noGroups = (niceness: number) => fakeIo({}, undefined, niceness).io;
    expect(detectWorkloadPriorityHost(noGroups(0), 'darwin').current).toBeNull();
    expect(detectWorkloadPriorityHost(noGroups(PRIORITY_CLASSES.deploy.niceness - 1), 'linux').current).toBeNull();
    expect(detectWorkloadPriorityHost(noGroups(PRIORITY_CLASSES.deploy.niceness), 'linux').current).toBe('deploy');
    expect(detectWorkloadPriorityHost(noGroups(WORKLOAD_NICENESS), 'darwin').current).toBe('workload');
    expect(detectWorkloadPriorityHost(noGroups(19), 'linux').current).toBe('workload');
  });

  it('has no cgroups off Linux, and nothing at all on Windows', () => {
    const { io } = fakeIo({ '/sys/fs/cgroup/cpu,cpuacct/cpu.shares': '1024' });
    expect(detectWorkloadPriorityHost(io, 'darwin')).toEqual({ joinPaths: NO_GROUPS, sh: '/bin/sh', nice: '/usr/bin/nice', current: null });
    expect(detectWorkloadPriorityHost(io, 'win32')).toEqual({ joinPaths: NO_GROUPS, sh: null, nice: null, current: null });
  });
});

describe('workloadLaunch', () => {
  const full: WorkloadPriorityHost = {
    joinPaths: {
      workload: '/sys/fs/cgroup/cpu,cpuacct/runhq-workloads/cgroup.procs',
      deploy: '/sys/fs/cgroup/cpu,cpuacct/runhq-deploys/cgroup.procs',
    },
    sh: '/bin/sh',
    nice: '/usr/bin/nice',
    current: null,
  };
  const { io } = fakeIo({});

  it('joins the group, then execs the niced workload', () => {
    expect(workloadLaunch(full, 'claude', ['--print', 'hi'], '/usr/local/bin:/usr/bin', io)).toEqual({
      command: '/bin/sh',
      args: [
        '-c', 'echo $$ > "$0" 2>/dev/null; exec "$@"',
        full.joinPaths.workload,
        '/usr/bin/nice', '-n', String(WORKLOAD_NICENESS), '/usr/bin/claude', '--print', 'hi',
      ], env: {} });
  });

  it('runs a deploy in the deploy group at the deploy niceness', () => {
    expect(workloadLaunch(full, 'claude', ['x'], '/usr/bin', io, {}, 'deploy')).toEqual({
      command: '/bin/sh',
      args: [
        '-c', 'echo $$ > "$0" 2>/dev/null; exec "$@"',
        full.joinPaths.deploy,
        '/usr/bin/nice', '-n', String(PRIORITY_CLASSES.deploy.niceness), '/usr/bin/claude', 'x',
      ], env: {} });
  });

  it('nices alone where there is no group', () => {
    expect(workloadLaunch({ ...full, joinPaths: NO_GROUPS }, '/usr/bin/claude', ['x'], undefined, io)).toEqual({
      command: '/usr/bin/nice',
      args: ['-n', String(WORKLOAD_NICENESS), '/usr/bin/claude', 'x'], env: {} });
  });

  it('launches a command that cannot be found unwrapped, so spawn still reports ENOENT', () => {
    expect(workloadLaunch(full, 'codex', ['exec'], '/usr/bin', io)).toEqual({ command: 'codex', args: ['exec'], env: {} });
  });

  it('launches unwrapped from inside a class, whichever class is asked for: the child inherits its caller\'s', () => {
    for (const current of ['deploy', 'workload'] as const) {
      for (const priority of ['deploy', 'workload'] as const) {
        expect(workloadLaunch({ ...full, current }, 'claude', ['x'], '/usr/bin', io, {}, priority))
          .toEqual({ command: 'claude', args: ['x'], env: {} });
      }
    }
  });

  it('changes nothing where the host offers neither layer', () => {
    expect(workloadLaunch({ joinPaths: NO_GROUPS, sh: null, nice: null, current: null }, 'claude', ['x'], '/usr/bin', io))
      .toEqual({ command: 'claude', args: ['x'], env: {} });
  });
});

describe.runIf(process.platform === 'linux')('the real wrapper', () => {
  it('runs the workload niced, with its own pid, and still reports its exit status', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workload-'));
    try {
      // A writable stand-in for cgroup.procs: the wrapper must write its pid here.
      const procs = path.join(dir, 'cgroup.procs');
      // Built by hand: detection against the real /sys would create a real
      // cgroup on whatever box runs the tests.
      const bin = (candidates: string[]) => candidates.find((p) => fs.existsSync(p)) ?? null;
      const host: WorkloadPriorityHost = {
        sh: bin(['/bin/sh', '/usr/bin/sh']),
        nice: bin(['/usr/bin/nice', '/bin/nice']),
        joinPaths: NO_GROUPS,
        current: null,
      };
      const launch = workloadLaunch(
        { ...host, joinPaths: { ...NO_GROUPS, workload: host.sh ? procs : null } },
        'sh',
        ['-c', 'echo "$$ $(cut -d" " -f19 /proc/$$/stat)"; exit 7'],
        process.env.PATH,
      );
      const run = spawnSync(launch.command, launch.args, { encoding: 'utf8' });
      expect(run.status).toBe(7);
      const [pid, nice] = run.stdout.trim().split(' ').map(Number);
      // nice(2) adds to the caller's niceness and the kernel caps it at 19 —
      // which a suite run from inside a workload (itself at 10) reaches.
      const MAX_NICENESS = 19;
      expect(nice).toBe(host.nice ? Math.min(WORKLOAD_NICENESS + os.getPriority(), MAX_NICENESS) : os.getPriority());
      if (host.sh) {
        // exec all the way down: the pid that joined is the workload's own.
        expect(Number(fs.readFileSync(procs, 'utf8').trim())).toBe(pid);
        expect(pid).toBe(run.pid);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
