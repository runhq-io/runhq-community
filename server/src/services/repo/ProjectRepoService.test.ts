import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGit } from '../git/gitExec.js';
import { ProjectRepoService, RepoNoFolderError } from './ProjectRepoService.js';

function lookup(map: Record<string, { startingFolder?: string | null }>) {
  return { get: (id: string) => map[id] ?? null };
}

async function commit(dir: string, message: string, file = 'f.txt', content = 'x') {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  await runGit(dir, ['add', '.']);
  await runGit(dir, ['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-m', message]);
}

describe('ProjectRepoService — status + init', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-svc-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('throws RepoNoFolderError when the project has no startingFolder', async () => {
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: null } }));
    await expect(svc.getStatus('p1')).rejects.toBeInstanceOf(RepoNoFolderError);
  });

  it('reports isGitRepo=false and isEmpty=true for an empty plain folder', async () => {
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: dir } }));
    const status = await svc.getStatus('p1');
    expect(status).toEqual({ isGitRepo: false, currentBranch: null, head: null, isEmpty: true });
  });

  it('reports isGitRepo=false and isEmpty=false for a folder with files but no git', async () => {
    fs.writeFileSync(path.join(dir, 'index.html'), '<h1>hi</h1>');
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: dir } }));
    const status = await svc.getStatus('p1');
    expect(status).toEqual({ isGitRepo: false, currentBranch: null, head: null, isEmpty: false });
  });

  it('init makes the folder a git repo on the main branch', async () => {
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: dir } }));
    await svc.init('p1');
    const status = await svc.getStatus('p1');
    expect(status.isGitRepo).toBe(true);
    expect(status.currentBranch).toBe('main');
    expect(status.head).toBeNull();
  });

  it('reports current branch and head after a commit', async () => {
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: dir } }));
    await svc.init('p1');
    await commit(dir, 'first');
    const status = await svc.getStatus('p1');
    expect(status.isGitRepo).toBe(true);
    expect(status.currentBranch).toBe('main');
    expect(status.head).toMatch(/^[0-9a-f]{40}$/);
  });

  it('reports the folder GitHub origin when one is configured', async () => {
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: dir } }));
    await svc.init('p1');
    await runGit(dir, ['remote', 'add', 'origin', 'https://github.com/octo/app.git']);
    const status = await svc.getStatus('p1');
    expect(status.githubOrigin).toEqual({ owner: 'octo', repo: 'app' });
  });

  it('githubOrigin is null when the folder has no origin remote', async () => {
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: dir } }));
    await svc.init('p1');
    const status = await svc.getStatus('p1');
    expect(status.githubOrigin).toBeNull();
  });

  it('githubOrigin is null when origin is not a GitHub remote', async () => {
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: dir } }));
    await svc.init('p1');
    await runGit(dir, ['remote', 'add', 'origin', 'https://gitlab.com/octo/app.git']);
    const status = await svc.getStatus('p1');
    expect(status.githubOrigin).toBeNull();
  });

  it('detects a GitHub origin behind a custom SSH host alias that resolves to github.com', async () => {
    // The real bug: per-deploy-key remotes use `git@<alias>:owner/repo.git`
    // where `<alias>` maps to `HostName github.com` in ~/.ssh/config. The alias
    // resolver stands in for that SSH config so the test is deterministic.
    const resolver = async (host: string) => (host === 'github-work' ? 'github.com' : null);
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: dir } }), undefined, undefined, resolver);
    await svc.init('p1');
    await runGit(dir, ['remote', 'add', 'origin', 'git@github-work:acme/widgets.git']);
    const status = await svc.getStatus('p1');
    expect(status.githubOrigin).toEqual({ owner: 'acme', repo: 'widgets' });
  });

  it('githubOrigin is null when a custom SSH alias does NOT resolve to github.com', async () => {
    const resolver = async () => 'gitlab.com';
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: dir } }), undefined, undefined, resolver);
    await svc.init('p1');
    await runGit(dir, ['remote', 'add', 'origin', 'git@my-gitlab:octo/app.git']);
    const status = await svc.getStatus('p1');
    expect(status.githubOrigin).toBeNull();
  });
});

