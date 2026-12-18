/**
 * Real bubblewrap runs under the Community agent-safety posture: the policy's
 * host deny list, a read-only project checkout, a private network namespace
 * and the egress allowlist proxy. Skips cleanly where bwrap can't confine.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { SandboxSpawnService, type ProjectSandboxState, type WrapInput } from '../SandboxSpawnService.js';
import { hostDenyPaths } from './hostDenyPaths.js';
import { EgressProxy } from './EgressProxy.js';
import { ApprovalQueue } from '../agentSafety/approvalGate.js';

const probe = new SandboxSpawnService().mode();
const hasBwrap = spawnSync('which', ['bwrap']).status === 0 && (probe === 'userns' || probe === 'root-nouserns');

const nodeDir = path.dirname(fs.realpathSync(process.execPath));
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};

/** Run `script` (sh) confined; resolves with stdout+stderr and exit status. */
function runConfined(svc: SandboxSpawnService, input: Omit<WrapInput, 'command' | 'commandArgs'>, script: string): Promise<{ out: string; status: number | null }> {
  const wrapped = svc.wrapCommand({ ...input, command: '/bin/sh', commandArgs: ['-c', script] });
  return new Promise((resolve) => {
    const child = spawn(wrapped.command, wrapped.args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (status) => resolve({ out, status }));
  });
}

