import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WorktreeManager } from './WorktreeManager.js';
import { DeployCheckoutGuard } from './repo/DeployCheckoutGuard.js';

const execFileAsync = promisify(execFile);

/**
 * Drives WorktreeManager.create() against a REAL git repo + origin — the exact
 * path every new task takes to get its worktree.
 *
 * Regression (ticket e0100003): create() called pullBase(), SWALLOWED its failure,
 * and then cut the ticket branch from LOCAL `<base>`. So whenever the shared
 * checkout couldn't be fast-forwarded (the usual cause: an uncommitted local
 * change that collides with what landed), every new task silently started from
 * stale code — agents re-implemented work that had already merged and their PRs
 * came back conflicted. The staleness was invisible: nothing surfaced it.
 *
 * The branch a task starts from must be the freshest commit that loses nothing:
 * `origin/<base>` whenever local `<base>` is merely BEHIND it, and local `<base>`
 * only when it genuinely carries commits origin doesn't have.
 */
describe('WorktreeManager.create — start point (real git repo)', () => {
  let root: string;
  let origin: string;
  let checkout: string;
  let manager: WorktreeManager;

  const git = (cwd: string, ...args: string[]) => execFileAsync('git', args, { cwd });
  const sha = async (cwd: string, ref: string) => (await git(cwd, 'rev-parse', ref)).stdout.trim();

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wt-create-'));
    origin = path.join(root, 'origin.git');
    checkout = path.join(root, 'checkout');
    await fs.promises.mkdir(origin, { recursive: true });
    await git(origin, 'init', '-q', '--bare', '-b', 'main');

    // Seed origin/main.
    const seed = path.join(root, 'seed');
    await fs.promises.mkdir(seed, { recursive: true });
    await git(seed, 'init', '-q', '-b', 'main');
    await git(seed, 'config', 'user.email', 't@example.com');
    await git(seed, 'config', 'user.name', 'T');
    await fs.promises.writeFile(path.join(seed, 'app.js'), 'v1\n');
    await git(seed, 'add', '-A');
    await git(seed, 'commit', '-qm', 'base');
    await git(seed, 'remote', 'add', 'origin', origin);
    await git(seed, 'push', '-q', 'origin', 'main');

    await git(root, 'clone', '-q', origin, checkout);
    await git(checkout, 'config', 'user.email', 't@example.com');
    await git(checkout, 'config', 'user.name', 'T');

    // A PR merges on GitHub: origin/main advances. The local checkout is behind.
    await fs.promises.writeFile(path.join(seed, 'app.js'), 'v2 — the merged PR\n');
    await git(seed, 'commit', '-qam', 'merged PR');
    await git(seed, 'push', '-q', 'origin', 'main');

    manager = new WorktreeManager(path.join(root, 'worktrees'));
  });

  afterEach(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  it('starts the task branch at the merged tip even when the checkout cannot be fast-forwarded', async () => {
    // The shared checkout is dirty in the very file the merge changed, so the
    // base fast-forward CANNOT happen — precisely the state that used to make
    // every new task start from stale code.
    await fs.promises.writeFile(path.join(checkout, 'app.js'), 'uncommitted local edit\n');
    const staleLocal = await sha(checkout, 'main');

    const info = await manager.create('ticket-xyz', checkout, 'main');

    const originTip = await sha(checkout, 'origin/main');
    expect(originTip).not.toBe(staleLocal); // sanity: origin really did move
    // The task's worktree must sit on the MERGED code, not the stale local main.
    expect(info.headCommit).toBe(originTip);
    expect(await fs.promises.readFile(path.join(info.worktreePath, 'app.js'), 'utf8')).toBe('v2 — the merged PR\n');
    // ...and the user's uncommitted work in the shared checkout is untouched.
    expect(await fs.promises.readFile(path.join(checkout, 'app.js'), 'utf8')).toBe('uncommitted local edit\n');
  });

  it('keeps local-only commits: a diverged base still starts from LOCAL base', async () => {
    // The user committed to their local main without pushing (RunHQ workspaces
    // deploy from this checkout). Cutting from origin/main would silently drop
    // that work from every new task, so local base wins when it genuinely
    // carries commits origin does not have.
    await fs.promises.writeFile(path.join(checkout, 'local-only.js'), 'unpushed work\n');
    await git(checkout, 'add', '-A');
    await git(checkout, 'commit', '-qm', 'local-only commit');
    const localTip = await sha(checkout, 'main');

    const info = await manager.create('ticket-div', checkout, 'main');

    expect(info.headCommit).toBe(localTip);
    expect(fs.existsSync(path.join(info.worktreePath, 'local-only.js'))).toBe(true);
  });

  it('fast-forwards the shared checkout when it is clean (unchanged behavior)', async () => {
    const info = await manager.create('ticket-clean', checkout, 'main');

    const originTip = await sha(checkout, 'origin/main');
    expect(await sha(checkout, 'main')).toBe(originTip); // local base advanced too
    expect(info.headCommit).toBe(originTip);
  });

  /**
   * Regression (ticket-e0000040): a job started at 16:49 while a 68-minute
   * production deploy ran in the shared checkout. Creating the job's worktree
   * fast-forwarded the checkout (51e61c69 → 04dc12ed) under the deploy — the
   * base sync's `DeployCheckoutGuard` lease was never asked — so the rest of
   * the deploy ran scripts from the new commit, and the run was recorded as
   * shipping a commit it never built (three unshipped tickets marked Deployed).
   */
  it('leaves the checkout where a running deploy found it, and still starts the task at the merged tip', async () => {
    const guard = new DeployCheckoutGuard();
    manager.setCheckoutGuard(guard);
    guard.acquire('drun_live', checkout);
    const deployedTip = await sha(checkout, 'main');

    const info = await manager.create('ticket-during-deploy', checkout, 'main');

    const originTip = await sha(checkout, 'origin/main');
    expect(originTip).not.toBe(deployedTip); // sanity: origin really did move
    expect(await sha(checkout, 'main')).toBe(deployedTip);
    expect(await fs.promises.readFile(path.join(checkout, 'app.js'), 'utf8')).toBe('v1\n');
    expect(info.headCommit).toBe(originTip);

    // Once the deploy is over, starting a job moves the checkout again.
    guard.release('drun_live');
    await manager.create('ticket-after-deploy', checkout, 'main');
    expect(await sha(checkout, 'main')).toBe(originTip);
  });
});

