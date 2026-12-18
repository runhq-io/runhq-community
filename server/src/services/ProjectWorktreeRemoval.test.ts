/**
 * Safe-mode removal against REAL git: the proof that nothing is lost has to
 * come from git itself — the unforced `worktree remove` that refuses a dirty
 * tree — not from a fake that says what we hope.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGit } from './git/gitExec.js';
import { WorktreeManager } from './WorktreeManager.js';
import { ProjectWorktreeRemoval, ProjectHasNoRepoError } from './ProjectWorktreeRemoval.js';

async function commit(dir: string, message: string, file: string, content = 'x') {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  await runGit(dir, ['add', '.']);
  await runGit(dir, ['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '-m', message]);
}

describe('ProjectWorktreeRemoval', () => {
  let root: string;
  let repo: string;
  let worktreeRoot: string;
  let manager: WorktreeManager;
  let jobs: Array<{ id: string; status: string; gitBranch: string | null; gitWorktreePath: string | null }>;
  let emitted: Array<[string, unknown, unknown?]>;
  let removal: ProjectWorktreeRemoval;
  /** The gcs `remove()` fires and forgets: teardown waits them out, or it races
   *  a gc still writing into the repo it is deleting (ENOTEMPTY on .git). */
  let reclaims: Array<Promise<void>>;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-removal-'));
    repo = path.join(root, 'repo');
    worktreeRoot = path.join(root, 'worktrees');
    fs.mkdirSync(repo);
    await runGit(repo, ['init', '-q', '-b', 'master']);
    await commit(repo, 'base', 'base.txt');
    manager = new WorktreeManager(worktreeRoot);
    reclaims = [];
    const reclaimSpace = manager.reclaimSpace.bind(manager);
    vi.spyOn(manager, 'reclaimSpace').mockImplementation((repoPath) => {
      const gc = reclaimSpace(repoPath);
      reclaims.push(gc);
      return gc;
    });
    jobs = [];
    emitted = [];
    removal = new ProjectWorktreeRemoval({
      projectService: { get: (id) => (id === 'p1' ? { startingFolder: repo, baseBranch: 'master' } : null) },
      worktreeManager: manager,
      jobService: {
        listByProject: () => jobs,
        setGitBranch: (id) => { const j = jobs.find((x) => x.id === id); if (j) { j.gitBranch = null; j.gitWorktreePath = null; } },
        get: (id) => jobs.find((x) => x.id === id) ?? null,
      },
      eventBus: { emit: (...args: unknown[]) => { emitted.push(args as [string, unknown]); } } as never,
    });
  });
  afterEach(async () => {
    await Promise.all(reclaims);
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** A worktree on a fresh branch off master, optionally with a commit of its own. */
  async function worktree(key: string, opts: { commit?: boolean; mergeIntoBase?: boolean } = {}) {
    const wt = await manager.create(key, repo, 'master');
    if (opts.commit) await commit(wt.worktreePath, `work on ${key}`, `${key}.txt`);
    if (opts.mergeIntoBase) await runGit(repo, ['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'merge', '-q', '--no-ff', '-m', `merge ${key}`, wt.branch]);
    return wt;
  }

  it('throws for a project with no linked repo', async () => {
    await expect(removal.remove('nope', ['x'], { mode: 'safe' })).rejects.toBeInstanceOf(ProjectHasNoRepoError);
  });

  it('refuses a branch that is not a listed worktree, never acting on it', async () => {
    const out = await removal.remove('p1', ['not-a-worktree'], { mode: 'safe' });
    expect(out).toEqual({ deleted: [], failed: [{ branch: 'not-a-worktree', error: 'Not a managed worktree' }] });
  });

  it('safe: removes a clean tree whose branch merged into base, and one that never diverged', async () => {
    const merged = await worktree('ticket-aaaa1111', { commit: true, mergeIntoBase: true });
    const empty = await worktree('ticket-bbbb2222');
    const out = await removal.remove('p1', [merged.branch, empty.branch], { mode: 'safe' });
    expect(out.failed).toEqual([]);
    expect(out.deleted.sort()).toEqual([merged.branch, empty.branch].sort());
    expect(fs.existsSync(merged.worktreePath)).toBe(false);
    expect(fs.existsSync(empty.worktreePath)).toBe(false);
    // The branches are gone with their trees…
    const branches = await runGit(repo, ['branch', '--list']);
    expect(branches).not.toContain(merged.branch);
    // …and clients are told to stop trusting their statuses.
    expect(emitted).toContainEqual(['branch-status:invalidated', { projectId: 'p1', branches: expect.arrayContaining([merged.branch, empty.branch]) }]);
  });

  it('safe: refuses a branch with commits base lacks, and leaves the tree alone', async () => {
    const unmerged = await worktree('ticket-cccc3333', { commit: true });
    const out = await removal.remove('p1', [unmerged.branch], { mode: 'safe' });
    expect(out.deleted).toEqual([]);
    expect(out.failed).toEqual([{ branch: unmerged.branch, error: 'The branch has commits that are not in the base branch' }]);
    expect(fs.existsSync(unmerged.worktreePath)).toBe(true);
  });

  it('safe: refuses a merged tree that holds an untracked file — git’s own check, at removal time', async () => {
    const wt = await worktree('ticket-dddd4444', { commit: true, mergeIntoBase: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'scratch.txt'), 'not committed');
    const out = await removal.remove('p1', [wt.branch], { mode: 'safe' });
    expect(out.deleted).toEqual([]);
    expect(out.failed).toEqual([{ branch: wt.branch, error: 'The worktree has uncommitted changes' }]);
    expect(fs.existsSync(path.join(wt.worktreePath, 'scratch.txt'))).toBe(true);
  });

  it('safe: refuses a tree a job that is not completed still works in', async () => {
    const wt = await worktree('ticket-eeee5555', { commit: true, mergeIntoBase: true });
    jobs.push({ id: 'job-live', status: 'idle', gitBranch: wt.branch, gitWorktreePath: wt.worktreePath });
    const out = await removal.remove('p1', [wt.branch], { mode: 'safe' });
    expect(out.failed).toEqual([{ branch: wt.branch, error: 'A job is still working in this worktree' }]);
    expect(fs.existsSync(wt.worktreePath)).toBe(true);
  });

  it('safe: a completed job does not hold the tree', async () => {
    const wt = await worktree('ticket-ffff6666', { commit: true, mergeIntoBase: true });
    jobs.push({ id: 'job-done', status: 'completed', gitBranch: wt.branch, gitWorktreePath: wt.worktreePath });
    const out = await removal.remove('p1', [wt.branch], { mode: 'safe' });
    expect(out.deleted).toEqual([wt.branch]);
    // The job's dangling pointers are cleared and announced.
    expect(jobs[0].gitWorktreePath).toBeNull();
    expect(emitted.filter(([event]) => event === 'job:change')).toHaveLength(1);
  });

  it('force: discards an unmerged, dirty tree — the explicit, confirmed choice', async () => {
    const wt = await worktree('ticket-0000aaaa', { commit: true });
    fs.writeFileSync(path.join(wt.worktreePath, 'scratch.txt'), 'gone');
    const out = await removal.remove('p1', [wt.branch], { mode: 'force' });
    expect(out).toEqual({ deleted: [wt.branch], failed: [] });
    expect(fs.existsSync(wt.worktreePath)).toBe(false);
  });

  describe('removeAt — by worktree path, the Storage page’s address', () => {
    /** A worktree with no branch checked out: `git worktree list` gives it none. */
    async function detached(name: string) {
      const worktreePath = path.join(worktreeRoot, name);
      await runGit(repo, ['worktree', 'add', '-q', '--detach', worktreePath, 'master']);
      return (await fs.promises.realpath(worktreePath));
    }

    it('safe: removes a clean detached-HEAD tree that never diverged — it has no branch to address it by', async () => {
      const wtPath = await detached('scratch');
      const listed = await manager.list(repo);
      expect(listed.find((w) => w.worktreePath === wtPath)?.branch).toBe('');
      const out = await removal.removeAt('p1', [wtPath], { mode: 'safe' });
      expect(out).toEqual({ deleted: [wtPath], failed: [] });
      expect(fs.existsSync(wtPath)).toBe(false);
      expect((await manager.list(repo)).some((w) => w.worktreePath === wtPath)).toBe(false);
    });

    it('safe: refuses a detached tree with commits base lacks', async () => {
      const wtPath = await detached('scratch-ahead');
      await commit(wtPath, 'loose work', 'loose.txt');
      const out = await removal.removeAt('p1', [wtPath], { mode: 'safe' });
      expect(out).toEqual({ deleted: [], failed: [{ worktreePath: wtPath, error: 'The branch has commits that are not in the base branch' }] });
      expect(fs.existsSync(wtPath)).toBe(true);
    });

    it('removes a branch-backed tree by its path, branch and all', async () => {
      const wt = await worktree('ticket-dddd4444', { commit: true, mergeIntoBase: true });
      const real = await fs.promises.realpath(wt.worktreePath);
      const out = await removal.removeAt('p1', [real], { mode: 'safe' });
      expect(out).toEqual({ deleted: [real], failed: [] });
      expect(await runGit(repo, ['branch', '--list'])).not.toContain(wt.branch);
      expect(emitted).toContainEqual(['branch-status:invalidated', { projectId: 'p1', branches: [wt.branch] }]);
    });

    it('refuses a path that is not a listed worktree — the main checkout included — never acting on it', async () => {
      const out = await removal.removeAt('p1', [repo, '/tmp/elsewhere'], { mode: 'force' });
      expect(out).toEqual({
        deleted: [],
        failed: [
          { worktreePath: repo, error: 'Not a managed worktree' },
          { worktreePath: '/tmp/elsewhere', error: 'Not a managed worktree' },
        ],
      });
      expect(fs.existsSync(path.join(repo, 'base.txt'))).toBe(true);
    });
  });

  it('continues past one refusal and reports each branch', async () => {
    const good = await worktree('ticket-1111bbbb', { commit: true, mergeIntoBase: true });
    const bad = await worktree('ticket-2222cccc', { commit: true });
    const reclaim = vi.spyOn(manager, 'reclaimSpace').mockResolvedValue(undefined);
    const out = await removal.remove('p1', [bad.branch, good.branch, good.branch], { mode: 'safe' });
    expect(out.deleted).toEqual([good.branch]);
    expect(out.failed.map((f) => f.branch)).toEqual([bad.branch]);
    // One gc for the repo, since something was removed.
    expect(reclaim).toHaveBeenCalledTimes(1);
  });
});
