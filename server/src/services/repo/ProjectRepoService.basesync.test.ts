import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGit } from '../git/gitExec.js';
import { ProjectRepoService } from './ProjectRepoService.js';

function lookup(map: Record<string, { startingFolder?: string | null }>) {
  return { get: (id: string) => map[id] ?? null };
}

const AUTHOR = ['-c', 'user.email=t@example.com', '-c', 'user.name=T'];

async function commit(dir: string, message: string, file = 'f.txt', content = 'x') {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  await runGit(dir, ['add', '.']);
  await runGit(dir, [...AUTHOR, 'commit', '-m', message]);
}

/**
 * Build a (bare origin, seed clone, workspace clone) trio. The seed clone is how
 * we simulate "the PR merged on GitHub" — committing + pushing from `seed`
 * advances `origin/main` so the workspace's local main falls behind, exactly as
 * a UI merge leaves it.
 */
async function makeTrio(root: string) {
  const bare = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(bare, { recursive: true });
  await runGit(bare, ['init', '--bare', '-b', 'main']);

  fs.mkdirSync(seed, { recursive: true });
  await runGit(seed, ['init', '-b', 'main']);
  await runGit(seed, ['remote', 'add', 'origin', bare]);
  await commit(seed, 'base commit', 'base.txt', 'base');
  await runGit(seed, ['push', '-u', 'origin', 'main']);

  await runGit(root, ['clone', bare, workspace]);
  // Give the clone a committer identity for any local merges.
  await runGit(workspace, ['config', 'user.email', 't@example.com']);
  await runGit(workspace, ['config', 'user.name', 'T']);
  return { bare, seed, workspace };
}

/** Simulate the merge landing on GitHub: advance origin/main via the seed clone. */
async function advanceOrigin(seed: string, file = 'merged.txt', content = 'merged') {
  await commit(seed, 'merged from PR', file, content);
  await runGit(seed, ['push', 'origin', 'main']);
}

async function headOf(dir: string, ref: string) {
  return (await runGit(dir, ['rev-parse', ref])).trim();
}

