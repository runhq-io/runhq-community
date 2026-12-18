import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WorktreeManager } from './WorktreeManager.js';

const execFileAsync = promisify(execFile);

/**
 * The raw enrichment probes behind /repo/worktrees, driven against a REAL git
 * repository. Caching, background scheduling and persistence of the expensive
 * ones (size walk, divergence) live in WorktreeMetricsService — these are the
 * one-process-per-call primitives it is built on:
 *
 *  - commitTimesMs: ONE git process resolves every worktree's HEAD commit
 *    time (replaces a `git log -1` per worktree).
 *  - baseDivergence: ahead-count + patch-id merged-ness against the base.
 *  - diskUsageBytes: the `find -links 1` walk.
 *  - deleteAt: notifies removal listeners so derived state can be dropped.
 */
describe('WorktreeManager enrichment probes (real git repo)', () => {
  let root: string;
  let repo: string;
  let alpha: string;
  let firstSha: string;
  let secondSha: string;
  const manager = new WorktreeManager();

  const git = (cwd: string, ...args: string[]) => execFileAsync('git', args, { cwd });
  const rev = async (cwd: string, ref: string) => (await git(cwd, 'rev-parse', ref)).stdout.trim();

  beforeAll(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wt-enrich-test-'));
    repo = path.join(root, 'main-repo');
    await fs.promises.mkdir(repo, { recursive: true });
    await git(repo, 'init', '-q', '-b', 'master');
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');
    await fs.promises.writeFile(path.join(repo, 'README.md'), '# test\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'initial');
    firstSha = await rev(repo, 'HEAD');

    alpha = path.join(repo, '.worktrees', 'alpha');
    await git(repo, 'worktree', 'add', '-q', '-b', 'feat/alpha', alpha);
    await fs.promises.writeFile(path.join(alpha, 'alpha.txt'), 'work\n');
    await git(alpha, 'add', '.');
    await git(alpha, 'commit', '-q', '-m', 'alpha work');
    secondSha = await rev(alpha, 'HEAD');
  });

  afterAll(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  describe('commitTimesMs', () => {
    it('resolves every sha in one call and tolerates unknown shas', async () => {
      const bogus = 'f'.repeat(40);
      const times = await manager.commitTimesMs(repo, [firstSha, secondSha, bogus, firstSha]);
      expect(times.get(firstSha)).toBeGreaterThan(0);
      expect(times.get(secondSha)).toBeGreaterThan(0);
      // Commit times are second-granular ms epochs in the recent past.
      expect(Math.abs(Date.now() - times.get(secondSha)!)).toBeLessThan(60_000);
      expect(times.has(bogus)).toBe(false);
    });

    it('returns an empty map for no shas without spawning git', async () => {
      expect((await manager.commitTimesMs(repo, [])).size).toBe(0);
    });
  });

  describe('resolveCommit', () => {
    it('resolves a ref to its sha and returns null for a missing ref', async () => {
      expect(await manager.resolveCommit(repo, 'master')).toBe(firstSha);
      expect(await manager.resolveCommit(repo, 'no-such-branch')).toBeNull();
    });
  });

  describe('baseDivergence', () => {
    it('counts the branch-side commits and reports an unmerged branch as such', async () => {
      expect(await manager.baseDivergence(alpha, 'master')).toEqual({ aheadOfBase: 1, mergedIntoBase: false });
    });

    it('tracks a moved head', async () => {
      await fs.promises.writeFile(path.join(alpha, 'more.txt'), 'more\n');
      await git(alpha, 'add', '.');
      await git(alpha, 'commit', '-q', '-m', 'more work');
      expect((await manager.baseDivergence(alpha, 'master')).aheadOfBase).toBe(2);
    });

    it('is unknown (null/null) when the base ref does not exist', async () => {
      expect(await manager.baseDivergence(alpha, 'no-such-base')).toEqual({ aheadOfBase: null, mergedIntoBase: null });
    });
  });

  describe('baseMeasureRef', () => {
    it('prefers origin/<base> — what GitHub merges into — over the local base', async () => {
      const bare = path.join(root, 'origin.git');
      await fs.promises.mkdir(bare, { recursive: true });
      await git(bare, 'init', '-q', '--bare', '-b', 'master');
      await git(repo, 'remote', 'add', 'origin', bare);
      try {
        // Before the first fetch/push there is no remote-tracking ref: local base.
        expect(await manager.baseMeasureRef(repo, 'master')).toBe('master');
        await git(repo, 'push', '-q', '-u', 'origin', 'master');
        expect(await manager.baseMeasureRef(repo, 'master')).toBe('origin/master');
      } finally {
        await git(repo, 'remote', 'remove', 'origin');
      }
    });

    it('is null when neither ref exists', async () => {
      expect(await manager.baseMeasureRef(repo, 'no-such-base')).toBeNull();
    });
  });

  describe('diskUsageBytes', () => {
    it('measures the files unique to the checkout', async () => {
      const bytes = await manager.diskUsageBytes(alpha);
      expect(bytes).not.toBeNull();
      expect(bytes!).toBeGreaterThan(0);
      await fs.promises.writeFile(path.join(alpha, 'grew.bin'), 'x'.repeat(50_000));
      expect((await manager.diskUsageBytes(alpha))!).toBeGreaterThan(bytes! + 40_000);
      await fs.promises.rm(path.join(alpha, 'grew.bin'));
    });
  });

  describe('deleteAt tells removal listeners which path is gone', () => {
    it('fires once the tree is removed, for every registered listener', async () => {
      const beta = path.join(repo, '.worktrees', 'beta');
      await git(repo, 'worktree', 'add', '-q', '-b', 'feat/beta', beta);
      const seen: Array<{ path: string; existed: boolean }> = [];
      manager.onWorktreeRemoved((p) => seen.push({ path: p, existed: fs.existsSync(p) }));
      manager.onWorktreeRemoved((p) => seen.push({ path: p, existed: fs.existsSync(p) }));

      await manager.deleteAt(beta, 'feat/beta', repo);

      expect(seen).toEqual([{ path: beta, existed: false }, { path: beta, existed: false }]);
      expect(fs.existsSync(beta)).toBe(false);
    });

    it('does NOT fire when the removal fails — the worktree is still there and still listed', async () => {
      const gamma = path.join(repo, '.worktrees', 'gamma');
      await git(repo, 'worktree', 'add', '-q', '-b', 'feat/gamma', gamma);
      // A locked worktree refuses a single --force; the route reports the
      // branch under `failed` and the row stays in the list.
      await git(repo, 'worktree', 'lock', gamma);
      const seen: string[] = [];
      const m = new WorktreeManager();
      m.onWorktreeRemoved((p) => seen.push(p));

      await expect(m.deleteAt(gamma, 'feat/gamma', repo)).rejects.toThrow();

      expect(seen).toEqual([]);
      expect(fs.existsSync(gamma)).toBe(true);
      await git(repo, 'worktree', 'unlock', gamma);
    });
  });
});

/**
 * `baseDivergence` for a branch that is 0-ahead of its base.
 *
 * That number cannot tell the two apart on its own: a branch whose work LANDED
 * (base took it in, so base now has everything the branch has) and a branch that
 * never committed anything. Both are "0 ahead", and reporting both as unmerged
 * left the worktrees list with no status at all for the commonest merged branch
 * there is — the merge-commit land that "Merge pull request" produces.
 *
 * Its own repository: these cases move `master`, and the suite above measures
 * against it.
 */
describe('WorktreeManager.baseDivergence — a 0-ahead branch (real git repo)', () => {
  let root: string;
  let repo: string;
  const manager = new WorktreeManager();
  const git = (cwd: string, ...args: string[]) => execFileAsync('git', args, { cwd });

  const worktreeOn = async (name: string) => {
    const wt = path.join(repo, '.worktrees', name);
    await git(repo, 'worktree', 'add', '-q', '-b', name, wt, 'master');
    return wt;
  };
  const commitIn = async (wt: string, file: string) => {
    await fs.promises.writeFile(path.join(wt, file), `${file}\n`);
    await git(wt, 'add', '.');
    await git(wt, 'commit', '-q', '-m', file);
  };

  beforeAll(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wt-landed-test-'));
    repo = path.join(root, 'repo');
    await fs.promises.mkdir(repo, { recursive: true });
    await git(repo, 'init', '-q', '-b', 'master');
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');
    await fs.promises.writeFile(path.join(repo, 'README.md'), '# test\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'initial');
  });

  afterAll(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  it('reads as MERGED once base has taken the branch in by a merge commit', async () => {
    const wt = await worktreeOn('feat/landed');
    await commitIn(wt, 'landed.txt');
    await git(repo, 'merge', '--no-ff', '-q', '-m', 'Merge pull request #1', 'feat/landed');

    expect(await manager.baseDivergence(wt, 'master')).toEqual({ aheadOfBase: 0, mergedIntoBase: true });
  });

  it('reads as NOT merged for a branch that never committed anything', async () => {
    const wt = await worktreeOn('feat/empty');

    expect(await manager.baseDivergence(wt, 'master')).toEqual({ aheadOfBase: 0, mergedIntoBase: false });
  });

  it('reads as NOT merged for a branch that is merely behind base', async () => {
    // Cut before base advanced, and never committed: base descends from it, but
    // by its own ordinary history — nothing of this branch was ever taken in.
    const wt = await worktreeOn('feat/behind');
    await fs.promises.writeFile(path.join(repo, 'base-moves.txt'), 'x\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'base moves on');

    expect(await manager.baseDivergence(wt, 'master')).toEqual({ aheadOfBase: 0, mergedIntoBase: false });
  });
});
