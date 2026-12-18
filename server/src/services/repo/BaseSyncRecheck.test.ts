import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BaseBranchSyncedPayload } from '@runhq/server-protocol';
import { runGit } from '../git/gitExec.js';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import { BaseBranchSyncRegistry } from './BaseBranchSyncRegistry.js';
import { ProjectRepoService } from './ProjectRepoService.js';
import { BaseSyncRecheck, standingFailureResolved } from './BaseSyncRecheck.js';

const AUTHOR = ['-c', 'user.email=t@example.com', '-c', 'user.name=T'];

async function commit(dir: string, message: string, file: string, content: string) {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  await runGit(dir, ['add', '.']);
  await runGit(dir, [...AUTHOR, 'commit', '-m', message]);
}

/** (bare origin, seed clone standing in for GitHub, the workspace's shared checkout). */
async function makeTrio(root: string) {
  const bare = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(bare, { recursive: true });
  await runGit(bare, ['init', '--bare', '-b', 'main']);
  fs.mkdirSync(seed, { recursive: true });
  await runGit(seed, ['init', '-b', 'main']);
  await runGit(seed, ['remote', 'add', 'origin', bare]);
  await commit(seed, 'base', 'docs/ARCHITECTURE.md', 'v1\n');
  await runGit(seed, ['push', '-u', 'origin', 'main']);
  await runGit(root, ['clone', bare, workspace]);
  await runGit(workspace, ['config', 'user.email', 't@example.com']);
  await runGit(workspace, ['config', 'user.name', 'T']);
  return { seed, workspace };
}

function wire(workspace: string, baseBranch = 'main') {
  const bus = new ServerEventBus();
  const project = { startingFolder: workspace, baseBranch, github: { repoOwner: 'acme', repoName: 'app' } };
  const projects = { get: (id: string) => (id === 'p1' ? project : null) };
  const repo = new ProjectRepoService(projects);
  const registry = new BaseBranchSyncRegistry(bus, projects);
  const recheck = new BaseSyncRecheck(bus, registry, repo, { debounceMs: 20 });
  const seen: BaseBranchSyncedPayload[] = [];
  bus.on('base-branch:synced', (p) => seen.push(p));
  return { bus, repo, registry, recheck, seen };
}