describe('ProjectRepoService — branches + commits', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-svc2-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('returns empty commit list for an unborn repo', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await svc.init('p');
    expect(await svc.listCommits('p', { limit: 10 })).toEqual([]);
  });

  it('lists commits newest-first with parsed fields', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await svc.init('p');
    await commit(dir, 'first commit');
    await commit(dir, 'second commit', 'g.txt', 'y');

    const commits = await svc.listCommits('p', { limit: 10 });
    expect(commits).toHaveLength(2);
    expect(commits[0].subject).toBe('second commit');
    expect(commits[1].subject).toBe('first commit');
    expect(commits[0].author).toBe('T');
    expect(commits[0].email).toBe('t@example.com');
    expect(commits[0].sha).toMatch(/^[0-9a-f]{40}$/);
    expect(commits[0].shortSha).toBe(commits[0].sha.slice(0, commits[0].shortSha.length));
    expect(commits[0].parents).toEqual([commits[1].sha]);
    expect(typeof commits[0].timestamp).toBe('number');
  });

  it('respects the limit', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await svc.init('p');
    await commit(dir, 'c1'); await commit(dir, 'c2', 'b'); await commit(dir, 'c3', 'c');
    expect(await svc.listCommits('p', { limit: 2 })).toHaveLength(2);
  });

  it('returns empty branches (not an error) for a plain non-git folder', async () => {
    // A folder that exists but isn't a git repo must resolve to an empty branch
    // list — `git branch --show-current` fails here, and leaving it unguarded
    // surfaced a 500 the client could only render as an indefinite spinner.
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await expect(svc.listBranches('p')).resolves.toEqual({ current: null, branches: [] });
  });

  it('lists branches with the current one flagged', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await svc.init('p');
    await commit(dir, 'first');
    await runGit(dir, ['branch', 'feature/x']);
    const result = await svc.listBranches('p');
    expect(result.current).toBe('main');
    expect(result.branches.map((b) => b.name).sort()).toEqual(['feature/x', 'main']);
  });

  it('parses committer name/email distinct from author', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await svc.init('p');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
    await runGit(dir, ['add', '.']);
    await runGit(dir, [
      '-c', 'user.email=claude@example.com', '-c', 'user.name=Claude',
      'commit', '-m', 'co-authored', '--author=Jordan <jordan@example.com>',
    ]);
    const commits = await svc.listCommits('p', { limit: 1 });
    expect(commits[0].author).toBe('Jordan');
    expect(commits[0].email).toBe('jordan@example.com');
    expect(commits[0].committer).toBe('Claude');
    expect(commits[0].committerEmail).toBe('claude@example.com');
  });

  it('attaches per-commit change stats from --shortstat', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await svc.init('p');
    await commit(dir, 'add file', 'a.txt', 'line1\nline2\nline3\n');
    await commit(dir, 'replace lines', 'a.txt', 'line1\nchanged\n');

    const commits = await svc.listCommits('p', { limit: 10 });
    expect(commits).toHaveLength(2);
    // newest first: replaced 2 lines with 1 in the same file
    expect(commits[0].stats).toEqual({ filesChanged: 1, additions: 1, deletions: 2 });
    // the initial commit only adds
    expect(commits[1].stats).toEqual({ filesChanged: 1, additions: 3, deletions: 0 });
  });

  it('leaves stats undefined for merge commits (git emits no shortstat line)', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await svc.init('p');
    await commit(dir, 'base');
    await runGit(dir, ['checkout', '-b', 'feature']);
    await commit(dir, 'on feature', 'g.txt', 'y');
    await runGit(dir, ['checkout', 'main']);
    await commit(dir, 'on main', 'h.txt', 'z');
    await runGit(dir, [
      '-c', 'user.email=t@example.com', '-c', 'user.name=T',
      'merge', '--no-ff', '-m', 'merge feature', 'feature',
    ]);

    const commits = await svc.listCommits('p', { limit: 10 });
    const merge = commits.find((c) => c.parents.length === 2);
    expect(merge).toBeDefined();
    expect(merge!.stats).toBeUndefined();
    // non-merge commits around it still get stats
    const regular = commits.find((c) => c.subject === 'on main');
    expect(regular!.stats).toEqual({ filesChanged: 1, additions: 1, deletions: 0 });
  });

  it('is not confused by a commit subject that looks like a shortstat line', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await svc.init('p');
    await commit(dir, '3 files changed, 9 insertions(+), 9 deletions(-)');
    const commits = await svc.listCommits('p', { limit: 10 });
    expect(commits).toHaveLength(1);
    expect(commits[0].subject).toBe('3 files changed, 9 insertions(+), 9 deletions(-)');
    expect(commits[0].stats).toEqual({ filesChanged: 1, additions: 1, deletions: 0 });
  });

  it('lists branches with last-updated time, most-recent first', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await svc.init('p');
    // Force distinct committer dates so the sort order is deterministic —
    // %(committerdate:unix) is second-granular, so two commits in the same
    // wall-clock second would tie and make the order assertion flaky.
    // runGit inherits process.env, so GIT_COMMITTER_DATE applies to the commit.
    process.env.GIT_COMMITTER_DATE = '2020-01-01T00:00:00';
    await commit(dir, 'on main');               // main (older)
    await runGit(dir, ['checkout', '-b', 'feature']);
    process.env.GIT_COMMITTER_DATE = '2021-01-01T00:00:00';
    await commit(dir, 'on feature', 'g.txt', 'y'); // feature (newer)
    delete process.env.GIT_COMMITTER_DATE;

    const result = await svc.listBranches('p');
    expect(result.current).toBe('feature');
    expect(result.branches.map((b) => b.name)).toEqual(['feature', 'main']);
    for (const b of result.branches) {
      expect(typeof b.updatedAt).toBe('number');
      expect(b.updatedAt).toBeGreaterThan(0);
    }
    expect(result.branches[0].updatedAt).toBeGreaterThanOrEqual(result.branches[1].updatedAt);
  });
});

