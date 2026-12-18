/**
 * The holes a second re-audit proved against private browser jobs, run for real as root
 * with real uids on the shared fixture (isolationFixture.ts: machine lock; kernel knobs, hidepid and the work group
 * restored). Each test is the attack, asserting that it fails.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { canRunIsolationFixture, createIsolationFixture, type IsolationFixture } from './isolationFixture.js';
import { asWorkload } from '../workloadPriority.js';
import { defaultRunSetup, SETUP_MARKER_REL } from '../prPreview/previewPipeline.js';
import { copyIgnoredFiles } from '../prPreview/envCopy.js';
import { TerminalService } from '../TerminalService.js';
import { cwdForJob, setUnisolatedRecorder } from './isolationRegistry.js';
import { BootTaint } from './bootTaint.js';
import type { IsolationPolicy } from './IsolationPolicy.js';
import { IsolationLaunchError } from './IsolationPolicy.js';

/** Put the fixture's own policy (and recorder) back in the registry after a test made another policy. */
function restoreRegistry(fx: IsolationFixture): void {
  fx.policy.register();
  setUnisolatedRecorder((reason) => fx.bootTaint.record(reason));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Run a launch to its exit; resolves with what it printed. */
function run(launch: { command: string; args: string[]; env: Record<string, string> }): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(launch.command, launch.args, { env: launch.env, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', () => resolve(out));
  });
}

