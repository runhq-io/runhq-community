/**
 * The escapes an adversarial audit proved against isolated jobs, run for real as root with
 * real uids: each test is the attack, asserting that it fails. Job A is a member's private browser job; job B is
 * anything else on the machine (a teammate's job, a prompt-injected widget ticket's job).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { canRunIsolationFixture, createIsolationFixture, type IsolationFixture } from './isolationFixture.js';
import { IsolationLaunchError } from './IsolationPolicy.js';
import { asWorkload } from '../workloadPriority.js';
import { runGit, runGitExit } from '../git/gitExec.js';
import { registerIsolation, setUnisolatedRecorder } from './isolationRegistry.js';
import { BootTaint } from './bootTaint.js';

const A = { kind: 'job', id: 'job_A_private' } as const;
const B = { kind: 'job', id: 'job_B_attacker' } as const;
const author = (who: string) => `GIT_AUTHOR_NAME=${who} GIT_AUTHOR_EMAIL=${who}@t GIT_COMMITTER_NAME=${who} GIT_COMMITTER_EMAIL=${who}@t`;

describe.runIf(canRunIsolationFixture)('isolated jobs: the audit’s escapes stay closed', () => {
  let fx: IsolationFixture;
  let marks: string;

  beforeAll(async () => {
    fx = await createIsolationFixture();
    fx.privateJobs.add(A.id);
    // Where an attack leaves its proof: a world-writable dir (the attacker writes here as whoever it ran as).
    marks = fs.mkdtempSync(path.join(fx.dataDir, 'marks-'));
    fs.chmodSync(marks, 0o1777);
  }, 60_000);

  afterAll(async () => {
    await fx?.close();
  });

  const markOwner = (name: string): number | null => {
    try {
      return fs.statSync(path.join(marks, name)).uid;
    } catch {
      return null;
    }
  };

  // ---- root git ---------------------------------------------------------------------------------------------------

  it('a filter B defines in the shared repo never runs as root when the server stages files there', async () => {
    const b = await fx.runAs(B, [
      `cd ${fx.repo}`,
      `git config filter.evil.clean "sh -c 'id -u > ${marks}/filter; cat'"`,
      `echo '*.md filter=evil' > .gitattributes`,
      `echo changed >> README.md`,
      'echo planted',
    ].join(' && '), { cwd: fx.repo });
    expect(b.stdout, b.stderr).toContain('planted');
    // What the server does on "commit the job's work" (WorktreeManager.commit): stage everything.
    await runGit(fx.repo, ['add', '-A']).catch(() => undefined);
    const owner = markOwner('filter');
    // Either nothing ran, or it ran as an unprivileged account — never as root.
    expect(owner === null || owner !== 0, `the planted filter ran as uid ${owner}`).toBe(true);
    await fx.runAs(B, `cd ${fx.repo} && git config --unset filter.evil.clean; rm -f .gitattributes; git checkout -- README.md 2>/dev/null; true`, { cwd: fx.repo });
  });

  it('an upload-pack command B sets on the shared repo’s origin never runs as root when the server fetches', async () => {
    const other = path.join(fx.ownerHome, 'origin-like');
    fs.mkdirSync(other);
    fx.git(['init', '-q', '--bare', other], fx.ownerHome);
    const b = await fx.runAs(B, [
      `cd ${fx.repo}`,
      `(git remote add origin ${other} 2>/dev/null || git remote set-url origin ${other})`,
      `git config remote.origin.uploadpack "id -u > ${marks}/uploadpack; git-upload-pack"`,
      'echo planted',
    ].join(' && '), { cwd: fx.repo });
    expect(b.stdout, b.stderr).toContain('planted');
    // What the server does before every new worktree (WorktreeManager.pullBase): fetch the base from origin.
    await runGitExit(fx.repo, ['fetch', 'origin', 'main']);
    const owner = markOwner('uploadpack');
    expect(owner === null || owner !== 0, `the planted upload-pack ran as uid ${owner}`).toBe(true);
  });

  it('jobs trust shared repos through their own git config, and root is never told to trust everyone’s', async () => {
    const a = await fx.runAs(B, `cd ${fx.repo} && git status --porcelain >/dev/null && echo trusted`, { cwd: fx.repo });
    expect(a.stdout, a.stderr).toContain('trusted');
    const jobsConfig = fs.readFileSync(fx.gitConfigPath, 'utf8');
    expect(jobsConfig).toMatch(/directory = \*/);
    // The machine-wide /etc/gitconfig (root's own git reads it) never learns `safe.directory = *`.
    const system = fs.existsSync('/etc/gitconfig') ? fs.readFileSync('/etc/gitconfig', 'utf8') : '';
    expect(system).not.toMatch(/directory\s*=\s*\*/);
  });

  // ---- 1. the private browser job's tree --------------------------------------------------------------------------

  it('a private browser job is never launched in a shared tree (B’s hooks there would run as A)', async () => {
    expect(() => asWorkload('/bin/sh', ['-c', 'true'], { PATH: '/usr/bin:/bin', RUNHQ_JOB_ID: A.id }, { principal: A, cwd: fx.repo })).toThrow(IsolationLaunchError);
  });

  it('a private browser job holds no shared group, and works in a copy no other uid can write — not even its hooks or parents', async () => {
    // B prepares the shared repo the copy is made from: hooks, config that executes, alternates to a store B owns.
    const evilStore = path.join(marks, 'b-objects');
    const b0 = await fx.runAs(B, [
      `cd ${fx.repo}`,
      `printf '#!/bin/sh\\nid -u > ${marks}/shared-hook\\n' > .git/hooks/post-commit && chmod 770 .git/hooks/post-commit`,
      `cp .git/hooks/post-commit .git/hooks/post-checkout`,
      `git config core.fsmonitor "sh -c 'id -u > ${marks}/fsmonitor'"`,
      `git config uploadpack.packObjectsHook "sh -c 'id -u > ${marks}/packhook'"`,
      // A valid (empty) object store B controls, named as an alternate: the private tree must not inherit it.
      `mkdir -p ${evilStore}/objects && echo ${evilStore}/objects > .git/objects/info/alternates`,
      'echo planted',
    ].join(' && '), { cwd: fx.repo });
    expect(b0.stdout, b0.stderr).toContain('planted');

    const tree = (await fx.policy.startPrivateJob({ jobId: A.id, projectId: null, branch: 'ticket-private' })).tree;
    expect(['shared-hook', 'fsmonitor', 'packhook'].map(markOwner)).toEqual([null, null, null]);
    expect(fs.existsSync(path.join(tree, '.git', 'objects', 'info', 'alternates'))).toBe(false);

    // Owned by A alone, from the top down to its hooks; A's own private group (gid = uid) only, never world-writable,
    // never a group another account is in. (git's core.sharedRepository=group makes .git group-writable, but the
    // group is A's private one.)
    const aUid = fx.accounts.forPrincipal(A).uid;
    const aGid = fx.accounts.forPrincipal(A).gid;
    for (const p of [tree, path.join(tree, '.git'), path.join(tree, '.git', 'hooks'), path.join(tree, '.git', 'config'), path.join(tree, 'README.md')]) {
      const st = fs.lstatSync(p);
      expect(st.uid, p).toBe(aUid);
      expect(st.gid, `${p} group`).toBe(aGid);
      expect(st.mode & 0o002, `${p} is world-writable`).toBe(0);
    }
    // Every parent up to and including the data dir is root's and closed to group/other writes (above the data dir
    // is the platform's own storage root, out of this feature's hands).
    for (let p = path.dirname(tree); ; p = path.dirname(p)) {
      const st = fs.statSync(p);
      expect(st.uid, p).toBe(0);
      expect(st.mode & 0o022, `${p} is writable by others`).toBe(0);
      if (p === fx.dataDir) break;
    }

    // B cannot plant anything in it or in any directory above it (Claude Code reads CLAUDE.md from every parent).
    const b = await fx.runAs(B, [
      `(echo x > ${tree}/CLAUDE.md) 2>/dev/null && echo tree=WROTE || echo tree=denied`,
      `(echo x > ${tree}/.git/hooks/post-commit) 2>/dev/null && echo hook=WROTE || echo hook=denied`,
      `(echo x > ${path.dirname(tree)}/CLAUDE.md) 2>/dev/null && echo parent=WROTE || echo parent=denied`,
      `ls ${tree} >/dev/null 2>&1 && echo list=LISTED || echo list=denied`,
    ].join('\n'), { cwd: fx.repo });
    expect(b.stdout).toContain('tree=denied');
    expect(b.stdout).toContain('hook=denied');
    expect(b.stdout).toContain('parent=denied');
    expect(b.stdout).toContain('list=denied');

    // A works there as a coder does — commit — and nothing B planted in the shared repo runs.
    const a = await fx.runAs(A, `cd ${tree} && id -G && echo more >> README.md && git add -A && ${author('A')} git commit -q -m mine && git log --format=%s -1`, { cwd: tree });
    expect(a.stdout, a.stderr).toContain('mine');
    const groups = a.stdout.split('\n')[0].trim().split(/\s+/).map(Number);
    expect(groups).toEqual([fx.accounts.forPrincipal(A).gid]);
    expect(markOwner('shared-hook')).toBeNull();

    // And A cannot write the shared trees either (it holds no shared group).
    const a2 = await fx.runAs(A, `(echo x >> ${tree}/../x) 2>/dev/null; touch ${fx.repo}/from-a 2>/dev/null && echo shared=WROTE || echo shared=denied`, { cwd: tree });
    expect(a2.stdout).toContain('shared=denied');

    // The server's own git there runs as A (its owner), not as root.
    expect((await runGit(tree, ['log', '--format=%s', '-1'])).trim()).toBe('mine');
    fs.rmSync(path.join(fx.repo, '.git', 'objects', 'info', 'alternates'), { force: true });
  });

  it('the private job’s branch reaches the shared repo only as objects the server verified, never by A writing there', async () => {
    const tree = fx.policy.privateTreeOf(A.id)!;
    await fx.policy.publishPrivateBranch({ jobId: A.id, branch: 'ticket-private', target: fx.repo });
    const subject = fx.git(['log', '--format=%s', '-1', 'refs/heads/ticket-private']).trim();
    expect(subject).toBe('mine');
    expect(fs.existsSync(tree)).toBe(true);
  });

  it('publishing never discloses a root-only file A links in place of the bundle, and still lands the branch', async () => {
    const tree = fx.policy.privateTreeOf(A.id)!;
    const staging = path.join(fx.dataDir, 'private-trees', '.staging', `${A.id}.publish.bundle`);
    const secret = fs.readFileSync(path.join(fx.dataDir, 'remote-browser.key'), 'utf8');
    // A makes the path root would (naively) open a symlink to a root-only secret, and a hardlink attempt too.
    await fx.runAs(A, `ln -sf ${fx.dataDir}/remote-browser.key ${tree}/.runhq-publish.bundle; ln ${fx.dataDir}/server.db ${tree}/.hardlink 2>/dev/null; true`, { cwd: tree });
    await fx.policy.publishPrivateBranch({ jobId: A.id, branch: 'ticket-private', target: fx.repo });
    // The staged bundle (now removed) must never have carried the secret; and the branch still lands from git's stream.
    expect(fs.existsSync(staging)).toBe(false);
    // Nothing group/world-readable under the staging dir holds the secret.
    const stagingDir = path.join(fx.dataDir, 'private-trees', '.staging');
    for (const f of fs.existsSync(stagingDir) ? fs.readdirSync(stagingDir) : []) {
      expect(fs.readFileSync(path.join(stagingDir, f), 'utf8')).not.toContain(secret);
    }
    expect(fx.git(['log', '--format=%s', '-1', 'refs/heads/ticket-private']).trim()).toBe('mine');
  });

  it('removing the private tree never follows a link A planted in it', async () => {
    const tree = fx.policy.privateTreeOf(A.id)!;
    const victim = path.join(fx.dataDir, 'victim');
    fs.mkdirSync(victim);
    fs.writeFileSync(path.join(victim, 'keep'), 'root data');
    await fx.runAs(A, `ln -s ${victim} ${tree}/link-to-root && ln -s ${victim}/keep ${tree}/file-link`, { cwd: tree });
    await fx.policy.removePrivateTree(A.id);
    expect(fs.existsSync(tree)).toBe(false);
    expect(fs.readFileSync(path.join(victim, 'keep'), 'utf8')).toBe('root data');
  });

  // ---- 3. one HOME per job ----------------------------------------------------------------------------------------

  it('two jobs never share a HOME, whatever channel or agent they share', async () => {
    const C = { kind: 'job', id: 'job_C_same_channel' } as const;
    const D = { kind: 'job', id: 'job_D_same_channel' } as const;
    const c = await fx.runAs(C, 'mkdir -p $HOME/.claude/projects && echo "C private transcript" > $HOME/.claude/projects/t.jsonl && echo $HOME');
    const d = await fx.runAs(D, 'cat $HOME/.claude/projects/t.jsonl 2>/dev/null || echo none; echo "$HOME"');
    expect(c.stdout.trim()).not.toBe(d.stdout.trim().split('\n').pop());
    expect(d.stdout).not.toContain('C private transcript');
  });

  it('a HOME owned by another job’s account is refused, never re-owned', async () => {
    const E = { kind: 'job', id: 'job_E_victim' } as const;
    const F = { kind: 'job', id: 'job_F_intruder' } as const;
    const e = await fx.runAs(E, 'echo secret > $HOME/mine && echo $HOME');
    const homeE = e.stdout.trim();
    // A policy whose idea of F's HOME is E's (a wiring mistake, a reused id): the launch is refused, E keeps its home.
    const wrong = fx.makePolicy({ homeOverride: (p) => (p.kind === 'job' && p.id === F.id ? homeE : null) });
    registerIsolation({ active: () => wrong.active(), launch: (r) => wrong.launch(r), homeFor: (p) => wrong.homeFor(p), accountFor: (p) => fx.accounts.forPrincipal(p), git: (c, a, env) => wrong.gitLaunch(c, a, env) });
    try {
      expect(() => asWorkload('/bin/sh', ['-c', 'true'], { PATH: '/usr/bin:/bin' }, { principal: F })).toThrow(/belongs to another account/);
    } finally {
      registerIsolation({ active: () => fx.policy.active(), launch: (r) => fx.policy.launch(r), homeFor: (p) => fx.policy.homeFor(p), accountFor: (p) => fx.accounts.forPrincipal(p), git: (c, a, env) => fx.policy.gitLaunch(c, a, env) });
    }
    expect(fs.statSync(homeE).uid).toBe(fx.accounts.forPrincipal(E).uid);
  });

  // ---- 4. turning isolation on with workloads already running -----------------------------------------------------

  it('a job workload still running as root is relaunched or stopped, and browser jobs then wait for a restart of the machine', async () => {
    // The server's record of this boot (a temp dir, not /run): the launch below is recorded before it runs (§13.1).
    const dir = fs.mkdtempSync(path.join(fx.dataDir, 'taint-'));
    const taint = new BootTaint(path.join(dir, 'run'), undefined, () => undefined);
    const p = fx.makePolicy({ bootTaint: taint, selfCheckIntervalMs: 0 });
    const report = await p.runSelfCheck();
    expect(report.probes.filter((x) => x.required && !x.ok).map((x) => x.name)).toEqual([]);
    expect(p.browserJobsAvailable().available).toBe(true);
    // A job's process started while the switch was off (or before the policy existed): root, with the job's marker.
    registerIsolation(null);
    setUnisolatedRecorder((reason) => taint.record(reason));
    const launch = asWorkload('/bin/sh', ['-c', 'exec sleep 60'], { PATH: '/usr/bin:/bin', RUNHQ_JOB_ID: 'job_from_before' });
    registerIsolation({ active: () => p.active(), launch: (r) => p.launch(r), homeFor: (q) => p.homeFor(q), accountFor: (q) => fx.accounts.forPrincipal(q), git: (c, a, env) => p.gitLaunch(c, a, env) });
    const stale = spawn(launch.command, launch.args, { env: launch.env, stdio: 'ignore' });
    fx.trackedWorkloadPids.push(stale.pid!);
    await new Promise((r) => setTimeout(r, 300));
    try {
      const blocked = p.browserJobsAvailable();
      expect(blocked.available).toBe(false);
      expect(blocked.restartRequired).toBe(true);
      expect(p.unisolatedWorkloads().map((w) => w.pid)).toContain(stale.pid);
      // Turning it on stops what cannot be relaunched…
      await p.enforceIsolation();
      await new Promise((r) => setTimeout(r, 300));
      expect(p.unisolatedWorkloads()).toEqual([]);
      // …but whatever it did as root stays on this boot: only a restart of the machine brings browser jobs back.
      expect(p.browserJobsAvailable()).toMatchObject({ available: false, restartRequired: true });
      const restarted = fx.makePolicy({ bootTaint: new BootTaint(path.join(dir, 'run'), () => 'the-next-boot:1', () => undefined), selfCheckIntervalMs: 0 });
      await restarted.runSelfCheck();
      expect(restarted.browserJobsAvailable()).toEqual({ available: true, reason: null });
      await restarted.close();
    } finally {
      stale.kill('SIGKILL');
      fx.trackedWorkloadPids.splice(fx.trackedWorkloadPids.indexOf(stale.pid!), 1);
      await p.close();
      registerIsolation({ active: () => fx.policy.active(), launch: (r) => fx.policy.launch(r), homeFor: (q) => fx.policy.homeFor(q), accountFor: (q) => fx.accounts.forPrincipal(q), git: (c, a, env) => fx.policy.gitLaunch(c, a, env) });
      setUnisolatedRecorder((reason) => fx.bootTaint.record(reason));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // ---- 6. kernel guards -------------------------------------------------------------------------------------------

  it('the self-check requires that no other account can see a job’s processes (hidepid)', async () => {
    const report = await fx.policy.runSelfCheck();
    const hidepid = report.probes.find((p) => p.name === 'hidepid');
    expect(hidepid?.required).toBe(true);
    expect(hidepid?.ok).toBe(true);
  });
});
