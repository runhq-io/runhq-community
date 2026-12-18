/**
 * The root integration fixture of the isolation attack tests (isolation.*.integration.test.ts): a throwaway data dir
 * with the workspace's secrets, a shared git project, an API on TCP and on principal sockets, and an
 * {@link IsolationPolicy} launching real principals with real uids. Root on Linux with setpriv only — what a
 * workspace machine is; `canRunIsolationFixture` says whether this host is one.
 *
 * It changes the live machine only in ways it undoes: accounts in a throwaway uid range (deleted afterwards), the
 * kernel knobs isolation requires (`fs.protected_*`, `/proc` hidepid — the machine's own values are restored), and
 * the shared work group when the machine has none (deleted again).
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { Hono } from 'hono';
import { IsolationPolicy, type IsolationPolicyDeps } from './IsolationPolicy.js';
import { PrincipalAccounts, WORK_GROUP_NAME, type AccountCommandRunner, type SystemAccountReader } from './PrincipalAccounts.js';
import { detectIsolationHost } from './isolationHost.js';
import { jobPrincipal, type Principal } from './Principal.js';
import { PrincipalSockets, socketPrincipalOf } from './PrincipalSockets.js';
import type { Variables } from '../../http/routes/deps.js';
import { asWorkload } from '../workloadPriority.js';
import { BootTaint } from './bootTaint.js';
import { setUnisolatedRecorder } from './isolationRegistry.js';
import { mkdirWithMode } from './dataDirModes.js';

export const fixtureHost = detectIsolationHost();
export const canRunIsolationFixture =
  process.platform === 'linux' && process.geteuid?.() === 0 && !fixtureHost.blocker && spawnSync('which', ['useradd']).status === 0;

/** Real accounts, but in a throwaway uid range so a test never collides with a workspace's. */
export const FIXTURE_UID_BASE = 290_000;

export interface Run { status: number | null; stdout: string; stderr: string }

export interface IsolationFixture {
  dataDir: string;
  ownerHome: string;
  /** The jobs-only gitconfig (GIT_CONFIG_SYSTEM): outside the data dir, as /etc/runhq/gitconfig is in production. */
  gitConfigPath: string;
  /** A git project the owner (root) made, as every project is. */
  repo: string;
  /**
   * The project's reviewed upstream (what GitHub is in production): a root-only bare repo no job can reach, which the
   * policy's `privateBase` names. A private job's tree is seeded from it, never from `repo`'s refs.
   */
  upstream: string;
  sqlite: Database.Database;
  accounts: PrincipalAccounts;
  policy: IsolationPolicy;
  tcpPort: number;
  seenOnSocket: string[];
  /** Jobs that are private browser jobs (the policy's `isPrivateJob`). */
  privateJobs: Set<string>;
  /** Pids the fixture's policy treats as its own job workloads (the census candidates). */
  trackedWorkloadPids: number[];
  /** Pids the root census judges (rootCensus.ts): only what a test made, never the machine's own processes. */
  rootCensusPids: number[];
  /** The fixture's boot-taint record (a temp dir, not /run/runhq-isolation); also the unisolated-launch recorder. */
  bootTaint: BootTaint;
  /** Run `sh -c script` as a principal through `asWorkload`, exactly as a job's process is launched. */
  runAs(principal: Principal, script: string, extra?: { cwd?: string; env?: Record<string, string> }): Promise<Run>;
  /** Run a command as root in the fixture's git identity (what the owner does by hand). */
  git(args: string[], cwd?: string): string;
  /** A second policy over the same accounts (its own sockets), for what a differently-wired server would do. */
  makePolicy(over: Partial<IsolationPolicyDeps>): IsolationPolicy;
  close(): Promise<void>;
}

const KNOBS = ['/proc/sys/fs/protected_hardlinks', '/proc/sys/fs/protected_symlinks'];

/** The `hidepid` option of the /proc mount the server sees, or null when it has none. */
export function hidepidOf(): string | null {
  const line = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n').find((l) => l.split(' ')[4] === '/proc' && l.includes(' - proc '));
  const m = /hidepid=([^,\s]+)/.exec(line ?? '');
  return m ? m[1] : null;
}

/**
 * One fixture at a time on the machine (vitest runs test files in parallel workers): the kernel knobs are saved and
 * restored around a fixture, and two overlapping fixtures would restore each other's values. A lock file holding the
 * owner's pid; a dead owner's lock is taken over.
 */
const LOCK = path.join(os.tmpdir(), 'runhq-isolation-fixture.lock');
export async function acquireMachineLock(): Promise<() => void> {
  for (;;) {
    try {
      fs.writeFileSync(LOCK, String(process.pid), { flag: 'wx' });
      return () => fs.rmSync(LOCK, { force: true });
    } catch {
      const owner = Number(fs.readFileSync(LOCK, 'utf8').trim());
      let alive = false;
      try {
        process.kill(owner, 0);
        alive = true;
      } catch {
        alive = false;
      }
      if (!alive) fs.rmSync(LOCK, { force: true });
      else await new Promise((r) => setTimeout(r, 200));
    }
  }
}