/**
 * Regression (ticket e0100015): the configured base branch did not exist on the
 * remote at all. A project's stored GitHub default branch is a link-time
 * snapshot; when the repo was linked while empty, GitHub reported `main`, but
 * the first push created only `ticket-…` branches — so GitHub's real default
 * (HEAD) became a ticket branch, while the workspace kept branching from a
 * stale local `main` (an old prototype). A preview of that tree had no start
 * script and looped "Starting up…" forever.
 *
 * The freshest commit that loses nothing is the remote's ACTUAL default
 * branch: when the configured base doesn't resolve to an EXACT ref on the
 * remote, create() must resolve the remote's HEAD (`git ls-remote --symref
 * origin HEAD`) and cut from that — never silently from a stale local ref —
 * unless the local base carries commits the remote HEAD branch doesn't have
 * (the divergence guard from Finding 2 below), in which case local wins so
 * unpushed work is never silently dropped.
 *
 * Each test builds its own origin/seed/checkout from scratch (rather than a
 * shared `beforeEach`) because the three scenarios below need materially
 * different remote shapes — a shared fixture would force one of them to
 * accept a setup that doesn't actually match its regression.
 */
describe('WorktreeManager.create — configured base missing on the remote', () => {
  let root: string;
  let manager: WorktreeManager;

  const git = (cwd: string, ...args: string[]) => execFileAsync('git', args, { cwd });
  const sha = async (cwd: string, ref: string) => (await git(cwd, 'rev-parse', ref)).stdout.trim();

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wt-remotehead-'));
    manager = new WorktreeManager(path.join(root, 'worktrees'));
  });

  afterEach(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  it('cuts from the remote HEAD branch instead of a stale-but-ancestor local ref of the configured base', async () => {
    // Local `main` is genuinely BEHIND the remote's real default — an
    // ANCESTOR of it, not an unrelated orphan — the ordinary "PR merged
    // upstream, local checkout never advanced" shape, just with the added
    // wrinkle that the configured base name doesn't exist on the remote at
    // all (so resolveEffectiveBaseBranch's own divergence guard, not just
    // resolveStartPoint's, is what has to let this through).
    const origin = path.join(root, 'origin.git');
    const seed = path.join(root, 'seed');
    const checkout = path.join(root, 'checkout');
    await fs.promises.mkdir(origin, { recursive: true });
    await git(origin, 'init', '-q', '--bare', '-b', 'main');

    await fs.promises.mkdir(seed, { recursive: true });
    await git(seed, 'init', '-q', '-b', 'main');
    await git(seed, 'config', 'user.email', 't@example.com');
    await git(seed, 'config', 'user.name', 'T');
    await fs.promises.writeFile(path.join(seed, 'base.txt'), 'base\n');
    await git(seed, 'add', '-A');
    await git(seed, 'commit', '-qm', 'base commit');
    const baseSha = await sha(seed, 'HEAD');
    await git(seed, 'checkout', '-qb', 'ticket-real-default');
    await fs.promises.writeFile(path.join(seed, 'package.json'), '{"scripts":{"start":"node server.js"}}\n');
    await git(seed, 'add', '-A');
    await git(seed, 'commit', '-qm', 'the real app');
    await git(seed, 'remote', 'add', 'origin', origin);
    // Only the ticket branch is ever pushed — `main` never exists on the
    // remote at all.
    await git(seed, 'push', '-q', 'origin', 'ticket-real-default');
    await git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/ticket-real-default');

    await git(root, 'clone', '-q', origin, checkout);
    await git(checkout, 'config', 'user.email', 't@example.com');
    await git(checkout, 'config', 'user.name', 'T');
    // Local `main`: never fetched from origin (origin never had it as a ref),
    // but the commit it points to is already present locally as an ancestor
    // of the cloned ticket-real-default history, so this needs no network.
    await git(checkout, 'branch', 'main', baseSha);

    const info = await manager.create('baseline:tank_x', checkout, 'main');

    const realTip = await sha(checkout, 'origin/ticket-real-default');
    expect(info.headCommit).toBe(realTip);
    expect(fs.existsSync(path.join(info.worktreePath, 'package.json'))).toBe(true);
  });

  it('still uses the local base when the remote is gone (no HEAD to consult)', async () => {
    // Remote unreachable: the old fallback ("it's all we have") must survive.
    const origin = path.join(root, 'origin.git');
    const seed = path.join(root, 'seed');
    const checkout = path.join(root, 'checkout');
    await fs.promises.mkdir(origin, { recursive: true });
    await git(origin, 'init', '-q', '--bare', '-b', 'main');

    await fs.promises.mkdir(seed, { recursive: true });
    await git(seed, 'init', '-q', '-b', 'ticket-real-default');
    await git(seed, 'config', 'user.email', 't@example.com');
    await git(seed, 'config', 'user.name', 'T');
    await fs.promises.writeFile(path.join(seed, 'package.json'), '{"scripts":{"start":"node server.js"}}\n');
    await git(seed, 'add', '-A');
    await git(seed, 'commit', '-qm', 'the real app');
    await git(seed, 'remote', 'add', 'origin', origin);
    await git(seed, 'push', '-q', 'origin', 'ticket-real-default');
    await git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/ticket-real-default');

    await git(root, 'clone', '-q', origin, checkout);
    await git(checkout, 'config', 'user.email', 't@example.com');
    await git(checkout, 'config', 'user.name', 'T');
    await git(checkout, 'checkout', '-q', '--orphan', 'main');
    await git(checkout, 'rm', '-rfq', '.');
    await fs.promises.writeFile(path.join(checkout, 'prototype.js'), 'stale prototype\n');
    await git(checkout, 'add', '-A');
    await git(checkout, 'commit', '-qm', 'stale prototype');
    await git(checkout, 'checkout', '-q', 'ticket-real-default');

    await fs.promises.rm(origin, { recursive: true, force: true });
    const staleLocal = await sha(checkout, 'main');

    const info = await manager.create('ticket-offline', checkout, 'main');

    expect(info.headCommit).toBe(staleLocal);
    expect(fs.existsSync(path.join(info.worktreePath, 'prototype.js'))).toBe(true);
  });

  it('does not consult the remote HEAD when the configured base exists on the remote', async () => {
    // `origin/main` exists (exact ref), so step (b) of the new algorithm
    // returns immediately — the remote HEAD branch, and the divergence
    // guard, must never come into play, no matter how local `main` compares
    // to it. Local `main` is an unrelated orphan here specifically to prove
    // that: if the remote-HEAD path were mistakenly consulted anyway, an
    // orphan local base would trip its divergence guard and this test would
    // still pass for the WRONG reason, so the real assertion is the last
    // line below (never rerouted to the ticket branch at all).
    const origin = path.join(root, 'origin.git');
    const seed = path.join(root, 'seed');
    const checkout = path.join(root, 'checkout');
    await fs.promises.mkdir(origin, { recursive: true });
    await git(origin, 'init', '-q', '--bare', '-b', 'main');

    await fs.promises.mkdir(seed, { recursive: true });
    await git(seed, 'init', '-q', '-b', 'ticket-real-default');
    await git(seed, 'config', 'user.email', 't@example.com');
    await git(seed, 'config', 'user.name', 'T');
    await fs.promises.writeFile(path.join(seed, 'package.json'), '{"scripts":{"start":"node server.js"}}\n');
    await git(seed, 'add', '-A');
    await git(seed, 'commit', '-qm', 'the real app');
    await git(seed, 'remote', 'add', 'origin', origin);
    await git(seed, 'push', '-q', 'origin', 'ticket-real-default');
    await git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/ticket-real-default');
    // Push a `main` to the remote that differs from remote HEAD.
    await git(seed, 'checkout', '-qb', 'main');
    await fs.promises.writeFile(path.join(seed, 'main-marker.js'), 'real main\n');
    await git(seed, 'add', '-A');
    await git(seed, 'commit', '-qm', 'real main work');
    await git(seed, 'push', '-q', 'origin', 'main');

    await git(root, 'clone', '-q', origin, checkout);
    await git(checkout, 'config', 'user.email', 't@example.com');
    await git(checkout, 'config', 'user.name', 'T');
    await git(checkout, 'checkout', '-q', '--orphan', 'main');
    await git(checkout, 'rm', '-rfq', '.');
    await fs.promises.writeFile(path.join(checkout, 'prototype.js'), 'stale prototype\n');
    await git(checkout, 'add', '-A');
    await git(checkout, 'commit', '-qm', 'stale prototype');
    const staleLocal = await sha(checkout, 'main');

    const info = await manager.create('ticket-basewins', checkout, 'main');

    expect(info.headCommit).toBe(staleLocal);
    expect(fs.existsSync(path.join(info.worktreePath, 'prototype.js'))).toBe(true);
    // Never silently rerouted to the remote's HEAD branch.
    expect(info.headCommit).not.toBe(await sha(checkout, 'origin/ticket-real-default'));
  });
});