describe('ProjectRepoService.syncBaseAfterMerge', () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'basesync-')); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('fast-forwards the local base when it is checked out and clean', async () => {
    const { seed, workspace } = await makeTrio(root);
    await advanceOrigin(seed);
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    const result = await svc.syncBaseAfterMerge('p1', 'main');

    expect(result).toEqual({ baseBranch: 'main', outcome: 'fast_forwarded' });
    expect(await headOf(workspace, 'main')).toBe(await headOf(workspace, 'origin/main'));
    // The merged file is now on disk in the workspace.
    expect(fs.existsSync(path.join(workspace, 'merged.txt'))).toBe(true);
  });

  it('fast-forwards past non-colliding untracked files (the common workspace state)', async () => {
    // Workspaces almost always carry untracked files (agent scratch, build
    // output). They must NOT block a clean fast-forward — only tracked changes
    // or a real file collision do.
    const { seed, workspace } = await makeTrio(root);
    await advanceOrigin(seed, 'merged.txt', 'merged'); // incoming commit touches merged.txt only
    fs.writeFileSync(path.join(workspace, 'scratch.local'), 'agent scratch');
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    const result = await svc.syncBaseAfterMerge('p1', 'main');

    expect(result).toEqual({ baseBranch: 'main', outcome: 'fast_forwarded' });
    expect(await headOf(workspace, 'main')).toBe(await headOf(workspace, 'origin/main'));
    // The untracked file is preserved.
    expect(fs.readFileSync(path.join(workspace, 'scratch.local'), 'utf8')).toBe('agent scratch');
  });

  it('reports dirty when an incoming file would overwrite an untracked file', async () => {
    const { seed, workspace } = await makeTrio(root);
    await advanceOrigin(seed, 'collide.txt', 'from origin'); // origin adds collide.txt
    const before = await headOf(workspace, 'main');
    // The same path exists locally as an untracked file — a fast-forward would
    // clobber it, so git refuses and we report dirty rather than lose work.
    fs.writeFileSync(path.join(workspace, 'collide.txt'), 'local untracked');
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    const result = await svc.syncBaseAfterMerge('p1', 'main');

    expect(result).toEqual({ baseBranch: 'main', outcome: 'dirty', blockedPaths: ['collide.txt'] });
    expect(await headOf(workspace, 'main')).toBe(before);
    expect(fs.readFileSync(path.join(workspace, 'collide.txt'), 'utf8')).toBe('local untracked');
  });

  it('fast-forwards a dirty checkout when the merge does not touch the dirty files', async () => {
    // THE common workspace state: the shared checkout permanently carries an
    // uncommitted tracked change (a regenerated lockfile, a build artifact, a
    // dirty submodule) that has nothing to do with what was merged. Git
    // fast-forwards straight past it — refusing here would nag the user after
    // every single merge for a merge that applies perfectly well.
    const { seed, workspace } = await makeTrio(root);
    await advanceOrigin(seed, 'merged.txt', 'merged'); // incoming commit touches merged.txt only
    fs.writeFileSync(path.join(workspace, 'base.txt'), 'local edit');
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    const result = await svc.syncBaseAfterMerge('p1', 'main');

    expect(result).toEqual({ baseBranch: 'main', outcome: 'fast_forwarded' });
    // The merge landed...
    expect(await headOf(workspace, 'main')).toBe(await headOf(workspace, 'origin/main'));
    expect(fs.existsSync(path.join(workspace, 'merged.txt'))).toBe(true);
    // ...and the uncommitted local edit is still there, untouched.
    expect(fs.readFileSync(path.join(workspace, 'base.txt'), 'utf8')).toBe('local edit');
  });

  it('reports dirty (naming the blocking paths) when the merge would overwrite local edits', async () => {
    const { seed, workspace } = await makeTrio(root);
    // The merge changes base.txt — the very file with uncommitted local work.
    await advanceOrigin(seed, 'base.txt', 'from the merged PR');
    const before = await headOf(workspace, 'main');
    fs.writeFileSync(path.join(workspace, 'base.txt'), 'local edit');
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    const result = await svc.syncBaseAfterMerge('p1', 'main');

    // Git refuses — this one genuinely needs a human — and we say exactly why.
    expect(result).toEqual({ baseBranch: 'main', outcome: 'dirty', blockedPaths: ['base.txt'] });
    // Branch pointer unchanged; the local edit survives.
    expect(await headOf(workspace, 'main')).toBe(before);
    expect(fs.readFileSync(path.join(workspace, 'base.txt'), 'utf8')).toBe('local edit');
    // But origin/main WAS refreshed so the user can reconcile manually.
    expect(await headOf(workspace, 'origin/main')).not.toBe(before);
  });

  it('fast-forwards the base pointer without touching a dirty feature branch', async () => {
    const { seed, workspace } = await makeTrio(root);
    // Move off main onto a feature branch with uncommitted work.
    await runGit(workspace, ['checkout', '-b', 'feature']);
    fs.writeFileSync(path.join(workspace, 'wip.txt'), 'in progress');
    await advanceOrigin(seed);
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    const result = await svc.syncBaseAfterMerge('p1', 'main');

    expect(result).toEqual({ baseBranch: 'main', outcome: 'fast_forwarded' });
    // Local main advanced to the merged tip...
    expect(await headOf(workspace, 'main')).toBe(await headOf(workspace, 'origin/main'));
    // ...while the feature branch's uncommitted work is completely untouched.
    expect((await runGit(workspace, ['branch', '--show-current'])).trim()).toBe('feature');
    expect(fs.readFileSync(path.join(workspace, 'wip.txt'), 'utf8')).toBe('in progress');
    // The merged file did NOT leak onto the feature working tree.
    expect(fs.existsSync(path.join(workspace, 'merged.txt'))).toBe(false);
  });

  it('never drops uncommitted work when the merge DELETES the file it lives in', async () => {
    // The nastiest shape of the collision: the merged PR removes a file the user
    // has uncommitted edits in. Attempting the fast-forward must not take the
    // deletion — git refuses, and we surface it rather than losing the work.
    const { seed, workspace } = await makeTrio(root);
    await runGit(seed, ['rm', '-q', 'base.txt']);
    await runGit(seed, [...AUTHOR, 'commit', '-m', 'merged PR deletes base.txt']);
    await runGit(seed, ['push', 'origin', 'main']);
    const before = await headOf(workspace, 'main');
    fs.writeFileSync(path.join(workspace, 'base.txt'), 'precious uncommitted work');
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    const result = await svc.syncBaseAfterMerge('p1', 'main');

    expect(result).toEqual({ baseBranch: 'main', outcome: 'dirty', blockedPaths: ['base.txt'] });
    expect(await headOf(workspace, 'main')).toBe(before);
    expect(fs.readFileSync(path.join(workspace, 'base.txt'), 'utf8')).toBe('precious uncommitted work');
  });

  it('never lets the merge silently clobber an IGNORED local file', async () => {
    // Git protects UNTRACKED files from being overwritten by a checkout — but NOT
    // ignored ones; it treats those as expendable and flattens them. The workspace's
    // real `.env` (the user's API keys, written by RunHQ and git-ignored) lives in
    // that checkout, as does every locally-generated build artifact. If the merged
    // commits carry a tracked file at one of those paths, a plain fast-forward
    // destroys the local one with no error and no way back. Git won't stop it, so
    // we must: refuse, and name the path.
    const { seed, workspace } = await makeTrio(root);
    fs.writeFileSync(path.join(workspace, '.gitignore'), '.env\n');
    await runGit(workspace, ['add', '.gitignore']);
    await runGit(workspace, [...AUTHOR, 'commit', '-m', 'ignore .env']);
    await runGit(workspace, ['push', 'origin', 'main']);
    await runGit(seed, ['pull', '-q', 'origin', 'main']);
    // The workspace's live secrets — ignored, untracked, irreplaceable.
    fs.writeFileSync(path.join(workspace, '.env'), 'ANTHROPIC_API_KEY=sk-real-secret\n');
    // The merged PR force-adds a tracked `.env` (a template someone committed).
    fs.writeFileSync(path.join(seed, '.env'), 'ANTHROPIC_API_KEY=placeholder\n');
    await runGit(seed, ['add', '-f', '.env']);
    await runGit(seed, [...AUTHOR, 'commit', '-m', 'commit a .env template']);
    await runGit(seed, ['push', 'origin', 'main']);
    const before = await headOf(workspace, 'main');
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    const result = await svc.syncBaseAfterMerge('p1', 'main');

    expect(result).toEqual({ baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] });
    expect(await headOf(workspace, 'main')).toBe(before);
    // THE assertion: the secrets are still there.
    expect(fs.readFileSync(path.join(workspace, '.env'), 'utf8')).toBe('ANTHROPIC_API_KEY=sk-real-secret\n');
  });

  it('catches a directory/file collision the path intersection alone would miss', async () => {
    // Incoming `dist/bundle.js` vs a local untracked FILE named `dist`: the paths
    // never string-match, but git still cannot create the directory.
    const { seed, workspace } = await makeTrio(root);
    await advanceOrigin(seed, 'dist/bundle.js', 'built');
    fs.writeFileSync(path.join(workspace, 'dist'), 'a file, not a directory');
    const before = await headOf(workspace, 'main');
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    const result = await svc.syncBaseAfterMerge('p1', 'main');

    expect(result).toEqual({ baseBranch: 'main', outcome: 'dirty', blockedPaths: ['dist'] });
    expect(await headOf(workspace, 'main')).toBe(before);
    expect(fs.readFileSync(path.join(workspace, 'dist'), 'utf8')).toBe('a file, not a directory');
  });

  it('does NOT invent a collision when the merge turns a tracked directory into a tracked file', async () => {
    // Git tracks FILES, never directory entries — so a naive "incoming path exists
    // on disk but isn't in ls-files" check flags the local `dist/` DIRECTORY as
    // untracked and blocks a merge git would have applied happily. That would put
    // the modal back in the user's face on a perfectly clean checkout: the exact
    // nag this ticket exists to kill. A false positive here is worse than no guard.
    const { seed, workspace } = await makeTrio(root);
    await commit(seed, 'add dist dir', 'dist/old.js', 'old');
    await runGit(seed, ['push', 'origin', 'main']);
    await runGit(workspace, ['pull', '-q', 'origin', 'main']);
    // The merge replaces the tracked `dist/` directory with a tracked FILE `dist`.
    await runGit(seed, ['rm', '-q', 'dist/old.js']);
    fs.writeFileSync(path.join(seed, 'dist'), 'now a file');
    await runGit(seed, ['add', 'dist']);
    await runGit(seed, [...AUTHOR, 'commit', '-m', 'dist becomes a file']);
    await runGit(seed, ['push', 'origin', 'main']);
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    const result = await svc.syncBaseAfterMerge('p1', 'main');

    expect(result).toEqual({ baseBranch: 'main', outcome: 'fast_forwarded' });
    expect(await headOf(workspace, 'main')).toBe(await headOf(workspace, 'origin/main'));
    expect(fs.readFileSync(path.join(workspace, 'dist'), 'utf8')).toBe('now a file');
  });

  it('blocks an ignored file inside a directory the merge starts tracking', async () => {
    // The other side of the same coin: the local `build/` directory is ignored
    // build output, and the merge starts committing `build/app.js`. Git would
    // overwrite the local one without a word.
    const { seed, workspace } = await makeTrio(root);
    fs.writeFileSync(path.join(workspace, '.gitignore'), 'build/\n');
    await runGit(workspace, ['add', '.gitignore']);
    await runGit(workspace, [...AUTHOR, 'commit', '-m', 'ignore build']);
    await runGit(workspace, ['push', 'origin', 'main']);
    await runGit(seed, ['pull', '-q', 'origin', 'main']);
    fs.mkdirSync(path.join(workspace, 'build'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'build', 'app.js'), 'my local build');

    fs.mkdirSync(path.join(seed, 'build'), { recursive: true });
    fs.writeFileSync(path.join(seed, 'build', 'app.js'), 'committed build');
    await runGit(seed, ['add', '-f', 'build/app.js']);
    await runGit(seed, [...AUTHOR, 'commit', '-m', 'commit the build']);
    await runGit(seed, ['push', 'origin', 'main']);
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    const result = await svc.syncBaseAfterMerge('p1', 'main');

    expect(result).toEqual({ baseBranch: 'main', outcome: 'dirty', blockedPaths: ['build/app.js'] });
    expect(fs.readFileSync(path.join(workspace, 'build', 'app.js'), 'utf8')).toBe('my local build');
  });

  it('never lets the merge delete untracked work inside a SUBMODULE it replaces', async () => {
    // `git ls-files --others -- <dir>` returns NOTHING for a tracked submodule: git
    // does not descend into another repository. So asking git "is there unversioned
    // content in here?" answers "no" for the one directory shape where the answer is
    // unknowable from the outside — and the merge then removes the submodule, taking
    // whatever the user left inside it. The check has to look at the FILESYSTEM, not
    // just at git's index.
    const { seed, workspace } = await makeTrio(root);
    const sub = path.join(root, 'sub-origin');
    fs.mkdirSync(sub, { recursive: true });
    await runGit(sub, ['init', '-q', '-b', 'main']);
    await commit(sub, 'sub init', 'lib.js', 'lib');

    const add = ['-c', 'protocol.file.allow=always'];
    await runGit(seed, [...add, 'submodule', 'add', '-q', sub, 'vendor']);
    await runGit(seed, [...AUTHOR, 'commit', '-m', 'add submodule']);
    await runGit(seed, ['push', 'origin', 'main']);
    await runGit(workspace, ['pull', '-q', 'origin', 'main']);
    await runGit(workspace, [...add, 'submodule', 'update', '-q', '--init']);
    // The user's own file, living inside the submodule's working tree.
    fs.writeFileSync(path.join(workspace, 'vendor', 'notes.local'), 'PRECIOUS local work');

    // The merged PR drops the submodule and commits a plain file at that path.
    await runGit(seed, ['rm', '-q', 'vendor']);
    fs.writeFileSync(path.join(seed, 'vendor'), 'now a plain file');
    await runGit(seed, ['add', 'vendor']);
    await runGit(seed, [...AUTHOR, 'commit', '-m', 'submodule becomes a file']);
    await runGit(seed, ['push', 'origin', 'main']);
    const before = await headOf(workspace, 'main');
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    const result = await svc.syncBaseAfterMerge('p1', 'main');

    expect(result).toEqual({ baseBranch: 'main', outcome: 'dirty', blockedPaths: ['vendor'] });
    expect(await headOf(workspace, 'main')).toBe(before);
    // THE assertion: the file inside the submodule is still there.
    expect(fs.readFileSync(path.join(workspace, 'vendor', 'notes.local'), 'utf8')).toBe('PRECIOUS local work');
  });

  it('fast-forwards a routine SUBMODULE BUMP even though the submodule dir is dirty', async () => {
    // The everyday submodule case: origin advances the gitlink (a pointer to a new
    // commit), and the local submodule working tree is dirty with build output — which
    // it ALWAYS is (node_modules, dist). A gitlink bump does not touch the submodule
    // working tree, so git fast-forwards cleanly; blocking it would nag every submodule
    // user on every bump — the exact regression this ticket exists to remove.
    const { seed, workspace } = await makeTrio(root);
    // A submodule origin with two commits, v1 and v2.
    const subOrigin = path.join(root, 'sub.git');
    await runGit(root, ['init', '-q', '--bare', '-b', 'main', 'sub.git']);
    const subWork = path.join(root, 'subwork');
    fs.mkdirSync(subWork, { recursive: true });
    await runGit(subWork, ['init', '-q', '-b', 'main']);
    await commit(subWork, 'sub v1', 'lib.js', 'v1');
    const subV1 = (await runGit(subWork, ['rev-parse', 'HEAD'])).trim();
    await commit(subWork, 'sub v2', 'lib.js', 'v2');
    const subV2 = (await runGit(subWork, ['rev-parse', 'HEAD'])).trim();
    await runGit(subWork, ['remote', 'add', 'origin', subOrigin]);
    await runGit(subWork, ['push', '-q', 'origin', 'main']);

    const allow = ['-c', 'protocol.file.allow=always'];
    // Add the submodule to origin/main at v1.
    await runGit(seed, [...allow, 'submodule', 'add', '-q', subOrigin, 'libs/foo']);
    await runGit(seed, ['-C', path.join(seed, 'libs/foo'), 'checkout', '-q', subV1]);
    await runGit(seed, ['add', 'libs/foo']);
    await runGit(seed, [...AUTHOR, 'commit', '-m', 'add submodule at v1']);
    await runGit(seed, ['push', 'origin', 'main']);
    await runGit(workspace, ['pull', '-q', 'origin', 'main']);
    await runGit(workspace, [...allow, 'submodule', 'update', '-q', '--init']);
    // Dirt inside the submodule working tree — the universal state.
    fs.writeFileSync(path.join(workspace, 'libs/foo', 'build.log'), 'output');

    // Land a routine gitlink bump v1 → v2 on origin/main (set the gitlink directly,
    // the robust way — no dependency on the submodule's own remote wiring).
    await runGit(seed, ['update-index', '--cacheinfo', `160000,${subV2},libs/foo`]);
    await runGit(seed, [...AUTHOR, 'commit', '-m', 'bump submodule to v2']);
    await runGit(seed, ['push', 'origin', 'main']);
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    const result = await svc.syncBaseAfterMerge('p1', 'main');

    expect(result).toEqual({ baseBranch: 'main', outcome: 'fast_forwarded' });
    expect(await headOf(workspace, 'main')).toBe(await headOf(workspace, 'origin/main'));
    // The dirt inside the submodule is untouched.
    expect(fs.readFileSync(path.join(workspace, 'libs/foo', 'build.log'), 'utf8')).toBe('output');
  });

  it('never deletes a nested repo whose OBJECT STORE lives inside it (an embedded .git)', async () => {
    // A `.git` DIRECTORY means the repository itself is in there: its objects, its
    // refs, its unpushed commits. Deleting the directory deletes the repository —
    // and a clean `git status` inside it says NOTHING about that, because the data at
    // risk was never in the working tree. (A modern submodule uses a `.git` FILE
    // pointing at the parent's `.git/modules/<name>`, which the merge doesn't touch —
    // that one is safe, and only working-tree dirt matters.)
    const { seed, workspace } = await makeTrio(root);
    await advanceOrigin(seed, 'vendor', 'the merge puts a file here');

    // A nested repo in the workspace, fully committed and clean, with a local-only commit.
    const nested = path.join(workspace, 'vendor');
    fs.mkdirSync(nested, { recursive: true });
    await runGit(nested, ['init', '-q', '-b', 'main']);
    await commit(nested, 'work that exists nowhere else', 'thesis.txt', 'irreplaceable');
    expect((await runGit(nested, ['status', '--porcelain'])).trim()).toBe(''); // clean!
    const nestedHead = (await runGit(nested, ['rev-parse', 'HEAD'])).trim();

    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));
    const result = await svc.syncBaseAfterMerge('p1', 'main');

    expect(result).toEqual({ baseBranch: 'main', outcome: 'dirty', blockedPaths: ['vendor'] });
    // The nested repository — and the commit that exists nowhere else — survives.
    expect((await runGit(nested, ['rev-parse', 'HEAD'])).trim()).toBe(nestedHead);
    expect(fs.readFileSync(path.join(nested, 'thesis.txt'), 'utf8')).toBe('irreplaceable');
  });

  it('reports an operational git failure as merge_failed — NOT as "you have uncommitted changes"', async () => {
    // A required clean/smudge filter that cannot run (the classic: Git LFS assets
    // in a game repo, on a machine where lfs is not installed) makes the merge
    // fail for a reason that has nothing to do with the user's uncommitted work.
    // Telling them "commit or stash your changes, then pull" sends them chasing a
    // problem they do not have. Say what actually broke.
    const { seed, workspace } = await makeTrio(root);
    await advanceOrigin(seed, 'asset.bin', 'binary-ish');
    fs.writeFileSync(path.join(workspace, '.git', 'info', 'attributes'), '*.bin filter=lfs\n');
    await runGit(workspace, ['config', 'filter.lfs.required', 'true']);
    await runGit(workspace, ['config', 'filter.lfs.smudge', 'this-binary-does-not-exist']);
    const before = await headOf(workspace, 'main');
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    const result = await svc.syncBaseAfterMerge('p1', 'main');

    expect(result.outcome).toBe('merge_failed');
    expect(result.error).toBeTruthy();
    expect(await headOf(workspace, 'main')).toBe(before);
  });

  it('reports already_current when the local base is already at the origin tip', async () => {
    const { workspace } = await makeTrio(root);
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    const result = await svc.syncBaseAfterMerge('p1', 'main');

    expect(result).toEqual({ baseBranch: 'main', outcome: 'already_current' });
  });

  it('reports diverged when the local base has commits not on origin', async () => {
    const { seed, workspace } = await makeTrio(root);
    await advanceOrigin(seed);
    // Local main gains its OWN commit → not a fast-forward of origin/main.
    await commit(workspace, 'local-only commit', 'local.txt', 'local');
    const before = await headOf(workspace, 'main');
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    const result = await svc.syncBaseAfterMerge('p1', 'main');

    expect(result).toEqual({ baseBranch: 'main', outcome: 'diverged' });
    expect(await headOf(workspace, 'main')).toBe(before);
  });

  it('serialises concurrent syncs of one project: the second waits, then finds the base current', async () => {
    // One merge on GitHub reaches the workspace up to three times at once — the
    // in-app merge path, the `push` webhook to the base branch, and the
    // `pull_request` (merged) webhook. Run unserialised against ONE checkout,
    // two `git fetch` / `merge --ff-only` pairs race for the same ref and index
    // locks and the loser reports a phantom `merge_failed` / `fetch_failed` for
    // a merge that applied perfectly well.
    const { seed, workspace } = await makeTrio(root);
    await advanceOrigin(seed);
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    const [first, second] = await Promise.all([
      svc.syncBaseAfterMerge('p1', 'main'),
      svc.syncBaseAfterMerge('p1', 'main'),
    ]);

    expect(first).toEqual({ baseBranch: 'main', outcome: 'fast_forwarded' });
    expect(second).toEqual({ baseBranch: 'main', outcome: 'already_current' });
    expect(await headOf(workspace, 'main')).toBe(await headOf(workspace, 'origin/main'));
  });

  it('rides out a momentary index.lock (another git process in the checkout) instead of reporting merge_failed', async () => {
    // The project checkout is a working directory people and agents run git in.
    // A sync that lands while one of them holds `index.lock` for a moment used
    // to fail outright — and, now that failures are broadcast, would pin a
    // "local main wasn't updated" alert on every viewer for a merge that would
    // have applied a second later.
    const { seed, workspace } = await makeTrio(root);
    await advanceOrigin(seed);
    const lock = path.join(workspace, '.git', 'index.lock');
    fs.writeFileSync(lock, '');
    setTimeout(() => fs.rmSync(lock, { force: true }), 400);
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    const result = await svc.syncBaseAfterMerge('p1', 'main');

    expect(result).toEqual({ baseBranch: 'main', outcome: 'fast_forwarded' });
    expect(await headOf(workspace, 'main')).toBe(await headOf(workspace, 'origin/main'));
  });

  it('gives up on a lock that is not released, reporting merge_failed with git\'s reason', async () => {
    const { seed, workspace } = await makeTrio(root);
    await advanceOrigin(seed);
    const before = await headOf(workspace, 'main');
    fs.writeFileSync(path.join(workspace, '.git', 'index.lock'), '');
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    const result = await svc.syncBaseAfterMerge('p1', 'main');

    expect(result).toMatchObject({ baseBranch: 'main', outcome: 'merge_failed' });
    expect((result as { error?: string }).error).toMatch(/index\.lock/);
    expect(await headOf(workspace, 'main')).toBe(before);
  });

  it('reports not_a_repo for a plain (non-git) folder', async () => {
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain, { recursive: true });
    fs.writeFileSync(path.join(plain, 'index.html'), 'hi');
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: plain } }));

    const result = await svc.syncBaseAfterMerge('p1', 'main');

    expect(result).toEqual({ baseBranch: 'main', outcome: 'not_a_repo' });
  });

  it('leaves the base untouched when it is checked out in another worktree', async () => {
    const { seed, workspace } = await makeTrio(root);
    await advanceOrigin(seed);
    // Move the main checkout onto a feature branch, then park `main` in a linked
    // worktree so `main` is checked out ONLY in the sibling worktree.
    await runGit(workspace, ['checkout', '-b', 'feature']);
    const wt = path.join(root, 'wt-main');
    await runGit(workspace, ['worktree', 'add', wt, 'main']);
    const before = await headOf(workspace, 'main');
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    const result = await svc.syncBaseAfterMerge('p1', 'main');

    expect(result).toEqual({ baseBranch: 'main', outcome: 'checked_out_elsewhere' });
    // Pointer untouched (would corrupt the sibling worktree's index otherwise).
    expect(await headOf(workspace, 'main')).toBe(before);
  });
});

