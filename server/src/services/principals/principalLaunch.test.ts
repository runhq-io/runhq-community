import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildIsolatedLaunch, isolatedLaunchScript, shellQuote, ROOT_PATH, WORKLOAD_ENV_VAR, type IsolatedLaunchSpec } from './principalLaunch.js';

const tools = { sh: '/bin/sh', setpriv: '/usr/bin/setpriv', unshare: '/usr/bin/unshare', mount: '/bin/mount', nice: '/usr/bin/nice', chown: '/bin/chown', tty: '/usr/bin/tty' };

const spec = (over: Partial<IsolatedLaunchSpec> = {}): IsolatedLaunchSpec => ({
  uid: 200_017,
  gid: 200_017,
  groups: [1003],
  joinCgroups: ['/sys/fs/cgroup/cpu/runhq-workloads/cgroup.procs'],
  tmpDir: '/app/data/coder-homes/agent-1/tmp',
  tools,
  command: '/bin/bash',
  args: ['--login', '-i'],
  niceness: 10,
  env: { HOME: '/app/data/coder-homes/job-1', PATH: '/app/data/coder-homes/job-1/.local/bin:/usr/bin:/bin' },
  ...over,
});

describe('buildIsolatedLaunch', () => {
  it('runs the root-side script with the workload as positional parameters, never re-parsed', () => {
    const launch = buildIsolatedLaunch(spec({ args: ['-c', 'echo "$HOME"; rm -rf /tmp/x y'] }));
    expect(launch.command).toBe('/bin/sh');
    expect(launch.args[0]).toBe('-c');
    expect(launch.args.slice(2)).toEqual(['sh', '/bin/bash', '-c', 'echo "$HOME"; rm -rf /tmp/x y']);
    // The script never contains the workload's text: it is "$@" all the way down.
    expect(launch.args[1]).not.toContain('rm -rf');
    expect(launch.args[1]).toContain('"$@"');
  });

  it('joins the cgroups first, hands the tty over, then becomes the uid with every privilege gone', () => {
    // Without the private-/tmp layer the become-line is top level (with it, it sits inside the unshare'd shell's
    // script — proven end to end by the fake-tools run below).
    const script = isolatedLaunchScript(spec({ joinCgroups: ['/cg/a/cgroup.procs', '/cg/b/cgroup.procs'], tools: { ...tools, unshare: null } }));
    const lines = script.split('\n');
    expect(lines[0]).toBe(`echo $$ > '/cg/a/cgroup.procs' 2>/dev/null`);
    expect(lines[1]).toBe(`echo $$ > '/cg/b/cgroup.procs' 2>/dev/null`);
    expect(lines[2]).toBe(`if [ -t 0 ]; then '/bin/chown' 200017 "$('/usr/bin/tty')" 2>/dev/null; fi`);
    expect(script).toContain(`'/usr/bin/setpriv' --reuid=200017 --regid=200017 --groups=1003 --inh-caps=-all --bounding-set=-all --no-new-privs --`);
    expect(script).toContain('umask 007; exec');
    expect(script).toContain('/usr/bin/nice');
    expect(script).toContain('-n 10 -- "$@"');
    // setpriv is the LAST thing before the workload: nothing after it runs as root.
    expect(script.indexOf('setpriv')).toBeGreaterThan(script.indexOf('cgroup.procs'));
    expect(script.indexOf('setpriv')).toBeGreaterThan(script.indexOf('chown'));
  });

  it('states the supplementary groups exactly: none at all for a principal that must hold none', () => {
    expect(isolatedLaunchScript(spec({ groups: [] }))).toContain('--regid=200017 --clear-groups --inh-caps=-all');
    expect(isolatedLaunchScript(spec({ groups: [1003, 1010] }))).toContain('--groups=1003,1010 --inh-caps=-all');
    expect(isolatedLaunchScript(spec())).not.toContain('--init-groups');
  });

  it('binds a private /tmp in a mount namespace when unshare and mount are there, and skips it cleanly when not', () => {
    const withTmp = isolatedLaunchScript(spec());
    expect(withTmp).toContain(`exec '/usr/bin/unshare' --mount --propagation slave -- '/bin/sh' -c`);
    expect(withTmp).toContain('--bind');
    expect(withTmp).toContain('/app/data/coder-homes/agent-1/tmp');
    const noTmp = isolatedLaunchScript(spec({ tools: { ...tools, unshare: null } }));
    expect(noTmp).not.toContain('unshare');
    expect(noTmp).not.toContain('mount');
    expect(noTmp).toContain(`exec '/usr/bin/setpriv'`);
    const noMount = isolatedLaunchScript(spec({ tools: { ...tools, mount: null } }));
    expect(noMount).not.toContain('unshare');
  });

  it('leaves out nice and chown when the host lacks them, never setpriv', () => {
    const script = isolatedLaunchScript(spec({ tools: { ...tools, nice: null, chown: null } }));
    expect(script).not.toContain('nice');
    expect(script).not.toContain('chown');
    expect(script).toContain('setpriv');
  });

  it('quotes a word for sh', () => {
    expect(shellQuote(`/a b/it's`)).toBe(`'/a b/it'\\''s'`);
  });

  it('runs end to end through fake tools: every layer sees its arguments intact, quotes and spaces included', () => {
    // Fake setpriv/unshare/nice skip their own flags and exec the rest; fake mount logs what it was asked.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-tools-'));
    const log = path.join(dir, 'mount.log');
    const fake = (name: string, body: string): string => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
      return p;
    };
    const skipToDashDash = 'while [ "$1" != "--" ]; do shift; done; shift; exec "$@"';
    const fakeTools = {
      sh: '/bin/sh',
      setpriv: fake('setpriv', `echo "setpriv:$1:$2" >> ${shellQuote(log)}; ${skipToDashDash}`),
      unshare: fake('unshare', skipToDashDash),
      mount: fake('mount', `printf 'mount %s|%s|%s\\n' "$1" "$2" "$3" >> ${shellQuote(log)}`),
      nice: fake('nice', 'shift 3; exec "$@"'),
      chown: null,
      tty: null,
    };
    const cg = path.join(dir, 'cgroup.procs');
    const launch = buildIsolatedLaunch(spec({
      tools: fakeTools,
      tmpDir: path.join(dir, `it's tmp`),
      joinCgroups: [cg],
      command: '/bin/sh',
      args: ['-c', 'printf "arg=%s|home=%s|umask=%s" "$1" "$HOME" "$(umask)"', 'sh', `a b'c`],
      env: { PATH: '/usr/bin:/bin', HOME: '/h' },
    }));
    const res = spawnSync(launch.command, launch.args, { env: launch.env, encoding: 'utf8' });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toBe(`arg=a b'c|home=/h|umask=0007`);
    expect(fs.readFileSync(cg, 'utf8').trim()).toMatch(/^\d+$/);
    expect(fs.readFileSync(log, 'utf8')).toBe(`mount --bind|${path.join(dir, `it's tmp`)}|/tmp\nsetpriv:--reuid=200017:--regid=200017\n`);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is accepted by a real POSIX sh (parses) in every shape', () => {
    for (const over of [{}, { tools: { ...tools, unshare: null } }, { tools: { ...tools, nice: null, chown: null } }, { joinCgroups: [] }]) {
      const script = isolatedLaunchScript(spec(over as Partial<IsolatedLaunchSpec>));
      const res = spawnSync('/bin/sh', ['-n', '-c', script]);
      expect(res.status, script).toBe(0);
    }
  });

  it('spawns the root part with a fixed PATH and nothing of the workload’s environment but opaque carriers', () => {
    const launch = buildIsolatedLaunch(spec({ env: { LD_PRELOAD: '/home/x/evil.so', PATH: '/home/x/.local/bin:/usr/bin', SECRET: "it's" } }));
    expect(Object.keys(launch.env).sort()).toEqual(['PATH', `${WORKLOAD_ENV_VAR}_0`]);
    expect(launch.env.PATH).toBe(ROOT_PATH);
    // The values ride in the carrier only, never in an argv (world-readable /proc/<pid>/cmdline without hidepid).
    expect(launch.args.join('\n')).not.toContain('evil.so');
    expect(launch.args.join('\n')).not.toContain("it'");
  });

  it('names every tool of the root part by an absolute path, and refuses one that is not', () => {
    expect(() => buildIsolatedLaunch(spec({ tools: { ...tools, tty: 'tty' } }))).toThrow(/absolute/);
    expect(() => buildIsolatedLaunch(spec({ tools: { ...tools, chown: 'chown' } }))).toThrow(/absolute/);
  });

  it('splits a large environment over carriers the kernel accepts, and leaves out names no shell can export', () => {
    const big = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`V${i}`, 'x'.repeat(40_000)]));
    const launch = buildIsolatedLaunch(spec({ env: { ...big, 'not-portable': '1', [`${WORKLOAD_ENV_VAR}_9`]: 'x' } }));
    const carriers = Object.keys(launch.env).filter((k) => k.startsWith(WORKLOAD_ENV_VAR));
    expect(carriers.length).toBeGreaterThan(1);
    for (const c of carriers) expect(Buffer.byteLength(launch.env[c])).toBeLessThan(128 * 1024);
    expect(launch.skippedEnv.sort()).toEqual([`${WORKLOAD_ENV_VAR}_9`, 'not-portable']);
    expect(() => buildIsolatedLaunch(spec({ env: { HUGE: 'x'.repeat(130 * 1024) } }))).toThrow(/too large/);
  });

  it('end to end: the root part sees only the fixed environment; the workload gets exactly its own', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-tools-env-'));
    const log = path.join(dir, 'root-env.log');
    // A fake setpriv records the environment it (a root process) was started with, then drops nothing and execs on.
    const setpriv = path.join(dir, 'setpriv');
    fs.writeFileSync(setpriv, `#!/bin/sh\n/usr/bin/env > ${shellQuote(log)}\nwhile [ "$1" != "--" ]; do shift; done; shift; exec "$@"\n`, { mode: 0o755 });
    const big = 'y'.repeat(100_000);
    const env = { PATH: '/nowhere:/usr/bin:/bin', MARK: "a b'c\n$(id)", BIG: big, BIG2: big, HOME: '/h' };
    const launch = buildIsolatedLaunch(spec({
      tools: { sh: '/bin/sh', setpriv, unshare: null, mount: null, nice: null, chown: null, tty: null },
      joinCgroups: [],
      command: '/bin/sh',
      args: ['-c', '/usr/bin/env'],
      env,
    }));
    const res = spawnSync(launch.command, launch.args, { env: launch.env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    expect(res.status, res.stderr).toBe(0);
    const rootEnv = fs.readFileSync(log, 'utf8');
    expect(rootEnv).toContain(`PATH=${ROOT_PATH}\n`);
    expect(rootEnv).not.toMatch(/^MARK=|^HOME=|^BIG=/m);
    expect(res.stdout).toContain(`MARK=a b'c\n$(id)\n`);
    expect(res.stdout).toContain('PATH=/nowhere:/usr/bin:/bin\n');
    expect(res.stdout).toContain(`BIG=${big}\n`);
    expect(res.stdout).toContain(`BIG2=${big}\n`);
    expect(res.stdout).not.toContain(WORKLOAD_ENV_VAR);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