/** The path of the probe {@link createJobSocketProbe} serves for a job. */
export const jobProbePath = (jobId: string): string => `/api/jobs/${jobId}/probe`;

/**
 * The API a job reaches, reduced to the gate every job-only route puts first (what the job-owned routes of the server
 * do): the request must come over the job's own principal socket, and carry the job's ready token
 * (`ready-<jobId>` here). It answers `{ jobId }` when both hold and 403 otherwise, and records which job principal
 * each socket request came from. The same handler serves TCP and the policy's sockets, as server.ts does.
 */
export function createJobSocketProbe(): { handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>; seenOnSocket: string[] } {
  const seenOnSocket: string[] = [];
  const api = new Hono<{ Variables: Variables }>();
  api.post('/api/jobs/:id/probe', (c) => {
    const jobId = c.req.param('id');
    const incoming = (c.env as { incoming?: http.IncomingMessage }).incoming;
    if (!PrincipalSockets.isOwn(incoming, jobPrincipal(jobId))) return c.json({ success: false }, 403);
    if (c.req.header('X-RunHQ-Job-Token') !== `ready-${jobId}`) return c.json({ success: false }, 403);
    return c.json({ success: true, data: { jobId } });
  });
  const handler = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const p = socketPrincipalOf(req);
    if (p && p.kind === 'job') seenOnSocket.push(p.id);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const response = await api.fetch(new Request(`http://runhq${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body: req.method === 'POST' ? Buffer.concat(chunks) : undefined }), { incoming: req });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  };
  return { handler, seenOnSocket };
}

export async function createIsolationFixture(opts: { hidepid?: boolean; over?: Partial<IsolationPolicyDeps> } = {}): Promise<IsolationFixture> {
  const releaseLock = await acquireMachineLock();
  const createdUsers: string[] = [];
  const knobsBefore = new Map<string, string>();
  for (const k of KNOBS) {
    knobsBefore.set(k, fs.readFileSync(k, 'utf8').trim());
    fs.writeFileSync(k, '1');
  }
  const hidepidBefore = hidepidOf();
  if (opts.hidepid !== false && hidepidBefore === null) {
    execFileSync('mount', ['-o', 'remount,hidepid=invisible', '/proc']);
  }
  const workGroupExisted = spawnSync('getent', ['group', WORK_GROUP_NAME], { stdio: 'ignore' }).status === 0;

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'isolation-attack-'));
  fs.chmodSync(dataDir, 0o755); // as /app/data is before the policy tightens it
  // The socket root lives OUTSIDE the data dir (like production's /run/runhq), so tightenDataDir never closes it.
  const socketBase = fs.mkdtempSync(path.join(os.tmpdir(), 'isolation-run-'));
  fs.chmodSync(socketBase, 0o711); // /run is world-traversable in production; mkdtemp makes it 0700
  const ownerHome = path.join(dataDir, 'home');
  const gitConfigPath = path.join(socketBase, 'etc-runhq-gitconfig');
  // The fixture's own modes are stated, never left to the umask: a run from a coder's shell (umask 007) would
  // otherwise make these 0770/0640 — not the machine the tests describe.
  mkdirWithMode(ownerHome, 0o755);
  fs.writeFileSync(path.join(dataDir, 'remote-browser.key'), 'KEYMATERIAL', { mode: 0o600 });
  fs.writeFileSync(path.join(dataDir, 'server.db'), 'SQLite format 3\0');
  fs.chmodSync(path.join(dataDir, 'server.db'), 0o644);
  fs.writeFileSync(path.join(dataDir, '.runhq-cred-token'), 'gitsecret', { mode: 0o600 });
  const sqlite = new Database(':memory:');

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
  const accounts = new PrincipalAccounts(sqlite, (a) => path.join(dataDir, 'principals', a.name), { runner, reader });
  sqlite.prepare("INSERT INTO os_accounts (principal, kind, uid, gid, name, created_at) VALUES ('job:__seed__', 'job', ?, ?, 'jseed', 0)").run(FIXTURE_UID_BASE, FIXTURE_UID_BASE);
  sqlite.prepare("INSERT INTO os_accounts (principal, kind, uid, gid, name, created_at) VALUES ('tool:__seed__', 'tool', ?, ?, 'tseed', 0)").run(FIXTURE_UID_BASE + 5_000, FIXTURE_UID_BASE + 5_000);
  sqlite.prepare("INSERT INTO os_accounts (principal, kind, uid, gid, name, created_at) VALUES ('member:__seed__', 'member', ?, ?, 'mseed', 0)").run(FIXTURE_UID_BASE + 8_000, FIXTURE_UID_BASE + 8_000);

  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: ownerHome, GIT_AUTHOR_NAME: 'r', GIT_AUTHOR_EMAIL: 'r@t', GIT_COMMITTER_NAME: 'r', GIT_COMMITTER_EMAIL: 'r@t' };
  const repo = path.join(ownerHome, 'shared-project');
  mkdirWithMode(repo, 0o755);
  mkdirWithMode(path.join(ownerHome, 'worktrees'), 0o755);
  const git = (args: string[], cwd = repo): string => execFileSync('git', args, { cwd, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  git(['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'init']);
  const upstreamDir = path.join(socketBase, 'upstream');
  fs.mkdirSync(upstreamDir, { mode: 0o700 });
  const upstream = path.join(upstreamDir, 'shared-project.git');
  git(['clone', '-q', '--bare', repo, upstream], upstreamDir);

  const { handler, seenOnSocket } = createJobSocketProbe();
  const tcp = http.createServer((req, res) => void handler(req, res));
  await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', () => r()));
  const tcpPort = (tcp.address() as { port: number }).port;

  const privateJobs = new Set<string>();
  const trackedWorkloadPids: number[] = [];
  const rootCensusPids: number[] = [];
  const bootTaint = new BootTaint(path.join(socketBase, 'taint'), undefined, () => undefined);
  setUnisolatedRecorder((reason) => bootTaint.record(reason));
  const policies: IsolationPolicy[] = [];
  /** What publishPrivateBranch recorded as private jobs' branches (JobPrivacy.recordBranch in the server). */
  const publishedPrivateBranches: { jobId: string; branch: string }[] = [];
  const makePolicy = (over: Partial<IsolationPolicyDeps>): IsolationPolicy => {
    const p = new IsolationPolicy({
      dataDir,
      ownerHome,
      enabled: () => true,
      accounts,
      isPrivateJob: (jobId) => privateJobs.has(jobId),
      recordPrivateBranch: (jobId, branch) => publishedPrivateBranches.push({ jobId, branch }),
      unisolatedPids: () => trackedWorkloadPids,
      rootCensusCandidates: () => rootCensusPids,
      bootTaint,
      privateBase: async () => ({ url: upstream, ref: 'refs/heads/main' }),
      requestHandler: handler,
      toolDirs: () => [],
      socketRoot: path.join(socketBase, `run${policies.length || ''}`),
      systemEffects: false,
      // Outside the data dir, as in production (/etc/runhq/gitconfig): a later activation's tightenDataDir would
      // otherwise close it to the principals that must read it.
      gitConfigPath,
      log: () => undefined,
      ...opts.over,
      ...over,
    });
    policies.push(p);
    return p;
  };
  const policy = makePolicy({});
  if (!policy.active()) throw new Error('the fixture policy did not activate');

  const runAs = (principal: Principal, script: string, extra: { cwd?: string; env?: Record<string, string> } = {}): Promise<Run> => {
    const launch = asWorkload('/bin/sh', ['-c', script], { PATH: '/usr/local/bin:/usr/bin:/bin', ...(extra.env ?? {}) }, { principal, cwd: extra.cwd });
    return new Promise((resolve) => {
      const child = spawn(launch.command, launch.args, { env: launch.env, cwd: extra.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
  };

  return {
    dataDir, ownerHome, gitConfigPath, repo, upstream, sqlite, accounts, policy, tcpPort, seenOnSocket, privateJobs, trackedWorkloadPids, rootCensusPids, bootTaint, runAs, git, makePolicy,
    async close() {
      setUnisolatedRecorder(null);
      for (const p of policies.reverse()) await p.close().catch(() => undefined);
      await new Promise<void>((r) => tcp.close(() => r()));
      // Processes of the throwaway accounts first (userdel refuses a logged-in user), found by uid in /proc.
      const uids = new Set(createdUsers.map((u) => Number(spawnSync('id', ['-u', u]).stdout?.toString().trim())).filter(Number.isInteger));
      for (const pid of fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
        try {
          const uid = Number(/^Uid:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1]);
          if (uids.has(uid)) process.kill(Number(pid), 'SIGKILL');
        } catch {
          // gone
        }
      }
      for (const u of createdUsers) spawnSync('userdel', [u], { stdio: 'ignore' });
      for (const u of createdUsers) spawnSync('groupdel', [u], { stdio: 'ignore' });
      if (!workGroupExisted) spawnSync('groupdel', [WORK_GROUP_NAME], { stdio: 'ignore' });
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(socketBase, { recursive: true, force: true });
      for (const [k, v] of knobsBefore) fs.writeFileSync(k, v);
      if (opts.hidepid !== false && hidepidBefore === null) execFileSync('mount', ['-o', 'remount,hidepid=0', '/proc']);
      releaseLock();
    },
  };
}