describe('BaseSyncRecheck — a standing failure ends when the checkout is caught up by anyone', () => {
  let root: string;
  let recheck: BaseSyncRecheck | null = null;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'recheck-')); });
  afterEach(() => { recheck?.dispose(); recheck = null; fs.rmSync(root, { recursive: true, force: true }); });

  it('clears "local main wasn\'t updated" once a coder stashes, pulls and restores the blocking edit', async () => {
    // ticket-e0000049, as it happened on the workspace: a PR merged that also
    // touched docs/ARCHITECTURE.md, which carried uncommitted local work, so the
    // workspace's fast-forward was refused. The merged job's coder then saved
    // the edit, fast-forwarded main and put the edit back — and the chip still
    // said "Local main not updated" an hour later.
    const { seed, workspace } = await makeTrio(root);
    const w = wire(workspace);
    recheck = w.recheck;
    await commit(seed, 'merged PR', 'docs/ARCHITECTURE.md', 'v1\nfrom the PR\n');
    await runGit(seed, ['push', 'origin', 'main']);
    fs.writeFileSync(path.join(workspace, 'docs/ARCHITECTURE.md'), 'v1\nlocal work\n');

    const sync = await w.repo.syncBaseAfterMerge('p1', 'main');
    expect(sync).toEqual({ baseBranch: 'main', outcome: 'dirty', blockedPaths: ['docs/ARCHITECTURE.md'] });
    w.bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'pr_merged', sync, branch: 'ticket-e0000042' });
    expect(w.registry.get('p1')?.sync.outcome).toBe('dirty');

    // Nothing moved yet: the failure stands, nothing is announced.
    await new Promise((r) => setTimeout(r, 150));
    expect(w.seen.map((p) => p.sync.outcome)).toEqual(['dirty']);

    // The coder's fix, entirely outside RunHQ.
    await runGit(workspace, ['stash']);
    await runGit(workspace, ['merge', '--ff-only', 'origin/main']);
    await runGit(workspace, ['stash', 'pop']).catch(() => undefined); // conflicts are the coder's to resolve

    await vi.waitFor(() => expect(w.seen.map((p) => p.sync.outcome)).toEqual(['dirty', 'already_current']), { timeout: 5000 });
    // Announced as the same record's end — same job, so every surface drops it.
    expect(w.seen[1]).toEqual({ projectId: 'p1', trigger: 'pr_merged', branch: 'ticket-e0000042', sync: { baseBranch: 'main', outcome: 'already_current' } });
    expect(w.registry.get('p1')?.sync.outcome).toBe('already_current');
  });

  it('a fetch_failed is not ended by git activity over refs that already agree — only by a fetch that gets through and a local base that follows', async () => {
    // The refs agree from the start (origin/main is simply stale), so "local ==
    // origin" alone would end this failure on the first `git status`.
    const { seed, workspace } = await makeTrio(root);
    const w = wire(workspace);
    recheck = w.recheck;
    const url = (await runGit(workspace, ['remote', 'get-url', 'origin'])).trim();
    await runGit(workspace, ['remote', 'set-url', 'origin', path.join(root, 'unreachable.git')]);
    await commit(seed, 'merged PR', 'docs/ARCHITECTURE.md', 'v2\n');
    await runGit(seed, ['push', 'origin', 'main']);

    const sync = await w.repo.syncBaseAfterMerge('p1', 'main');
    expect(sync.outcome).toBe('fetch_failed');
    w.bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'push', sync });
    await new Promise((r) => setTimeout(r, 100)); // let the arm take its snapshot

    // Churn in the git dir that changes nothing: index refresh, a side branch, a commit on it.
    await runGit(workspace, ['status']);
    await runGit(workspace, ['checkout', '-q', '-b', 'side']);
    await commit(workspace, 'side work', 'side.txt', 'x');
    await runGit(workspace, ['checkout', '-q', 'main']);
    await new Promise((r) => setTimeout(r, 200));
    expect(w.seen.map((p) => p.sync.outcome)).toEqual(['fetch_failed']);
    // The on-demand read agrees: still failing.
    expect(await w.recheck.recheck('p1')).toBe('standing');

    // The network comes back and the user pulls by hand.
    await runGit(workspace, ['remote', 'set-url', 'origin', url]);
    await runGit(workspace, ['pull', '--ff-only', 'origin', 'main']);
    await vi.waitFor(() => expect(w.seen.map((p) => p.sync.outcome)).toEqual(['fetch_failed', 'already_current']), { timeout: 5000 });
  });

  it('watches a slash-named base whose ref directory does not exist yet', async () => {
    const { seed, workspace } = await makeTrio(root);
    await runGit(seed, ['push', 'origin', 'main:release/2.0']);
    await runGit(workspace, ['fetch', 'origin']);
    await runGit(workspace, ['branch', 'release/2.0', 'origin/release/2.0']);
    const w = wire(workspace, 'release/2.0');
    recheck = w.recheck;
    await runGit(seed, ['checkout', '-q', '-b', 'release/2.0']);
    await commit(seed, 'hotfix', 'hot.txt', 'fix');
    await runGit(seed, ['push', 'origin', 'release/2.0']);
    await runGit(workspace, ['fetch', 'origin']);
    // Not checked out, so a behind base is ff'd by `fetch .` — make it diverge instead to hold a failure.
    await runGit(workspace, ['checkout', '-q', 'release/2.0']);
    await commit(workspace, 'local-only', 'local.txt', 'l');
    await runGit(workspace, ['checkout', '-q', 'main']);
    const sync = await w.repo.syncBaseAfterMerge('p1', 'release/2.0');
    expect(sync.outcome).toBe('diverged');
    // Pack every ref and drop the loose-ref directories, as `git gc` does: the
    // base's own ref directory does not exist when the failure is armed.
    await runGit(workspace, ['pack-refs', '--all', '--prune']);
    fs.rmSync(path.join(workspace, '.git/refs/heads/release'), { recursive: true, force: true });
    fs.rmSync(path.join(workspace, '.git/refs/remotes/origin/release'), { recursive: true, force: true });
    expect(fs.existsSync(path.join(workspace, '.git/refs/heads/release'))).toBe(false);
    w.bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'push', sync });
    await new Promise((r) => setTimeout(r, 100));

    // Drop the local-only commit: point the base at origin's tip without checking it out.
    await runGit(workspace, ['update-ref', 'refs/heads/release/2.0', 'refs/remotes/origin/release/2.0']);
    await vi.waitFor(() => expect(w.seen.map((p) => p.sync.outcome)).toEqual(['diverged', 'already_current']), { timeout: 5000 });
  });

  it('a fetch_failed fixed before the recheck even armed is still seen as fixed', async () => {
    // Codex review: the baseline used to be read when the arm was taken, AFTER
    // the failure. A pull landing in that gap became the baseline itself, and
    // the warning could then never clear.
    const { seed, workspace } = await makeTrio(root);
    const w = wire(workspace);
    recheck = w.recheck;
    const url = (await runGit(workspace, ['remote', 'get-url', 'origin'])).trim();
    await runGit(workspace, ['remote', 'set-url', 'origin', path.join(root, 'unreachable.git')]);
    await commit(seed, 'merged PR', 'docs/ARCHITECTURE.md', 'v2\n');
    await runGit(seed, ['push', 'origin', 'main']);
    const sync = await w.repo.syncBaseAfterMerge('p1', 'main');
    expect(sync).toMatchObject({ outcome: 'fetch_failed', originTip: await runGit(workspace, ['rev-parse', 'origin/main']).then((o) => o.trim()) });

    // The pull lands before the failure is even reported.
    await runGit(workspace, ['remote', 'set-url', 'origin', url]);
    await runGit(workspace, ['pull', '--ff-only', 'origin', 'main']);
    w.bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'push', sync });

    await vi.waitFor(() => expect(w.seen.map((p) => p.sync.outcome)).toEqual(['fetch_failed', 'already_current']), { timeout: 5000 });
  });

  it('a relinked or repointed project lets go of the old checkout, and its failure there is judged on its own baseline', async () => {
    const bus = new ServerEventBus();
    const project = { id: 'p1', startingFolder: '/a', baseBranch: 'main', github: { repoOwner: 'acme', repoName: 'app' } };
    const registry = new BaseBranchSyncRegistry(bus, { get: () => project });
    const refsByFolder: Record<string, { local: string; remote: string }> = { '/a': { local: 'xa', remote: 'xa' }, '/b': { local: 'xb', remote: 'xb' } };
    const closed: string[] = [];
    recheck = new BaseSyncRecheck(bus, registry, {
      baseRefs: async () => refsByFolder[project.startingFolder],
      gitDirs: async () => ({ gitDir: root, commonDir: root }),
    }, { debounceMs: 5, watch: () => { const at = project.startingFolder; return { close: () => closed.push(at) }; } });
    const failed = (originTip: string) => ({ baseBranch: 'main', outcome: 'fetch_failed' as const, error: 'Could not resolve host: github.com', originTip });

    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'push', sync: failed('xa') });
    await new Promise((r) => setTimeout(r, 30)); // armed on /a
    project.startingFolder = '/b';
    bus.emit('project:change', project as never, 'updated');
    // Released on the update itself, not on some later change in /a.
    expect(closed).toEqual(['/a']);

    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'push', sync: failed('xb') });
    await new Promise((r) => setTimeout(r, 30));
    // /b's origin never moved off the tip its own failed fetch left: not over.
    expect(await recheck.recheck('p1')).toBe('standing');
    expect(registry.get('p1')?.sync.outcome).toBe('fetch_failed');
  });

  it('recheck() answers with the same rule, says when nothing stands, and stops watching once the failure is over', async () => {
    const closes: string[] = [];
    const bus = new ServerEventBus();
    const project = { startingFolder: '/x', baseBranch: 'main', github: { repoOwner: 'acme', repoName: 'app' } };
    const registry = new BaseBranchSyncRegistry(bus, { get: () => project });
    let refs = { local: 'a', remote: 'b' };
    recheck = new BaseSyncRecheck(bus, registry, {
      baseRefs: async () => refs,
      gitDirs: async () => ({ gitDir: root, commonDir: root }),
    }, { debounceMs: 5, watch: (dir) => ({ close: () => closes.push(dir) }) });

    // Nothing measured yet (a workspace that just started): not evidence of anything.
    expect(await recheck.recheck('p1')).toBe('unknown');
    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'push', sync: { baseBranch: 'main', outcome: 'diverged' } });
    expect(await recheck.recheck('p1')).toBe('standing');
    refs = { local: 'b', remote: 'b' };
    expect(await recheck.recheck('p1')).toBe('resolved');
    expect(registry.get('p1')?.sync.outcome).toBe('already_current');
    expect(closes).toContain(root);
    // Nothing stands any more — the verdict a stale "Sync in a job" gets.
    expect(await recheck.recheck('p1')).toBe('none');
  });

  it('a repeat that moves the fetch_failed baseline mid-read is not judged against refs read before it', async () => {
    // Codex review: refs read as b/b; meanwhile a repeated failed fetch records
    // originTip c. "b !== c" must not read as "a fetch got through since".
    const bus = new ServerEventBus();
    const project = { startingFolder: '/x', baseBranch: 'main', github: { repoOwner: 'acme', repoName: 'app' } };
    const registry = new BaseBranchSyncRegistry(bus, { get: () => project });
    const failed = (originTip: string) => ({ baseBranch: 'main', outcome: 'fetch_failed' as const, error: 'Could not resolve host', originTip });
    recheck = new BaseSyncRecheck(bus, registry, {
      baseRefs: async () => {
        bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'push', sync: failed('c') });
        return { local: 'b', remote: 'b' };
      },
      gitDirs: async () => null,
    });
    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'push', sync: failed('a') });
    const seen: string[] = [];
    bus.on('base-branch:synced', (p) => seen.push(p.sync.outcome));

    expect(await recheck.recheck('p1')).toBe('standing');
    expect(seen).toEqual(['fetch_failed']); // only the repeat — no clear
    expect(registry.get('p1')?.sync).toMatchObject({ outcome: 'fetch_failed', originTip: 'c' });
  });

  it('two rechecks racing announce the clear once', async () => {
    const bus = new ServerEventBus();
    const project = { startingFolder: '/x', baseBranch: 'main', github: { repoOwner: 'acme', repoName: 'app' } };
    const registry = new BaseBranchSyncRegistry(bus, { get: () => project });
    recheck = new BaseSyncRecheck(bus, registry, {
      baseRefs: async () => ({ local: 'b', remote: 'b' }),
      gitDirs: async () => null,
    });
    bus.emit('base-branch:synced', { projectId: 'p1', trigger: 'push', sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['a'] } });
    const seen: string[] = [];
    bus.on('base-branch:synced', (p) => seen.push(p.sync.outcome));
    expect((await Promise.all([recheck.recheck('p1'), recheck.recheck('p1')])).sort()).toEqual(['none', 'resolved']);
    expect(seen).toEqual(['already_current']);
  });
});