/**
 * Regression (ticket e0100015, Finding 1): resolveEffectiveBaseBranch used to
 * decide "the configured base exists on the remote" by checking whether the
 * LOCAL `refs/remotes/origin/<base>` tracking ref existed — but that ref
 * survives a branch being deleted or renamed on the remote after cloning: a
 * subsequent `git fetch origin <base>` simply FAILS (the branch is gone) and
 * does NOT prune the stale tracking ref. So the fallback to the remote's
 * actual default branch never ran, and every new worktree kept forking from
 * code that no longer exists anywhere on GitHub.
 */
describe('WorktreeManager.create — stale local tracking ref after a remote branch deletion (Finding 1)', () => {
  let root: string;
  let manager: WorktreeManager;

  const git = (cwd: string, ...args: string[]) => execFileAsync('git', args, { cwd });
  const sha = async (cwd: string, ref: string) => (await git(cwd, 'rev-parse', ref)).stdout.trim();

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wt-staleref-'));
    manager = new WorktreeManager(path.join(root, 'worktrees'));
  });

  afterEach(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  it('reroutes to the remote HEAD branch when origin/<base> is a stale tracking ref (the branch was deleted on the remote after cloning)', async () => {
    const origin = path.join(root, 'origin.git');
    const seed = path.join(root, 'seed');
    const checkout = path.join(root, 'checkout');
    await fs.promises.mkdir(origin, { recursive: true });
    await git(origin, 'init', '-q', '--bare', '-b', 'main');

    // `main` starts out real on the remote (HEAD's default), so cloning
    // picks up both a local `main` branch AND a `refs/remotes/origin/main`
    // tracking ref — exactly the shape a normal, healthy clone has.
    await fs.promises.mkdir(seed, { recursive: true });
    await git(seed, 'init', '-q', '-b', 'main');
    await git(seed, 'config', 'user.email', 't@example.com');
    await git(seed, 'config', 'user.name', 'T');
    await fs.promises.writeFile(path.join(seed, 'old.js'), 'old prototype, about to be retired\n');
    await git(seed, 'add', '-A');
    await git(seed, 'commit', '-qm', 'base commit');
    await git(seed, 'remote', 'add', 'origin', origin);
    await git(seed, 'push', '-q', 'origin', 'main');

    // `trunk` branches off `main` and becomes the repo's real ongoing work.
    await git(seed, 'checkout', '-qb', 'trunk');
    await fs.promises.writeFile(path.join(seed, 'package.json'), '{"scripts":{"start":"node server.js"}}\n');
    await git(seed, 'add', '-A');
    await git(seed, 'commit', '-qm', 'the real app');
    await git(seed, 'push', '-q', 'origin', 'trunk');

    // Clone WHILE `main` still exists on the remote — the checkout ends up
    // with a normal local `main` branch and a normal `origin/main` tracking
    // ref, same as any real clone.
    await git(root, 'clone', '-q', origin, checkout);
    await git(checkout, 'config', 'user.email', 't@example.com');
    await git(checkout, 'config', 'user.name', 'T');

    // NOW the remote's default branch is retired: HEAD moves to `trunk`
    // first (git refuses to delete the branch HEAD points at), then `main`
    // is deleted outright. `checkout`'s `refs/remotes/origin/main` is never
    // touched again — nothing runs a `fetch --prune` on it — so it lives on,
    // pointing at a commit that used to be, but no longer is, on the remote.
    await git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/trunk');
    await git(origin, 'branch', '-D', 'main');

    const info = await manager.create('ticket-staleref', checkout, 'main');

    const realTip = await sha(checkout, 'origin/trunk');
    expect(info.headCommit).toBe(realTip);
    expect(fs.existsSync(path.join(info.worktreePath, 'package.json'))).toBe(true);
  });
});