describe('ProjectRepoService — commit diff', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-svc3-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('rejects a non-sha-looking ref', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await svc.init('p');
    await expect(svc.getCommitDiff('p', 'HEAD; rm -rf /')).rejects.toThrow(/invalid/i);
  });

  it('returns numstat file list and a unified patch for a commit', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await svc.init('p');
    await commit(dir, 'add file', 'src/a.txt', 'line1\nline2\n');
    const [head] = await svc.listCommits('p', { limit: 1 });

    const diff = await svc.getCommitDiff('p', head.sha);
    expect(diff.sha).toBe(head.sha);
    expect(diff.files).toEqual([{ path: 'src/a.txt', added: 2, deleted: 0 }]);
    expect(diff.patch).toContain('+line1');
    expect(diff.patch).toContain('src/a.txt');
  });
});

describe('ProjectRepoService — branch summary', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-svc4-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('summarizes a feature branch vs its base (ahead/behind + aggregate stats)', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await svc.init('p');
    await runGit(dir, ['branch', '-m', 'master']); // give it a base the resolver finds
    await commit(dir, 'base', 'base.txt', 'b\n');

    await runGit(dir, ['checkout', '-b', 'feature']);
    await commit(dir, 'feat 1', 'a.txt', 'l1\nl2\n');
    await commit(dir, 'feat 2', 'a.txt', 'l1\nl2\nl3\n'); // touches a.txt again → must NOT double-count

    // base advances after the branch point → feature is also 1 behind.
    await runGit(dir, ['checkout', 'master']);
    await commit(dir, 'base 2', 'base.txt', 'b\nb2\n');

    const summary = await svc.getBranchSummary('p', 'feature');
    expect(summary.branch).toBe('feature');
    expect(summary.baseBranch).toBe('master');
    expect(summary.ahead).toBe(2);
    expect(summary.behind).toBe(1);
    // a.txt was touched by two commits but is ONE changed file in the aggregate diff.
    expect(summary.stats).toEqual({ filesChanged: 1, additions: 3, deletions: 0 });
    expect(summary.createdBy).toBe('T');
    expect(summary.createdAt).toBeGreaterThan(0);
    expect(summary.updatedAt).toBeGreaterThan(0);
    expect(summary.isCurrent).toBe(false);
    // Genuinely-unmerged work: its patches are not on base.
    expect(summary.mergedIntoBase).toBe(false);
    expect(summary.mergedIntoBaseAt).toBeNull(); // not in base → no land time
  });

  it('reports mergedIntoBaseAt as the merge-commit time when the branch lands in base', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await svc.init('p');
    await runGit(dir, ['branch', '-m', 'master']);
    await commit(dir, 'base', 'base.txt', 'b\n');

    await runGit(dir, ['checkout', '-b', 'feature']);
    await commit(dir, 'feat work', 'a.txt', 'l1\nl2\n');

    // Merge the branch into base via a real merge commit — the branch tip is now
    // a literal ancestor of base, so the merge commit's committer time IS the
    // authoritative "time of merge" the header badge must show.
    await runGit(dir, ['checkout', 'master']);
    await runGit(dir, [
      '-c', 'user.email=t@example.com', '-c', 'user.name=T',
      'merge', '--no-ff', '--no-edit', 'feature',
    ]);
    const mergeCt = Number((await runGit(dir, ['log', '-1', '--format=%ct', 'master'])).trim()) * 1000;

    const summary = await svc.getBranchSummary('p', 'feature');
    // Fully merged → 0 commits ahead AND landed: the merge commit on base is the
    // evidence, and it pins the land time. `mergedIntoBase` reports the landing,
    // not the divergence — a 0-ahead branch that got here through a merge is the
    // single commonest merged branch there is, and the header's "Already merged"
    // chip (which stands in for the Merge button once the work is in) reads this.
    expect(summary.ahead).toBe(0);
    expect(summary.mergedIntoBase).toBe(true);
    expect(summary.mergedIntoBaseAt).toBe(mergeCt);

    // And it stays pinned to that same merge commit even as base advances.
    await commit(dir, 'later base work', 'c.txt', 'c\n');
    expect((await svc.getBranchSummary('p', 'feature')).mergedIntoBaseAt).toBe(mergeCt);
  });

  it('flags mergedIntoBase when the branch was cherry-picked onto base (distinct SHAs)', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await svc.init('p');
    await runGit(dir, ['branch', '-m', 'master']);
    await commit(dir, 'base', 'base.txt', 'b\n');

    await runGit(dir, ['checkout', '-b', 'feature']);
    await commit(dir, 'feat work', 'a.txt', 'l1\nl2\n');

    // Land the SAME change on master via cherry-pick, then re-commit so it gets a
    // DISTINCT sha (different message + committer date) — exactly the "merged it
    // myself elsewhere" case where the branch tip is not an ancestor of base.
    await runGit(dir, ['checkout', 'master']);
    await runGit(dir, ['cherry-pick', '--no-commit', 'feature']);
    await runGit(dir, [
      '-c', 'user.email=t@example.com', '-c', 'user.name=T',
      'commit', '--date=2020-01-01T00:00:00', '-m', 'land feature work on master',
    ]);

    const summary = await svc.getBranchSummary('p', 'feature');
    expect(summary.baseBranch).toBe('master');
    expect(summary.ahead).toBe(1); // tip is NOT a literal ancestor of base…
    expect(summary.mergedIntoBase).toBe(true); // …but its patch IS already on base.
    // Distinct-SHA land (cherry-pick/squash): no ancestry path from tip to base,
    // so we can't pin an exact land time — callers fall back to the PR's own.
    expect(summary.mergedIntoBaseAt).toBeNull();

    // And it stays true even after base advances with unrelated work.
    await commit(dir, 'unrelated', 'c.txt', 'c\n');
    expect((await svc.getBranchSummary('p', 'feature')).mergedIntoBase).toBe(true);
  });

  it('mergedIntoBase is false for a branch with no unique commits — 0-ahead alone is not a landing', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await svc.init('p');
    await runGit(dir, ['branch', '-m', 'master']);
    await commit(dir, 'base', 'base.txt', 'b\n');
    await runGit(dir, ['checkout', '-b', 'feature']); // never diverges

    const summary = await svc.getBranchSummary('p', 'feature');
    expect(summary.ahead).toBe(0);
    expect(summary.mergedIntoBase).toBe(false);
  });

  it('flags conflictsWithBase when the branch and base edit the same lines divergently', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await svc.init('p');
    await runGit(dir, ['branch', '-m', 'master']);
    await commit(dir, 'base', 'f.txt', 'a\nb\nc\n');

    await runGit(dir, ['checkout', '-b', 'feature']);
    await commit(dir, 'branch edit', 'f.txt', 'a\nBRANCH\nc\n');

    // Base diverges on the SAME line → a real merge conflict.
    await runGit(dir, ['checkout', 'master']);
    await commit(dir, 'base edit', 'f.txt', 'a\nMASTER\nc\n');

    const summary = await svc.getBranchSummary('p', 'feature');
    expect(summary.mergedIntoBase).toBe(false);
    expect(summary.conflictsWithBase).toBe(true);
  });

  it('conflictsWithBase is false when the branch merges cleanly into base', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await svc.init('p');
    await runGit(dir, ['branch', '-m', 'master']);
    await commit(dir, 'base', 'f.txt', 'a\nb\nc\n');

    await runGit(dir, ['checkout', '-b', 'feature']);
    await commit(dir, 'branch adds a new file', 'newfile.txt', 'hello\n');

    // Base advances on an UNRELATED file → no conflict.
    await runGit(dir, ['checkout', 'master']);
    await commit(dir, 'base edits its own file', 'other.txt', 'x\n');

    const summary = await svc.getBranchSummary('p', 'feature');
    expect(summary.mergedIntoBase).toBe(false);
    expect(summary.conflictsWithBase).toBe(false);
  });

  it('conflictsWithBase is null for an already-merged branch (nothing to merge)', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await svc.init('p');
    await runGit(dir, ['branch', '-m', 'master']);
    await commit(dir, 'base', 'base.txt', 'b\n');
    await runGit(dir, ['checkout', '-b', 'feature']);
    await commit(dir, 'feat', 'a.txt', 'l1\n');
    // Land the same patch on master with a distinct sha (cherry-pick) → the work
    // is already in base (mergedIntoBase) even though the tip isn't an ancestor.
    await runGit(dir, ['checkout', 'master']);
    await runGit(dir, ['cherry-pick', '--no-commit', 'feature']);
    await runGit(dir, ['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '--date=2020-01-01T00:00:00', '-m', 'land feature']);

    const summary = await svc.getBranchSummary('p', 'feature');
    expect(summary.mergedIntoBase).toBe(true);
    expect(summary.conflictsWithBase).toBeNull(); // skipped — no conflict to surface
  });

  it('reports no divergence for the base branch itself', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await svc.init('p');
    await runGit(dir, ['branch', '-m', 'master']);
    await commit(dir, 'root', 'r.txt', 'r\n');

    const summary = await svc.getBranchSummary('p', 'master');
    expect(summary.baseBranch).toBeNull();
    expect(summary.stats).toBeUndefined();
    expect(summary.ahead).toBeNull();
    expect(summary.behind).toBeNull();
    expect(summary.mergedIntoBase).toBeNull(); // no base to compare against
    expect(summary.createdBy).toBe('T'); // attributed to the root commit
    expect(summary.isCurrent).toBe(true);
  });

  it('honours an explicit base branch over auto-detection', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await svc.init('p');
    await commit(dir, 'main root', 'm.txt', 'm\n'); // on `main`
    await runGit(dir, ['checkout', '-b', 'develop']);
    await commit(dir, 'dev work', 'd.txt', 'd\n');

    const summary = await svc.getBranchSummary('p', 'develop', { baseBranch: 'main' });
    expect(summary.baseBranch).toBe('main');
    expect(summary.ahead).toBe(1);
    expect(summary.stats).toEqual({ filesChanged: 1, additions: 1, deletions: 0 });
  });

  it('rejects a malformed branch name', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: dir } }));
    await svc.init('p');
    await expect(svc.getBranchSummary('p', 'feature; rm -rf /')).rejects.toThrow(/invalid/i);
  });
});