describe.runIf(hasBwrap)('agent sandbox (Community posture) — real bubblewrap', () => {
  let root: string;
  let home: string;
  let dataDir: string;
  let project: string;
  let worktree: string;
  let outside: string;
  let svc: SandboxSpawnService;
  let state: ProjectSandboxState;

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-sbx-')));
    home = path.join(root, 'home');
    dataDir = path.join(home, '.runhq'); // the data dir lives in HOME, as on a laptop
    project = path.join(home, 'code', 'app');
    outside = path.join(root, 'outside');
    fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), 'SSH-PRIVATE-KEY');
    fs.mkdirSync(path.join(home, '.aws'), { recursive: true });
    fs.writeFileSync(path.join(home, '.aws', 'credentials'), 'AWS-SECRET');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'owner-token'), 'OWNER-TOKEN');
    fs.mkdirSync(outside, { recursive: true });
    fs.mkdirSync(project, { recursive: true });
    git(project, 'init', '-q', '-b', 'main');
    git(project, 'config', 'user.email', 't@example.com');
    git(project, 'config', 'user.name', 'T');
    fs.writeFileSync(path.join(project, 'README.md'), 'hello\n');
    git(project, 'add', '.');
    git(project, 'commit', '-q', '-m', 'init');
    worktree = path.join(root, 'worktrees', 'task-1');
    git(project, 'worktree', 'add', '-q', '-b', 'ticket-1', worktree);

    svc = new SandboxSpawnService(undefined, [nodeDir], {
      backends: ['bubblewrap'],
      hostDenyPaths: hostDenyPaths({ home, dataDir }),
      projectCheckout: 'readonly',
    });
    state = { projectId: 'p1', enabled: true, trusted: false, projectFolder: project, allowlist: [] };
  });

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('lets the job write its worktree and commit, but not the project checkout or anything outside', async () => {
    const r = await runConfined(svc, { state, worktreePath: worktree, cwd: worktree, home }, [
      'echo change > in-worktree.txt && echo WT_WRITE_OK',
      'git add in-worktree.txt && git -c user.email=a@b -c user.name=a commit -q -m wt && echo WT_COMMIT_OK',
      `echo x > ${project}/checkout.txt 2>/dev/null && echo CHECKOUT_WRITTEN || echo CHECKOUT_BLOCKED`,
      `echo x > ${outside}/escape.txt 2>/dev/null && echo OUTSIDE_WRITTEN || echo OUTSIDE_BLOCKED`,
      `cat ${project}/README.md`,
    ].join('; '));
    expect(r.out).toContain('WT_WRITE_OK');
    expect(r.out).toContain('WT_COMMIT_OK');
    expect(r.out).toContain('CHECKOUT_BLOCKED');
    expect(r.out).toContain('OUTSIDE_BLOCKED');
    expect(r.out).toContain('hello'); // the checkout stays readable
    expect(fs.existsSync(path.join(project, 'checkout.txt'))).toBe(false);
    expect(fs.existsSync(path.join(outside, 'escape.txt'))).toBe(false);
    expect(git(project, 'log', '--oneline', 'ticket-1')).toContain('wt');
    // Control: Cloud's read-write checkout lets the same write through.
    const cloud = new SandboxSpawnService(undefined, [nodeDir], { backends: ['bubblewrap'] });
    const c = await runConfined(cloud, { state, worktreePath: worktree, cwd: worktree, home },
      `echo x > ${project}/checkout.txt 2>/dev/null && echo CHECKOUT_WRITTEN || echo CHECKOUT_BLOCKED`);
    expect(c.out).toContain('CHECKOUT_WRITTEN');
    fs.rmSync(path.join(project, 'checkout.txt'));
  });

  it('hides host credentials and the data dir — also when the project folder IS the home directory', async () => {
    const homeAsProject: ProjectSandboxState = { ...state, projectFolder: home };
    const script = [
      `cat ${home}/.ssh/id_ed25519 2>/dev/null || echo SSH_HIDDEN`,
      `cat ${home}/.aws/credentials 2>/dev/null || echo AWS_HIDDEN`,
      `cat ${dataDir}/owner-token 2>/dev/null || echo DATA_HIDDEN`,
    ].join('; ');
    // Project elsewhere: HOME is simply not bound.
    const a = await runConfined(svc, { state, cwd: project, home }, script);
    // Project = HOME: the deny masks cover what the bind exposed.
    const b = await runConfined(svc, { state: homeAsProject, cwd: home, home }, script);
    for (const r of [a, b]) {
      expect(r.out).not.toContain('SSH-PRIVATE-KEY');
      expect(r.out).not.toContain('AWS-SECRET');
      expect(r.out).not.toContain('OWNER-TOKEN');
      expect(r.out).toContain('SSH_HIDDEN');
      expect(r.out).toContain('AWS_HIDDEN');
      expect(r.out).toContain('DATA_HIDDEN');
    }
    // Control: without the policy's deny list (Cloud's), binding HOME exposes them —
    // the masks above are what hides them.
    const cloud = new SandboxSpawnService(undefined, [nodeDir], { backends: ['bubblewrap'] });
    const c = await runConfined(cloud, { state: homeAsProject, cwd: home, home }, script);
    expect(c.out).toContain('SSH-PRIVATE-KEY');
    expect(c.out).toContain('OWNER-TOKEN');
  });

  it('never binds an allowlisted path inside a denied one', async () => {
    const leaky: ProjectSandboxState = {
      ...state,
      allowlist: [{ hostPath: path.join(home, '.ssh'), sandboxPath: path.join(home, '.ssh'), mode: 'ro', tier: 3 }],
    };
    const r = await runConfined(svc, { state: leaky, cwd: project, home }, `cat ${home}/.ssh/id_ed25519 2>/dev/null || echo SSH_HIDDEN`);
    expect(r.out).toContain('SSH_HIDDEN');
    expect(r.out).not.toContain('SSH-PRIVATE-KEY');
  });

  describe('network', () => {
    let upstream: net.Server;
    let upstreamPort: number;
    let proxy: EgressProxy;
    let approvals: ApprovalQueue;
    const allow = new Map<string, string[]>();
    const loopbackPorts = new Map<string, number[]>();

    beforeAll(async () => {
      // An "internet" service on the host: echoes a greeting.
      upstream = net.createServer((sock) => sock.end('UPSTREAM-REACHED\n'));
      await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
      upstreamPort = (upstream.address() as net.AddressInfo).port;
      approvals = new ApprovalQueue({ timeoutMs: 5000 });
      proxy = new EgressProxy({
        policy: { mode: 'allowlist', defaultHosts: [], unknownHost: 'approve' },
        socketDir: path.join(dataDir, 'egress'),
        allowlistFor: (projectId) => allow.get(projectId) ?? [],
        loopbackPortsFor: (projectId) => loopbackPorts.get(projectId) ?? [],
        approvals,
      });
      await proxy.start();
    });

    afterAll(async () => {
      await proxy?.close();
      await new Promise<void>((r) => upstream?.close(() => r()));
    });

    /** A node client inside the sandbox: CONNECT through $HTTPS_PROXY to host:port, print what comes back. */
    const connectScript = (host: string, port: number) =>
      `node -e '
const u = new URL(process.env.HTTPS_PROXY || "http://127.0.0.1:1");
const auth = "Basic " + Buffer.from(decodeURIComponent(u.username) + ":" + decodeURIComponent(u.password)).toString("base64");
const s = require("net").connect(Number(u.port), u.hostname, () => s.write("CONNECT ${host}:${port} HTTP/1.1\\r\\nHost: ${host}:${port}\\r\\nProxy-Authorization: " + auth + "\\r\\n\\r\\n"));
let buf = ""; s.on("data", (d) => { buf += d; }); s.on("end", () => { console.log(buf.replace(/\\r?\\n/g, " | ")); });
s.on("error", (e) => console.log("CONNECT_ERROR " + e.code));
'`;

    it("'none': no route out at all, not even to the host's loopback", async () => {
      const r = await runConfined(svc, { state: { ...state, network: { mode: 'none' } }, cwd: project, home },
        `node -e 'require("net").connect(${upstreamPort}, "127.0.0.1").on("connect", () => console.log("DIRECT_OK")).on("error", (e) => console.log("DIRECT_BLOCKED " + e.code))'`);
      expect(r.out).toContain('DIRECT_BLOCKED');
      expect(r.out).not.toContain('DIRECT_OK');
    });

    it("'proxy': allowlisted host reachable through the proxy; direct connections and other hosts are not", async () => {
      allow.set('p1', ['localhost']);
      const network = proxy.networkFor('p1', 'job-1');
      const input = { state: { ...state, network }, cwd: project, home };
      const direct = await runConfined(svc, input,
        `node -e 'require("net").connect(${upstreamPort}, "127.0.0.1").on("connect", () => console.log("DIRECT_OK")).on("error", (e) => console.log("DIRECT_BLOCKED " + e.code))'`);
      expect(direct.out).toContain('DIRECT_BLOCKED');

      const allowed = await runConfined(svc, input, connectScript('localhost', upstreamPort));
      expect(allowed.out).toContain('200 Connection Established');
      expect(allowed.out).toContain('UPSTREAM-REACHED');

      // An unknown host waits for a person; denying it refuses the tunnel.
      const pending = runConfined(svc, input, connectScript('127.0.0.1', upstreamPort));
      await waitFor(() => approvals.list().length === 1);
      const [ask] = approvals.list();
      expect(ask).toMatchObject({ kind: 'egress-host', projectId: 'p1', jobId: 'job-1', subject: `127.0.0.1:${upstreamPort}` });
      approvals.answer(ask.id, 'deny');
      const denied = await pending;
      expect(denied.out).toContain('403');
      expect(denied.out).not.toContain('UPSTREAM-REACHED');
    });

    it("'proxy': an approved unknown host goes through", async () => {
      allow.set('p1', []);
      const network = proxy.networkFor('p1', 'job-2');
      const pending = runConfined(svc, { state: { ...state, network }, cwd: project, home }, connectScript('localhost', upstreamPort));
      await waitFor(() => approvals.list().length === 1);
      approvals.answer(approvals.list()[0].id, 'allow');
      const r = await pending;
      expect(r.out).toContain('UPSTREAM-REACHED');
    });

    // A project's model gateway on this machine (a local Ollama) is at the host's 127.0.0.1:<port>,
    // which a private namespace's own loopback is not: the bridge serves that port there, through the proxy.
    const directScript = (port: number) =>
      `node -e 'require("net").connect(${port}, "127.0.0.1").on("data", (d) => console.log("GOT " + d)).on("error", (e) => console.log("DIRECT_BLOCKED " + e.code))'`;

    it("'proxy': a host-loopback port the project forwards answers at the same address inside — no approval needed", async () => {
      // Loopback is never on an allowlist; the project's own gateway port is let through as such.
      allow.set('p2', []);
      loopbackPorts.set('p2', [upstreamPort]);
      const r = await runConfined(svc, { state: { ...state, network: proxy.networkFor('p2', 'job-5') }, cwd: project, home }, directScript(upstreamPort));
      expect(r.out).toContain('GOT UPSTREAM-REACHED');
    });

    it("'proxy': only the project's own gateway port — another host-loopback port is a host to approve", async () => {
      allow.set('p3', []);
      loopbackPorts.set('p3', [upstreamPort + 1]);
      const network = { ...proxy.networkFor('p3', 'job-6'), loopbackPorts: [upstreamPort] };
      const pending = runConfined(svc, { state: { ...state, network }, cwd: project, home }, directScript(upstreamPort));
      await waitFor(() => approvals.list().length === 1);
      approvals.answer(approvals.list()[0].id, 'deny');
      const r = await pending;
      expect(r.out).not.toContain('UPSTREAM-REACHED');
    });

    it('refuses a forged proxy credential (407)', async () => {
      const network = { ...proxy.networkFor('p1', 'job-3'), proxyPassword: 'forged' };
      allow.set('p1', ['localhost']);
      const r = await runConfined(svc, { state: { ...state, network }, cwd: project, home }, connectScript('localhost', upstreamPort));
      expect(r.out).toContain('407');
      expect(r.out).not.toContain('UPSTREAM-REACHED');
    });
  });
});

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 25));
  }
}
