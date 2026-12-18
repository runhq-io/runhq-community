import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { IsolationLaunchError, IsolationPolicy, SWITCH_OFF_REASON } from './IsolationPolicy.js';
import { PrincipalAccounts } from './PrincipalAccounts.js';
import type { IsolationHost } from './isolationHost.js';
import { asWorkload } from '../workloadPriority.js';
import { jobPrincipal } from './Principal.js';
import { currentIsolation } from './isolationRegistry.js';

const blockedHost: IsolationHost = { root: false, sh: '/bin/sh', setpriv: null, unshare: null, mount: null, nice: null, chown: null, tty: null, privateTmp: false, blocker: 'setpriv (util-linux) is not installed on this host' };

const live: IsolationPolicy[] = [];
const dataDirs: string[] = [];

function makePolicy(opts: { enabled: boolean; host?: IsolationHost }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'isolation-'));
  dataDirs.push(dataDir);
  const sqlite = new Database(':memory:');
  const accounts = new PrincipalAccounts(sqlite, (a) => path.join(dataDir, 'principals', a.name), {
    runner: { run: () => ({ status: 0, stderr: '' }) },
    reader: { gidOfGroup: () => 1003, hasUser: () => true },
  });
  let enabled = opts.enabled;
  const policy = new IsolationPolicy({
    dataDir,
    ownerHome: path.join(dataDir, 'home'),
    enabled: () => enabled,
    accounts,
    isPrivateJob: () => false,
    requestHandler: () => undefined,
    toolDirs: () => [],
    socketRoot: path.join(dataDir, 'run'),
    host: opts.host ?? blockedHost,
    systemEffects: false,
    log: () => undefined,
  });
  live.push(policy);
  return { policy, dataDir, setEnabled: (v: boolean) => { enabled = v; } };
}

afterEach(async () => {
  for (const p of live.splice(0)) await p.close();
  for (const d of dataDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  expect(currentIsolation()).toBeNull();
});

describe('IsolationPolicy: the switch', () => {
  it('off: asWorkload launches exactly as before (no wrapper, the caller’s env) and the report names the switch', () => {
    const { policy, dataDir } = makePolicy({ enabled: false });
    const env = { PATH: '/usr/bin:/bin', RUNHQ_JOB_ID: 'job_1', SERVER_TOKEN: 'keep-for-off' };
    const launch = asWorkload('/bin/echo', ['hi'], env);
    // Unisolated: the command may be niced/grouped by the host, but never setpriv'd, and the env is untouched.
    expect(launch.args.join(' ')).not.toContain('setpriv');
    expect(launch.env).toEqual(env);
    expect(policy.active()).toBe(false);
    expect(policy.currentReport()).toMatchObject({ enabled: false, available: false, reason: SWITCH_OFF_REASON });
    expect(policy.browserJobsAvailable()).toEqual({ available: false, reason: SWITCH_OFF_REASON });
    expect(fs.existsSync(path.join(dataDir, '.isolate-jobs'))).toBe(false);
  });

  it('on, on a host that cannot isolate: never a root launch — the launch is refused and the report says why', () => {
    const { policy, dataDir } = makePolicy({ enabled: true });
    expect(policy.active()).toBe(true);
    expect(() => asWorkload('/bin/echo', ['hi'], { RUNHQ_JOB_ID: 'job_1' })).toThrow(IsolationLaunchError);
    expect(() => policy.launch({ command: '/bin/echo', args: [], env: {}, principal: jobPrincipal('job_1') })).toThrow(/setpriv/);
    expect(policy.currentReport()).toMatchObject({ enabled: false, available: false });
    expect(policy.currentReport().reason).toContain('setpriv');
    expect(fs.existsSync(path.join(dataDir, '.isolate-jobs'))).toBe(true);
  });

  it('flipping the switch off again returns launches to the plain path and removes the marker', () => {
    const { policy, dataDir, setEnabled } = makePolicy({ enabled: true });
    expect(policy.active()).toBe(true);
    setEnabled(false);
    expect(policy.active()).toBe(false);
    expect(fs.existsSync(path.join(dataDir, '.isolate-jobs'))).toBe(false);
    const launch = asWorkload('/bin/echo', ['hi'], { RUNHQ_JOB_ID: 'job_1' });
    expect(launch.args.join(' ')).not.toContain('setpriv');
  });

  it('names homes and sockets per principal: one home per JOB (never shared), a member’s and the service’s own', () => {
    const { policy, dataDir } = makePolicy({ enabled: false });
    // Keyed by the job id alone — two jobs that share a channel or agent must never share a HOME.
    expect(policy.homeFor(jobPrincipal('job_1'))).toBe(path.join(dataDir, 'coder-homes', 'job-job_1'));
    expect(policy.homeFor(jobPrincipal('job_2'))).toBe(path.join(dataDir, 'coder-homes', 'job-job_2'));
    expect(policy.homeFor({ kind: 'member', id: 'u1' })).toBe(path.join(dataDir, 'principals', 'member-u1'));
    expect(policy.homeFor({ kind: 'service' })).toBe(path.join(dataDir, 'principals', 'service'));
    expect(policy.socketPathFor(jobPrincipal('job_1'))).toBe(path.join(dataDir, 'run', 'jobs', 'job_1', 'api.sock'));
  });
});