/**
 * `getBranchHeadSha` is what makes a stored PR audit re-usable or stale, so it
 * must answer the question GitHub would: what commit does the REMOTE have?
 * Anything the coder has not pushed is invisible to GitHub, and therefore to the
 * audit's diff — treating a local-only commit as "new work to re-review" would
 * re-run the model on an identical diff and hand back identical findings.
 */
describe('ProjectRepoService — getBranchHeadSha (what GitHub has)', () => {
  let root: string;
  let bare: string;
  let workspace: string;
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-head-'));
    bare = path.join(root, 'origin.git');
    fs.mkdirSync(bare, { recursive: true });
    await runGit(bare, ['init', '--bare', '-b', 'main']);

    workspace = path.join(root, 'workspace');
    fs.mkdirSync(workspace, { recursive: true });
    await runGit(workspace, ['init', '-b', 'main']);
    await runGit(workspace, ['remote', 'add', 'origin', bare]);
    await commit(workspace, 'base');
    await runGit(workspace, ['push', '-u', 'origin', 'main']);
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  const svcFor = (folder: string) => new ProjectRepoService(lookup({ p1: { startingFolder: folder } }));

  it('resolves the pushed head — the commit GitHub actually has', async () => {
    const svc = svcFor(workspace);
    const pushed = (await runGit(workspace, ['rev-parse', 'origin/main'])).trim();
    expect(await svc.getBranchHeadSha('p1', 'main')).toBe(pushed);
  });

  it('moves when the coder pushes — a new round earns a new audit', async () => {
    const svc = svcFor(workspace);
    const before = await svc.getBranchHeadSha('p1', 'main');
    await commit(workspace, 'the fix', 'fix.txt', 'fixed');
    await runGit(workspace, ['push', 'origin', 'main']);
    const after = await svc.getBranchHeadSha('p1', 'main');
    expect(after).not.toBe(before);
    expect(after).toBe((await runGit(workspace, ['rev-parse', 'HEAD'])).trim());
  });

  it('does NOT move on a commit that was never pushed — GitHub cannot see it either', async () => {
    const svc = svcFor(workspace);
    const before = await svc.getBranchHeadSha('p1', 'main');
    await commit(workspace, 'local only', 'local.txt', 'nope'); // committed, not pushed
    expect(await svc.getBranchHeadSha('p1', 'main')).toBe(before);
  });

  it('falls back to the local branch when the branch has no remote-tracking ref yet', async () => {
    const svc = svcFor(workspace);
    await runGit(workspace, ['checkout', '-b', 'ticket-x']);
    await commit(workspace, 'unpushed branch', 'x.txt', 'x');
    expect(await svc.getBranchHeadSha('p1', 'ticket-x'))
      .toBe((await runGit(workspace, ['rev-parse', 'ticket-x'])).trim());
  });

  it('returns null for an unknown branch and for an unsafe branch name', async () => {
    const svc = svcFor(workspace);
    expect(await svc.getBranchHeadSha('p1', 'no-such-branch')).toBeNull();
    expect(await svc.getBranchHeadSha('p1', 'feature; rm -rf /')).toBeNull();
  });
});