/**
 * Regression (ticket e0100015, Finding 2): once resolveEffectiveBaseBranch
 * reroutes to the remote's actual default branch, it must not do so blindly
 * — a RunHQ workspace's shared checkout can carry commits on the configured
 * base that were never pushed (the user commits directly to it; previews and
 * deploys run from it). Rerouting unconditionally to the remote HEAD branch
 * would silently fork every new worktree from a point that doesn't include
 * that unpushed work.
 */
describe('WorktreeManager.create — divergence guard preserves unpushed local commits (Finding 2)', () => {
  let root: string;
  let manager: WorktreeManager;

  const git = (cwd: string, ...args: string[]) => execFileAsync('git', args, { cwd });
  const sha = async (cwd: string, ref: string) => (await git(cwd, 'rev-parse', ref)).stdout.trim();

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wt-divergence-'));
    manager = new WorktreeManager(path.join(root, 'worktrees'));
  });

  afterEach(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  it('forks from LOCAL base when it carries a commit the remote HEAD branch does not have', async () => {
    const origin = path.join(root, 'origin.git');
    const seed = path.join(root, 'seed');
    const checkout = path.join(root, 'checkout');
    await fs.promises.mkdir(origin, { recursive: true });
    await git(origin, 'init', '-q', '--bare', '-b', 'main');

    // `main` never exists on the remote at all — the remote's real default
    // is an unrelated ticket branch.
    await fs.promises.mkdir(seed, { recursive: true });
    await git(seed, 'init', '-q', '-b', 'ticket-real-default');
    await git(seed, 'config', 'user.email', 't@example.com');
    await git(seed, 'config', 'user.name', 'T');
    await fs.promises.writeFile(path.join(seed, 'package.json'), '{"scripts":{"start":"node server.js"}}\n');
    await git(seed, 'add', '-A');
    await git(seed, 'commit', '-qm', 'the real app');
    await git(seed, 'remote', 'add', 'origin', origin);
    await git(seed, 'push', '-q', 'origin', 'ticket-real-default');
    await git(origin, 'symbolic-ref', 'HEAD', 'refs/heads/ticket-real-default');

    await git(root, 'clone', '-q', origin, checkout);
    await git(checkout, 'config', 'user.email', 't@example.com');
    await git(checkout, 'config', 'user.name', 'T');

    // Local `main`: an orphan branch carrying real, never-pushed work — NOT
    // an ancestor of the remote HEAD branch, so the divergence guard must
    // refuse to reroute away from it.
    await git(checkout, 'checkout', '-q', '--orphan', 'main');
    await git(checkout, 'rm', '-rfq', '.');
    await fs.promises.writeFile(path.join(checkout, 'local-work.js'), 'unpushed local work\n');
    await git(checkout, 'add', '-A');
    await git(checkout, 'commit', '-qm', 'local-only commit');
    const localTip = await sha(checkout, 'main');

    const info = await manager.create('ticket-div-guard', checkout, 'main');

    expect(info.headCommit).toBe(localTip);
    expect(fs.existsSync(path.join(info.worktreePath, 'local-work.js'))).toBe(true);
    expect(fs.existsSync(path.join(info.worktreePath, 'package.json'))).toBe(false);
  });
});
