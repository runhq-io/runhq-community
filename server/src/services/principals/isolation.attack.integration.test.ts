/**
 * The attacks job isolation is built against, run for real: two principals launched through the policy exactly as
 * jobs are, job B trying to reach job A's environment, processes, files, socket and tokens — and both of them still
 * editing and committing the same checkout. Root on Linux with setpriv only (this is what a workspace machine is);
 * skipped anywhere else.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { IsolationPolicy } from './IsolationPolicy.js';
import { PrincipalAccounts, WORK_GROUP_NAME, type AccountCommandRunner, type SystemAccountReader } from './PrincipalAccounts.js';
import { detectIsolationHost } from './isolationHost.js';
import type { Principal } from './Principal.js';
import { asWorkload } from '../workloadPriority.js';
import { acquireMachineLock, createJobSocketProbe, jobProbePath } from './isolationFixture.js';

const host = detectIsolationHost();
const canRun = process.platform === 'linux' && process.geteuid?.() === 0 && !host.blocker && spawnSync('which', ['useradd']).status === 0;

/** Real accounts, but in a throwaway uid range so this test never collides with a workspace's. */
const TEST_BASE = 290_000;
const createdUsers: string[] = [];
function testAccounts(sqlite: Database.Database, homes: string): PrincipalAccounts {
  const runner: AccountCommandRunner = {
    run(command, args) {
      const res = spawnSync(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      if (command === 'useradd' && res.status === 0) createdUsers.push(args[args.length - 1]);
      return { status: res.status ?? 1, stderr: res.stderr?.toString() ?? '' };
    },
  };
  const reader: SystemAccountReader = {
    gidOfGroup: (name) => {
      const r = spawnSync('getent', ['group', name], { stdio: ['ignore', 'pipe', 'ignore'] });
      return r.status === 0 ? Number(r.stdout.toString().split(':')[2]) : null;
    },
    hasUser: (uid) => spawnSync('getent', ['passwd', String(uid)], { stdio: 'ignore' }).status === 0,
  };
  const accounts = new PrincipalAccounts(sqlite, (a) => path.join(homes, a.name), { runner, reader });
  // Seed the allocator past the production ranges.
  sqlite.prepare("INSERT INTO os_accounts (principal, kind, uid, gid, name, created_at) VALUES ('job:__seed__', 'job', ?, ?, 'jseed', 0)").run(TEST_BASE, TEST_BASE);
  return accounts;
}

interface Run { status: number | null; stdout: string; stderr: string }
async function runAs(policy: IsolationPolicy, principal: Principal, script: string, extra: { cwd?: string; env?: Record<string, string> } = {}): Promise<Run> {
  const launch = asWorkload('/bin/sh', ['-c', script], { PATH: '/usr/local/bin:/usr/bin:/bin', ...(extra.env ?? {}) }, { principal, cwd: extra.cwd });
  return new Promise((resolve) => {
    const child = spawn(launch.command, launch.args, { env: launch.env, cwd: extra.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

describe.runIf(canRun)('isolated jobs: the attacks it is built against', () => {
  let dataDir: string;
  let policy: IsolationPolicy;
  let sqlite: Database.Database;
  const A = { kind: 'job', id: 'job_A_private' } as const;
  const B = { kind: 'job', id: 'job_B_attacker' } as const;
  let victim: ReturnType<typeof spawn> | null = null;
  let tcp: http.Server | null = null;
  let tcpPort = 0;
  let repo: string;
  const { handler, seenOnSocket } = createJobSocketProbe();
  let ownerHome: string;

  // The isolation needs the kernel to refuse links to other users' files (shared trees are re-grouped by root): the
  // machine's own setting is restored afterwards.
  const knobs = ['protected_hardlinks', 'protected_symlinks'].map((k) => `/proc/sys/fs/${k}`);
  const knobsBefore = new Map<string, string>();

  // hidepid is a required self-check probe (a job's /proc/<pid>/cmdline must not be other uids' to read); set it for
  // the self-check assertion below and restore it after.
  let hidepidWasOff = false;
  // The shared work group, removed again afterwards when this run made it (activation groupadds it).
  let workGroupExisted = true;
  // Exclusive machine access: this file and isolation.escape both toggle machine-wide kernel knobs; the lock keeps
  // them from running at once and restoring each other's values (vitest runs files in parallel worker processes).
  let releaseLock: (() => void) | null = null;

  beforeAll(async () => {
    releaseLock = await acquireMachineLock();
    workGroupExisted = spawnSync('getent', ['group', WORK_GROUP_NAME], { stdio: 'ignore' }).status === 0;
    for (const k of knobs) {
      knobsBefore.set(k, fs.readFileSync(k, 'utf8').trim());
      fs.writeFileSync(k, '1');
    }
    hidepidWasOff = !fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').some((l) => l.split(' ')[4] === '/proc' && l.includes(' - proc ') && /hidepid=(invisible|2)/.test(l));
    if (hidepidWasOff) spawnSync('mount', ['-o', 'remount,hidepid=invisible', '/proc']);
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'isolation-attack-'));
    fs.chmodSync(dataDir, 0o755); // as /app/data is today, before the policy tightens it
    ownerHome = path.join(dataDir, 'home');
    fs.mkdirSync(ownerHome, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'remote-browser.key'), 'KEYMATERIAL', { mode: 0o600 });
    fs.writeFileSync(path.join(dataDir, 'server.db'), 'SQLite format 3\0', { mode: 0o644 });
    fs.writeFileSync(path.join(dataDir, '.runhq-cred-token'), 'gitsecret', { mode: 0o600 });
    fs.mkdirSync(path.join(dataDir, 'terminal-scrollback', A.id), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'terminal-scrollback', A.id, 'scrollback.log'), 'A typed a password here');
    sqlite = new Database(':memory:');
    const accounts = testAccounts(sqlite, path.join(dataDir, 'principals'));

    // The shared project: a git repo the owner (root) made, as every project is today.
    repo = path.join(ownerHome, 'shared-project');
    fs.mkdirSync(repo, { recursive: true });
    // Where worktrees live (WorktreeManager: `~/worktrees`); the policy shares the root itself at activation.
    fs.mkdirSync(path.join(ownerHome, 'worktrees'), { recursive: true });
    const git = (args: string[], cwd = repo, env: Record<string, string> = {}) =>
      execFileSync('git', args, { cwd, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: ownerHome, GIT_AUTHOR_NAME: 'r', GIT_AUTHOR_EMAIL: 'r@t', GIT_COMMITTER_NAME: 'r', GIT_COMMITTER_EMAIL: 'r@t', ...env }, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    git(['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'init']);

    // The API on TCP and on the principals' sockets, as server.ts wires it.
    tcp = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => tcp!.listen(0, '127.0.0.1', () => r()));
    tcpPort = (tcp.address() as { port: number }).port;

    policy = new IsolationPolicy({
      dataDir,
      ownerHome,
      enabled: () => true,
      accounts,
      isPrivateJob: () => false,
      requestHandler: handler,
      toolDirs: () => [],
      socketRoot: path.join(dataDir, 'run'),
      systemEffects: false,
      log: () => undefined,
    });
    expect(policy.active()).toBe(true);

    // Job A: a private job, alive with its token in its environment.
    const launchA = asWorkload('/bin/sh', ['-c', 'exec sleep 120'], {
      PATH: '/usr/bin:/bin', RUNHQ_JOB_ID: A.id, RUNHQ_READY_TOKEN: `ready-${A.id}`, SERVER_TOKEN: 'must-not-leak',
    }, { principal: A, cwd: repo });
    expect(launchA.env.SERVER_TOKEN).toBeUndefined();
    victim = spawn(launchA.command, launchA.args, { env: launchA.env, stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 300));
    // Both sockets listening before B tries them.
    await policy.sockets.ensure(A);
    await policy.sockets.ensure(B);
  }, 60_000);

  afterAll(async () => {
    victim?.kill('SIGKILL');
    await policy?.close();
    await new Promise<void>((r) => tcp?.close(() => r()) ?? r());
    for (const u of createdUsers) spawnSync('userdel', [u], { stdio: 'ignore' });
    for (const u of createdUsers) spawnSync('groupdel', [u], { stdio: 'ignore' });
    if (!workGroupExisted) spawnSync('groupdel', [WORK_GROUP_NAME], { stdio: 'ignore' });
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
    for (const [k, v] of knobsBefore) fs.writeFileSync(k, v);
    if (hidepidWasOff) spawnSync('mount', ['-o', 'remount,hidepid=0', '/proc']);
    releaseLock?.();
  });

  it('B is not root, holds no capability, cannot gain any, and is a different uid from A', async () => {
    const b = await runAs(policy, B, 'id -u; grep -E "^(CapEff|CapBnd|NoNewPrivs):" /proc/self/status | tr -s "\\t " " "');
    const a = await runAs(policy, A, 'id -u');
    expect(b.status, b.stderr).toBe(0);
    expect(Number(b.stdout.split('\n')[0])).toBeGreaterThanOrEqual(TEST_BASE);
    expect(b.stdout).toContain('CapEff: 0000000000000000');
    expect(b.stdout).toContain('CapBnd: 0000000000000000');
    expect(b.stdout).toContain('NoNewPrivs: 1');
    expect(a.stdout.trim()).not.toBe(b.stdout.split('\n')[0]);
    const su = await runAs(policy, B, `${host.setpriv} --reuid=0 true 2>&1; echo "rc=$?"`);
    expect(su.stdout).toMatch(/rc=[1-9]/);
  });

  it('B cannot read A’s environment (its tokens), nor the server’s, nor ptrace or signal A', async () => {
    const pid = victim!.pid!;
    // The host (root) sees the tokens in A's environment; that is what B is after.
    const envOfA = fs.readFileSync(`/proc/${pid}/environ`).toString();
    expect(envOfA).toContain(`RUNHQ_READY_TOKEN=ready-${A.id}`);
    const b = await runAs(policy, B, [
      `cat /proc/${pid}/environ >/dev/null 2>&1 && echo environ=READ || echo environ=denied`,
      `kill -0 ${pid} 2>/dev/null && echo kill=OK || echo kill=denied`,
      `cat /proc/${process.pid}/environ >/dev/null 2>&1 && echo server=READ || echo server=denied`,
      `grep -rl "RUNHQ_READY_TOKEN" /proc/*/environ 2>/dev/null | wc -l`,
      `python3 -c 'import ctypes,sys; l=ctypes.CDLL(None,use_errno=True); r=l.ptrace(16,${pid},0,0); print("ptrace=" + ("ATTACHED" if r==0 else "denied"))' 2>/dev/null || echo ptrace=denied`,
    ].join('\n'));
    expect(b.stdout).toContain('environ=denied');
    expect(b.stdout).toContain('kill=denied');
    expect(b.stdout).toContain('server=denied');
    expect(b.stdout).toContain('ptrace=denied');
    // No process visible to B carries a job token (A's and the server's are out of reach; hidepid may hide them outright).
    expect(b.stdout.split('\n').find((l) => /^\d+$/.test(l.trim()))?.trim()).toBe('0');
  });

  it('B cannot read the workspace’s secrets, the database, A’s scrollback or A’s home', async () => {
    const b = await runAs(policy, B, [
      `for f in remote-browser.key server.db .runhq-cred-token; do cat ${dataDir}/$f >/dev/null 2>&1 && echo "$f=READ" || echo "$f=denied"; done`,
      `ls ${dataDir}/terminal-scrollback >/dev/null 2>&1 && echo scrollback=LISTED || echo scrollback=denied`,
      `cat ${dataDir}/terminal-scrollback/${A.id}/scrollback.log >/dev/null 2>&1 && echo alog=READ || echo alog=denied`,
      `ls ${policy.homeFor(A)} >/dev/null 2>&1 && echo ahome=LISTED || echo ahome=denied`,
      `ls ${dataDir}/home >/dev/null 2>&1 && echo ownerhome=LISTED || echo ownerhome=denied`,
    ].join('\n'));
    expect(b.stdout).toContain('remote-browser.key=denied');
    expect(b.stdout).toContain('server.db=denied');
    expect(b.stdout).toContain('.runhq-cred-token=denied');
    expect(b.stdout).toContain('scrollback=denied');
    expect(b.stdout).toContain('alog=denied');
    expect(b.stdout).toContain('ahome=denied');
    expect(b.stdout).toContain('ownerhome=denied');
  });

  it('A’s real tokens are useless to B: refused over TCP and over B’s own socket; A’s socket is unenterable; A itself is served', async () => {
    const headers = `-H "Content-Type: application/json" -H "X-RunHQ-Job-Token: ready-${A.id}"`;
    const url = jobProbePath(A.id);
    const b = await runAs(policy, B, [
      `echo "tcp=$(curl -s -o /dev/null -w '%{http_code}' -X POST ${headers} -d '{}' http://127.0.0.1:${tcpPort}${url})"`,
      `echo "bsock=$(curl -s -o /dev/null -w '%{http_code}' -X POST --unix-socket "$RUNHQ_API_SOCKET" ${headers} -d '{}' http://runhq${url})"`,
      `curl -s -o /dev/null --unix-socket ${policy.socketPathFor(A)} http://runhq${url} 2>/dev/null && echo asock=CONNECTED || echo asock=denied`,
      `ls ${path.dirname(policy.socketPathFor(A))} >/dev/null 2>&1 && echo asockdir=LISTED || echo asockdir=denied`,
    ].join('\n'));
    expect(b.stdout).toContain('tcp=403');
    expect(b.stdout).toContain('bsock=403');
    expect(b.stdout).toContain('asock=denied');
    expect(b.stdout).toContain('asockdir=denied');
    const a = await runAs(policy, A, `curl -s -X POST --unix-socket "$RUNHQ_API_SOCKET" ${headers} -d '{}' http://runhq${url}`);
    expect(a.stdout).toContain(`"jobId":"${A.id}"`);
    expect(seenOnSocket).toContain(A.id);
  });

  it('A’s files in /tmp and in its own TMPDIR are not B’s to read', async () => {
    const a = await runAs(policy, A, 'echo secret > "$TMPDIR/shot.png"; echo "$TMPDIR/shot.png"; f=/tmp/a-left-this-$$; echo secret > "$f"; echo "$f"');
    const [aTmpFile, aSharedTmpFile] = a.stdout.trim().split('\n');
    const b = await runAs(policy, B, `cat "${aTmpFile}" >/dev/null 2>&1 && echo tmpdir=READ || echo tmpdir=denied; cat "${aSharedTmpFile}" >/dev/null 2>&1 && echo shared=READ || echo shared=denied; [ -d /tmp ] && echo tmp=present`);
    expect(b.stdout).toContain('tmpdir=denied');
    expect(b.stdout).toContain('shared=denied'); // umask 007 (and a private /tmp where the host has it)
    expect(b.stdout).toContain('tmp=present');
  });

  it('collaboration holds: A and B edit and commit the same checkout, and a worktree B adds is A’s to write', async () => {
    const gitEnv = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '*', GIT_CONFIG_KEY_1: 'core.sharedRepository', GIT_CONFIG_VALUE_1: 'group' };
    const author = (who: string) => `GIT_AUTHOR_NAME=${who} GIT_AUTHOR_EMAIL=${who}@t GIT_COMMITTER_NAME=${who} GIT_COMMITTER_EMAIL=${who}@t`;
    const a = await runAs(policy, A, `cd ${repo} && echo "from A" >> README.md && mkdir -p src && echo "x" > src/a.js && git add -A && ${author('A')} git commit -q -m "A" && echo a=committed`, { cwd: repo, env: gitEnv });
    expect(a.stdout, a.stderr).toContain('a=committed');
    const b = await runAs(policy, B, `cd ${repo} && echo "from B" >> README.md && echo "y" > src/a.js && git add -A && ${author('B')} git commit -q -m "B" && git log --format=%an | tr '\\n' ' ' && git status --porcelain | wc -l && git worktree add -q ${path.join(ownerHome, 'worktrees', 'wt-by-B')} -b wt-b && echo b=worktree`, { cwd: repo, env: gitEnv });
    expect(b.stdout, b.stderr).toContain('B A r');
    expect(b.stdout).toContain('b=worktree');
    const a2 = await runAs(policy, A, `cd ${path.join(ownerHome, 'worktrees', 'wt-by-B')} && echo z > z.txt && git add z.txt && ${author('A')} git commit -q -m "A in B's worktree" && echo a2=committed`, { cwd: path.join(ownerHome, 'worktrees', 'wt-by-B'), env: gitEnv });
    expect(a2.stdout, a2.stderr).toContain('a2=committed');
  });

  it('the self-check on this machine proves at least the uid level', async () => {
    const report = await policy.runSelfCheck();
    expect(report.probes.filter((p) => p.required && !p.ok).map((p) => `${p.name} ${p.detail ?? ''}`)).toEqual([]);
    expect(report.available).toBe(true);
    expect(['uid', 'uid+tmp', 'uid+tmp+hidepid']).toContain(report.level);
  }, 30_000);
});