/**
 * `getBranchSummary` measures divergence against what ORIGIN holds for the base
 * (`origin/<base>`), the same yardstick as the header's `getBranchStatuses` and
 * the Open-PR preflight. The local base is a mirror that can legitimately sit
 * behind origin (its post-merge fast-forward is refused on a dirty checkout), and
 * measured against it a merged branch keeps reading as unmerged work — which is
 * what fed `DeployService`'s auto-close and the Git tab a stale answer.
 */
describe('ProjectRepoService — getBranchSummary measures against origin/<base>', () => {
  let root: string;
  let ws: string;
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-summary-origin-'));
    const bare = path.join(root, 'origin.git');
    fs.mkdirSync(bare, { recursive: true });
    await runGit(bare, ['init', '--bare', '-b', 'main']);

    ws = path.join(root, 'workspace');
    fs.mkdirSync(ws, { recursive: true });
    await runGit(ws, ['init', '-b', 'main']);
    await runGit(ws, ['remote', 'add', 'origin', bare]);
    await commit(ws, 'base');
    await runGit(ws, ['push', '-u', 'origin', 'main']);

    await runGit(ws, ['checkout', '-b', 'feature']);
    await commit(ws, 'work', 'w.txt', 'w');
    await runGit(ws, ['push', '-u', 'origin', 'feature']);

    // Land it on origin the way GitHub does, then leave LOCAL main behind.
    await runGit(ws, ['checkout', 'main']);
    await runGit(ws, ['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'merge', '--no-ff', 'feature', '-m', 'Merge pull request #1']);
    await runGit(ws, ['push', 'origin', 'main']);
    await runGit(ws, ['reset', '--hard', 'HEAD~1']);
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('reads a branch merged on origin as landed while the local base is still behind', async () => {
    const svc = new ProjectRepoService(lookup({ p: { startingFolder: ws } }));
    const summary = await svc.getBranchSummary('p', 'feature', { baseBranch: 'main' });

    expect(summary.baseBranch).toBe('main');
    expect(summary.ahead).toBe(0); // origin/main already has every commit
    expect(summary.behind).toBe(1); // …the merge commit itself
    expect(summary.stats).toEqual({ filesChanged: 0, additions: 0, deletions: 0 });
    const mergeCt = Number((await runGit(ws, ['log', '-1', '--format=%ct', 'origin/main'])).trim()) * 1000;
    expect(summary.mergedIntoBaseAt).toBe(mergeCt);
  });
});
