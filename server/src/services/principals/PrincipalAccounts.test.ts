import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { AccountSyncError, JOB_UID_BASE, MEMBER_UID_BASE, PrincipalAccounts, SERVICE_UID, TOOL_UID_BASE, WORK_GROUP_NAME, type AccountCommandRunner, type SystemAccountReader } from './PrincipalAccounts.js';
import { jobPrincipal, memberPrincipal, SERVICE_PRINCIPAL, toolPrincipal } from './Principal.js';

/** A fake /etc: groupadd/useradd record what they were asked; getent answers from that. */
function fakeSystem(opts: { workGroup?: boolean; useraddStatus?: number } = {}) {
  const users = new Map<number, string[]>();
  const groups = new Map<string, number>(opts.workGroup === false ? [] : [[WORK_GROUP_NAME, 1003]]);
  const calls: string[][] = [];
  const runner: AccountCommandRunner = {
    run(command, args) {
      calls.push([command, ...args]);
      if (command === 'groupadd') {
        const name = args[args.length - 1];
        if (groups.has(name)) return { status: 9, stderr: 'exists' };
        groups.set(name, Number(args[args.indexOf('-g') + 1]));
        return { status: 0, stderr: '' };
      }
      if (command === 'useradd') {
        if (opts.useraddStatus) return { status: opts.useraddStatus, stderr: 'useradd: refused' };
        const uid = Number(args[args.indexOf('-u') + 1]);
        if (users.has(uid)) return { status: 9, stderr: 'exists' };
        users.set(uid, args);
        return { status: 0, stderr: '' };
      }
      return { status: 127, stderr: `no ${command}` };
    },
  };
  const reader: SystemAccountReader = {
    gidOfGroup: (name) => groups.get(name) ?? null,
    hasUser: (uid) => users.has(uid),
  };
  return { runner, reader, users, groups, calls };
}

describe('PrincipalAccounts', () => {
  let sqlite: Database.Database;
  beforeEach(() => {
    sqlite = new Database(':memory:');
  });
  const make = (sys = fakeSystem()) => new PrincipalAccounts(sqlite, (a) => `/data/principals/${a.name}`, { runner: sys.runner, reader: sys.reader });

  it('allocates jobs and members from their own ranges, with a private group and a telling name', () => {
    const sys = fakeSystem();
    const accounts = make(sys);
    const j1 = accounts.forPrincipal(jobPrincipal('job_a'));
    const j2 = accounts.forPrincipal(jobPrincipal('job_b'));
    const m1 = accounts.forPrincipal(memberPrincipal('user-1'));
    expect(j1.uid).toBe(JOB_UID_BASE);
    expect(j2.uid).toBe(JOB_UID_BASE + 1);
    expect(m1.uid).toBe(MEMBER_UID_BASE);
    expect(j1.gid).toBe(j1.uid);
    expect(j1.name).toBe(`j${JOB_UID_BASE}`);
    expect(m1.name).toBe(`m${MEMBER_UID_BASE}`);
    expect(accounts.forPrincipal(SERVICE_PRINCIPAL)).toMatchObject({ uid: SERVICE_UID, name: 'runhq-svc' });
  });

  it('gives the same principal the same account forever, and never reuses a uid', () => {
    const accounts = make();
    const first = accounts.forPrincipal(jobPrincipal('job_a'));
    expect(accounts.forPrincipal(jobPrincipal('job_a'))).toEqual(first);
    // A second service over the same database (a restart) sees the same allocation.
    const again = make();
    expect(again.forPrincipal(jobPrincipal('job_a'))).toEqual(first);
    expect(again.forPrincipal(jobPrincipal('job_c')).uid).toBe(JOB_UID_BASE + 1);
    expect(again.byUid(first.uid)?.principal).toEqual(jobPrincipal('job_a'));
  });

  it('writes the passwd and group entries once, with the principal home and NO supplementary group (the launch states groups)', () => {
    const sys = fakeSystem();
    const accounts = make(sys);
    const a = accounts.forPrincipal(jobPrincipal('job_a'));
    const useradd = sys.calls.find((c) => c[0] === 'useradd')!;
    expect(useradd).toEqual(['useradd', '-M', '-u', String(a.uid), '-g', String(a.gid), '-d', `/data/principals/${a.name}`, '-s', '/bin/bash', a.name]);
    expect(sys.calls.find((c) => c[0] === 'groupadd')).toEqual(['groupadd', '-g', String(a.gid), a.name]);
    const before = sys.calls.length;
    accounts.forPrincipal(jobPrincipal('job_a'));
    expect(sys.calls.length).toBe(before); // confirmed once per process
  });

  it('refuses an account whose passwd entry cannot be written: a launch without one must not happen', () => {
    const accounts = make(fakeSystem({ useraddStatus: 1 }));
    expect(() => accounts.forPrincipal(jobPrincipal('job_a'))).toThrow(AccountSyncError);
  });

  it('re-syncs every known account at boot (a dev container forgets /etc between boots)', () => {
    const sys = fakeSystem();
    const accounts = make(sys);
    accounts.forPrincipal(jobPrincipal('job_a'));
    accounts.forPrincipal(memberPrincipal('u'));
    const fresh = fakeSystem();
    const rebooted = new PrincipalAccounts(sqlite, (a) => `/data/principals/${a.name}`, { runner: fresh.runner, reader: fresh.reader });
    expect(rebooted.syncAll()).toEqual({ total: 2, failed: 0 });
    expect([...fresh.users.keys()].sort()).toEqual([MEMBER_UID_BASE, JOB_UID_BASE]);
  });

  it('creates the work group when the image predates it, and reports its gid', () => {
    const sys = fakeSystem({ workGroup: false });
    const accounts = make(sys);
    expect(accounts.workGroupGid()).toBeNull();
    expect(accounts.ensureWorkGroup()).toBe(1003);
    expect(accounts.forPrincipal(toolPrincipal('mcp', 'agent', 'srv')).uid).toBe(TOOL_UID_BASE);
    expect(sys.calls[0]).toEqual(['groupadd', '-g', '1003', WORK_GROUP_NAME]);
  });
});