describe('ProjectRepoService.baseRefs / gitDirs', () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'basecur-')); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('reads local main behind origin/main after a refused fast-forward, and equal once it is applied', async () => {
    const { seed, workspace } = await makeTrio(root);
    await advanceOrigin(seed, 'collide.txt', 'from origin');
    fs.writeFileSync(path.join(workspace, 'collide.txt'), 'local untracked');
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));
    expect((await svc.syncBaseAfterMerge('p1', 'main')).outcome).toBe('dirty');

    const behind = await svc.baseRefs('p1', 'main');
    expect(behind).toEqual({ local: await headOf(workspace, 'main'), remote: await headOf(workspace, 'origin/main') });
    expect(behind!.local).not.toBe(behind!.remote);

    // The user clears the collision and pulls by hand.
    fs.rmSync(path.join(workspace, 'collide.txt'));
    await runGit(workspace, ['merge', '--ff-only', 'origin/main']);
    const current = await svc.baseRefs('p1', 'main');
    expect(current!.local).toBe(current!.remote);
    const dotGit = path.join(workspace, '.git');
    expect(await svc.gitDirs('p1')).toEqual({ gitDir: dotGit, commonDir: dotGit });

    // A linked worktree: its own git dir under the common one.
    const linked = path.join(root, 'linked');
    await runGit(workspace, ['worktree', 'add', '-q', linked, '-b', 'side']);
    const svc2 = new ProjectRepoService(lookup({ p3: { startingFolder: linked } }));
    expect(await svc2.gitDirs('p3')).toEqual({ gitDir: path.join(dotGit, 'worktrees', 'linked'), commonDir: dotGit });
  });

  it('is null (unknown) for a folder that is not a repo or a base that has no remote-tracking ref', async () => {
    const { workspace } = await makeTrio(root);
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain);
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace }, p2: { startingFolder: plain } }));
    expect(await svc.baseRefs('p2', 'main')).toBeNull();
    expect(await svc.baseRefs('p1', 'no-such-branch')).toBeNull();
    expect(await svc.gitDirs('p2')).toBeNull();
  });
});