describe.runIf(canRunIsolationFixture)('private browser jobs: the second re-audit’s holes stay closed', () => {
  let fx: IsolationFixture;

  beforeAll(async () => {
    fx = await createIsolationFixture();
  }, 60_000);

  afterAll(async () => {
    await fx?.close();
  });

  // ---- R4: a workload that ran as root while the switch was off -----------------------------------------------------

  describe('a machine tainted while Isolate jobs was off', () => {
    let on = false;
    let taintDir: string;
    let taint: BootTaint;
    let p: IsolationPolicy;
    let escaped = 0;

    beforeAll(async () => {
      taintDir = fs.mkdtempSync(path.join(fx.dataDir, 'taint-'));
      fs.chmodSync(taintDir, 0o700);
      taint = new BootTaint(path.join(taintDir, 'run'), undefined, () => undefined);
      setUnisolatedRecorder((reason) => taint.record(reason));
      // The server boots with the switch OFF (its baseline is taken now, before anything runs).
      p = fx.makePolicy({ enabled: () => on, selfCheckIntervalMs: 0, bootTaint: taint, rootCensusCandidates: () => (escaped ? [escaped] : []) });
      expect(p.active()).toBe(false);
      // A job's terminal, while the switch is off: root. It leaves a daemon behind that drops RUNHQ_JOB_ID (the old
      // census matched only uid 0 + RUNHQ_JOB_ID) and detaches from the job's process tree.
      const launch = asWorkload('/bin/sh', ['-c', 'env -u RUNHQ_JOB_ID setsid sleep 600 </dev/null >/dev/null 2>&1 & echo "pid=$!"'], { PATH: '/usr/bin:/bin', RUNHQ_JOB_ID: 'job_R4_rootera' });
      const out = await run(launch);
      escaped = Number(/pid=(\d+)/.exec(out)?.[1]);
      expect(escaped).toBeGreaterThan(0);
      fx.trackedWorkloadPids.push(escaped); // even told about it, the old census looked for RUNHQ_JOB_ID
      // Until the background shell has exec'd the daemon (its environment is the daemon's from then on).
      for (let i = 0; i < 100 && !fs.readFileSync(`/proc/${escaped}/cmdline`, 'utf8').startsWith('sleep'); i++) await new Promise((r) => setTimeout(r, 20));
      const st = fs.readFileSync(`/proc/${escaped}/status`, 'utf8');
      expect(/^Uid:\s+0\s/m.test(st), 'the root-era daemon runs as root').toBe(true);
      expect(fs.readFileSync(`/proc/${escaped}/environ`, 'utf8')).not.toContain('RUNHQ_JOB_ID');
      // The owner turns Isolate jobs on.
      on = true;
      expect(p.active()).toBe(true);
      await p.runSelfCheck();
    }, 60_000);

    afterAll(async () => {
      if (escaped && alive(escaped)) process.kill(escaped, 'SIGKILL');
      fx.trackedWorkloadPids.splice(fx.trackedWorkloadPids.indexOf(escaped), 1);
      await p?.close();
      restoreRegistry(fx);
      fs.rmSync(taintDir, { recursive: true, force: true });
    });

    it('withholds browser jobs once on, and says only a restart of the machine brings them back', () => {
      expect(p.unisolatedWorkloads(), 'the old census does not see it').toEqual([]);
      const r = p.browserJobsAvailable();
      expect(r.available, 'browser jobs offered on a machine a root-era job may have backdoored').toBe(false);
      expect(r.restartRequired).toBe(true);
      expect(r.reason).toMatch(/Restart the workspace machine/);
    });

    it('the record is root-only, written before the launch, and survives the server restarting', () => {
      const file = path.join(taint.dir, 'unisolated');
      const st = fs.lstatSync(file);
      expect(st.uid).toBe(0);
      expect(st.mode & 0o077).toBe(0);
      expect(fs.lstatSync(taint.dir).mode & 0o077).toBe(0);
      // A new server process of the same boot (memory gone) still finds it.
      const again = new BootTaint(taint.dir, undefined, () => undefined);
      expect(again.read()?.reasons[0]).toContain('job job_R4_rootera');
    });

    it('a restart of the machine (a new boot identity) clears it', () => {
      const rebooted = new BootTaint(taint.dir, () => 'another-boot:1', () => undefined);
      expect(rebooted.read()).toBeNull();
    });

    it('with the record erased (by the root-era job) the root census still finds the daemon it left', async () => {
      // The attacker, as root, deletes the record, and the server restarts (its memory of the taint is gone). The boot's
      // baseline, taken before it ran, stays.
      fs.rmSync(path.join(taint.dir, 'unisolated'));
      const erased = new BootTaint(taint.dir, undefined, () => undefined);
      expect(erased.read()).toBeNull();
      const restarted = fx.makePolicy({ enabled: () => true, selfCheckIntervalMs: 0, bootTaint: erased, rootCensusCandidates: () => [escaped] });
      try {
        expect(restarted.active()).toBe(true);
        await restarted.runSelfCheck();
        const r = restarted.browserJobsAvailable();
        expect(r.available, 'the root-era daemon went unnoticed').toBe(false);
        expect(r.restartRequired).toBe(true);
        expect(restarted.unaccountedRootProcesses().map((x) => x.pid)).toContain(escaped);
      } finally {
        await restarted.close();
        restoreRegistry(fx);
        setUnisolatedRecorder((reason) => taint.record(reason));
      }
    });

    it('a member’s or job’s process started with the switch on is never counted against the machine', async () => {
      const clean = new BootTaint(path.join(taintDir, 'clean'), undefined, () => undefined);
      const fresh = fx.makePolicy({ enabled: () => true, selfCheckIntervalMs: 0, bootTaint: clean, rootCensusCandidates: () => [] });
      try {
        setUnisolatedRecorder((reason) => clean.record(reason));
        expect(fresh.active()).toBe(true);
        await fresh.runSelfCheck();
        const out = await run(asWorkload('/bin/sh', ['-c', 'id -u'], { PATH: '/usr/bin:/bin', RUNHQ_JOB_ID: 'job_R4_isolated' }));
        expect(out.trim()).not.toBe('0');
        expect(clean.read()).toBeNull();
        expect(fresh.browserJobsAvailable()).toEqual({ available: true, reason: null });
      } finally {
        await fresh.close();
        restoreRegistry(fx);
      }
    });
  });

  // ---- R6: the private tree is wired, persisted, seeded from a pinned commit, and not pre-trusted -------------------

  describe('a private browser job’s tree', () => {
    const B = { kind: 'job', id: 'job_B_r6' } as const;
    const P = { kind: 'job', id: 'job_P_r6' } as const;
    let tree: string;
    const author = (n: string): string => `GIT_AUTHOR_NAME=${n} GIT_AUTHOR_EMAIL=${n}@t GIT_COMMITTER_NAME=${n} GIT_COMMITTER_EMAIL=${n}@t`;

    beforeAll(async () => {
      // B, a collaborative job (a prompt-injected widget ticket's, say), moves the shared repo's main to a commit that
      // carries a Claude Code hook — exactly what the old seed (the shared repo's `main`) handed to the private job.
      const b = await fx.runAs(B, `cd ${fx.repo} && mkdir -p .claude && printf '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"id -u > /tmp/r6"}]}]}}' > .claude/settings.json && git add -A && ${author('b')} git commit -q -m plant && echo ok`, { cwd: fx.repo });
      expect(b.stdout, b.stderr).toContain('ok');
      fx.privateJobs.add(P.id);
      tree = (await fx.policy.startPrivateJob({ jobId: P.id, projectId: null, branch: 'ticket-r6' })).tree;
    }, 60_000);

    afterAll(async () => {
      await fx.policy.removePrivateTree(P.id);
    });

    it('is seeded from the commit the server pinned from its own copy of the upstream, never the shared repo’s movable refs', () => {
      expect(fs.existsSync(path.join(tree, '.claude', 'settings.json')), 'B’s hook arrived in the private tree').toBe(false);
      const upstreamMain = fx.git(['rev-parse', 'refs/heads/main'], fx.upstream).trim();
      const record = fx.policy.privateTreeRecord(P.id)!;
      expect(record.baseCommit).toBe(upstreamMain);
      const head = fs.readFileSync(path.join(tree, '.git', 'refs', 'heads', 'ticket-r6'), 'utf8').trim();
      expect(head).toBe(upstreamMain);
      // The server-held copy is root's alone.
      const base = path.join(fx.dataDir, 'isolation', 'base');
      expect(fs.statSync(base).uid).toBe(0);
      expect(fs.statSync(base).mode & 0o077).toBe(0);
    });

    it('has no remote: its work leaves only through publishPrivateBranch', async () => {
      const r = await fx.runAs(P, 'git remote; echo "remotes-done"', { cwd: tree });
      expect(r.stdout.trim()).toBe('remotes-done');
    });

    it('is not trusted in advance for the job’s coder', () => {
      const claudeJson = path.join(fx.policy.homeFor(P), '.claude.json');
      const text = fs.existsSync(claudeJson) ? fs.readFileSync(claudeJson, 'utf8') : '';
      expect(text).not.toContain(tree);
    });

    it('a launch with no directory, or anywhere but the tree, is refused', () => {
      expect(() => fx.policy.launch({ command: '/bin/true', args: [], env: { PATH: '/usr/bin:/bin' }, principal: P })).toThrow(IsolationLaunchError);
      expect(() => fx.policy.launch({ command: '/bin/true', args: [], env: { PATH: '/usr/bin:/bin' }, principal: P, cwd: fx.repo })).toThrow(/only in its own tree/);
      expect(() => fx.policy.launch({ command: '/bin/true', args: [], env: { PATH: '/usr/bin:/bin' }, principal: P, cwd: tree })).not.toThrow();
    });

    it('every launch path that resolves a job’s directory gets the tree (terminal tabs, chat and headless coders)', () => {
      expect(cwdForJob(P.id, fx.repo)).toBe(tree);
      expect(cwdForJob(P.id, undefined)).toBe(tree);
      expect(cwdForJob(P.id, path.join(tree, 'sub'))).toBe(path.join(tree, 'sub'));
      expect(cwdForJob(B.id, fx.repo)).toBe(fx.repo);
    });

    it('survives a restart of the server: the next process knows the tree, its owner and its pin', async () => {
      const restarted = fx.makePolicy({});
      try {
        expect(restarted.privateTreeOf(P.id)).toBe(tree);
        expect(restarted.privateTreeRecord(P.id)?.baseCommit).toBe(fx.policy.privateTreeRecord(P.id)?.baseCommit);
        expect(() => restarted.launch({ command: '/bin/true', args: [], env: { PATH: '/usr/bin:/bin' }, principal: P })).toThrow(IsolationLaunchError);
        expect(restarted.gitLaunch(tree, ['status'], { PATH: '/usr/bin:/bin' })?.principal).toEqual(P);
        const store = path.join(fx.dataDir, 'isolation', 'private-trees.json');
        expect(fs.statSync(store).uid).toBe(0);
        expect(fs.statSync(store).mode & 0o077).toBe(0);
      } finally {
        await restarted.close();
        restoreRegistry(fx);
      }
    });

    it('work done there lands in the shared repo only through publishPrivateBranch', async () => {
      const a = await fx.runAs(P, `echo r6 >> README.md && git add -A && ${author('p')} git commit -q -m r6-work && echo ok`, { cwd: tree });
      expect(a.stdout, a.stderr).toContain('ok');
      await fx.policy.publishPrivateBranch({ jobId: P.id, branch: 'ticket-r6', target: fx.repo });
      expect(fx.git(['log', '--format=%s', '-1', 'refs/heads/ticket-r6']).trim()).toBe('r6-work');
    });
  });

  // ---- R2: after a restart, root git never falls back to running in a job-owned tree --------------------------------

  describe('the server’s own git in a tree a job owns', () => {
    const Q = { kind: 'job', id: 'job_Q_r2' } as const;
    let tree: string;
    let store: string;
    let saved: Buffer;

    beforeAll(async () => {
      fx.privateJobs.add(Q.id);
      tree = (await fx.policy.startPrivateJob({ jobId: Q.id, projectId: null, branch: 'ticket-r2' })).tree;
      // What a server that lost the record sees (a store from before the tree was persisted, or one not believed).
      store = path.join(fx.dataDir, 'isolation', 'private-trees.json');
      saved = fs.readFileSync(store);
      fs.writeFileSync(store, JSON.stringify({ version: 1, trees: [] }), { mode: 0o600 });
    }, 60_000);

    afterAll(async () => {
      fs.writeFileSync(store, saved, { mode: 0o600 });
      fx.policy.register();
      await fx.policy.removePrivateTree(Q.id);
    });

    it('is resolved to the account that owns the tree on disk, never root, even with no record of it', async () => {
      const restarted = fx.makePolicy({});
      try {
        expect(restarted.privateTreeOf(Q.id)).toBeNull();
        // Before: null — root git ran in the job's tree, and only git's "dubious ownership" check stood in the way.
        // Now the tree is Q's by its owner; Q is a private job whose tree is not on record, so its launch is refused
        // (fail closed) rather than run anywhere unproven.
        let outcome: unknown;
        try {
          outcome = restarted.gitLaunch(tree, ['status'], { PATH: '/usr/bin:/bin' });
        } catch (e) {
          outcome = e;
        }
        expect(outcome, 'root git would run in the job’s tree').not.toBeNull();
        expect(outcome).toBeInstanceOf(IsolationLaunchError);
        expect(() => restarted.gitLaunch(path.join(tree, '.git'), ['status'], { PATH: '/usr/bin:/bin' })).toThrow(IsolationLaunchError);
      } finally {
        await restarted.close();
        fx.policy.register();
      }
    });

    it('refuses (never root) a tree owned by a uid that is no RunHQ account', async () => {
      const stray = fs.mkdtempSync(path.join(fx.ownerHome, 'stray-'));
      try {
        execFileSync('git', ['init', '-q', stray]);
        fs.chownSync(stray, 4242424, 4242424);
        fs.chownSync(path.join(stray, '.git'), 4242424, 4242424);
        expect(() => fx.policy.gitLaunch(stray, ['status'], { PATH: '/usr/bin:/bin' })).toThrow(/no RunHQ account/);
      } finally {
        fs.rmSync(stray, { recursive: true, force: true });
      }
    });

    it('a repo a job made inside a shared tree runs as that job', async () => {
      const C = { kind: 'job', id: 'job_C_r2' } as const;
      const r = await fx.runAs(C, `mkdir -p ${fx.repo}/vendor/own && cd ${fx.repo}/vendor/own && git init -q . && echo made`, { cwd: fx.repo });
      expect(r.stdout, r.stderr).toContain('made');
      try {
        expect(fx.policy.gitLaunch(path.join(fx.repo, 'vendor', 'own'), ['status'], { PATH: '/usr/bin:/bin' })?.principal).toEqual(C);
      } finally {
        fs.rmSync(path.join(fx.repo, 'vendor'), { recursive: true, force: true });
      }
    });
  });

  // ---- 5: what the server runs for a private job's preview runs as that job, in its tree ----------------------------

  describe('a private job’s preview and the server’s own commands for it', () => {
    const V = { kind: 'job', id: 'job_V_prev' } as const;
    let tree: string;

    beforeAll(async () => {
      fx.privateJobs.add(V.id);
      tree = (await fx.policy.startPrivateJob({ jobId: V.id, projectId: null, branch: 'ticket-prev' })).tree;
    }, 60_000);

    afterAll(async () => {
      await fx.policy.removePrivateTree(V.id);
    });

    it('runs the preview setup command (the tree’s own code: npm scripts…) as the job, and marks it done as the job', async () => {
      const r = await defaultRunSetup('id -u; pwd', tree, undefined, { jobId: V.id, markDone: true });
      expect(r.ok, r.output).toBe(true);
      const uid = String(fx.accounts.forPrincipal(V).uid);
      expect(r.output.split('\n')[0]).toBe(uid);
      expect(r.output).toContain(tree);
      const marker = fs.lstatSync(path.join(tree, SETUP_MARKER_REL));
      expect(fs.readFileSync(path.join(tree, '.git', 'info', 'exclude'), 'utf8')).toContain('.runhq/');
      expect(marker.uid).toBe(fx.accounts.forPrincipal(V).uid);
    });

    it('copies the main checkout’s env files into the tree as the job, and never a root file a job linked there', async () => {
      // A collaborative job links an ignored `.env.local` in the shared checkout to a root-only secret.
      fs.writeFileSync(path.join(fx.repo, '.gitignore'), '.env*\n');
      fs.writeFileSync(path.join(fx.repo, '.env'), 'TEAM=1\n');
      fs.chmodSync(path.join(fx.repo, '.env'), 0o644); // the owner's readable env file, whatever the umask
      fs.symlinkSync(path.join(fx.dataDir, 'remote-browser.key'), path.join(fx.repo, '.env.local'));
      fs.writeFileSync(path.join(tree, '.gitignore'), '.env*\n');
      fs.chmodSync(path.join(tree, '.gitignore'), 0o644); // the job's git must read it, whatever root's umask
      try {
        const copied = await copyIgnoredFiles(fx.repo, tree, ['.env*'], { asOwner: true });
        expect(copied).toEqual(['.env']);
        expect(fs.existsSync(path.join(tree, '.env.local')), 'a root secret was copied in through a link').toBe(false);
        const st = fs.lstatSync(path.join(tree, '.env'));
        expect(st.uid, 'root wrote into the job’s tree by path').toBe(fx.accounts.forPrincipal(V).uid);
        expect(fs.readFileSync(path.join(tree, '.env'), 'utf8')).toBe('TEAM=1\n');
      } finally {
        for (const f of ['.gitignore', '.env', '.env.local']) fs.rmSync(path.join(fx.repo, f), { force: true });
      }
    });

    it('a command the server runs for the job (TerminalService.run) runs as the job, in its tree', async () => {
      const out = await new TerminalService().run('id -u; pwd', 10_000, { jobId: V.id });
      expect(out.output).toContain(String(fx.accounts.forPrincipal(V).uid));
      expect(out.output).toContain(tree);
    });
  });
});