describe('standingFailureResolved', () => {
  const agree = (x: string) => ({ local: x, remote: x });

  it('a failure measured with local behind origin is over once the two agree', () => {
    for (const outcome of ['dirty', 'diverged', 'checked_out_elsewhere', 'merge_failed'] as const) {
      expect(standingFailureResolved({ baseBranch: 'main', outcome }, agree('b'))).toBe(true);
      expect(standingFailureResolved({ baseBranch: 'main', outcome }, { local: 'a', remote: 'b' })).toBe(false);
    }
  });

  it('unknown refs are never evidence the failure is over', () => {
    expect(standingFailureResolved({ baseBranch: 'main', outcome: 'dirty' }, null)).toBe(false);
  });

  it('fetch_failed is over only once origin moved off the tip the failed fetch left and local followed', () => {
    const failed = { baseBranch: 'main', outcome: 'fetch_failed' as const, originTip: 'a' };
    // The refs typically already agree — against the origin the fetch could not refresh.
    expect(standingFailureResolved(failed, agree('a'))).toBe(false);
    expect(standingFailureResolved(failed, { local: 'a', remote: 'b' })).toBe(false);
    expect(standingFailureResolved(failed, agree('b'))).toBe(true);
    // There was no origin/main at all when it failed: one that exists now was fetched.
    expect(standingFailureResolved({ baseBranch: 'main', outcome: 'fetch_failed' }, agree('b'))).toBe(true);
  });
});
