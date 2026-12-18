import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Spy on the git layer while keeping the REAL implementation: these tests drive
// actual git in a temp repo (the only way to prove the merged/ahead/conflict
// semantics), and the call counts are how we prove the ref-SHA cache works.
vi.mock('../git/gitExec.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../git/gitExec.js')>();
  return { ...actual, runGit: vi.fn(actual.runGit), runGitExit: vi.fn(actual.runGitExit) };
});

import { runGit, runGitExit } from '../git/gitExec.js';
import { ProjectRepoService } from './ProjectRepoService.js';

const gitCalls = () => (runGit as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => (c[1] as string[]).join(' '));
const gitExitCalls = () => (runGitExit as unknown as ReturnType<typeof vi.fn>).mock.calls.map((c) => (c[1] as string[]).join(' '));
const resetGitSpies = () => {
  (runGit as unknown as ReturnType<typeof vi.fn>).mockClear();
  (runGitExit as unknown as ReturnType<typeof vi.fn>).mockClear();
};

function lookup(map: Record<string, { startingFolder?: string | null }>) {
  return { get: (id: string) => map[id] ?? null };
}

async function commit(dir: string, message: string, file = 'f.txt', content = 'x') {
  fs.writeFileSync(path.join(dir, file), content);
  await runGit(dir, ['add', '.']);
  await runGit(dir, ['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-m', message]);
}
const co = (dir: string, ...args: string[]) => runGit(dir, args);

describe('ProjectRepoService.getBranchStatuses', () => {
  let dir: string;
  let svc: ProjectRepoService;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-status-'));
    svc = new ProjectRepoService(lookup({ p1: { startingFolder: dir } }));
    await co(dir, 'init', '-b', 'main');
    await commit(dir, 'base', 'base.txt', 'base');

    // feat-ahead: two commits main doesn't have.
    await co(dir, 'checkout', '-b', 'feat-ahead');
    await commit(dir, 'a1', 'a1.txt', 'a1');
    await commit(dir, 'a2', 'a2.txt', 'a2');

    // feat-cherry: one commit, cherry-picked onto main → same patch, NEW SHA.
    // `main` must advance first: cherry-picking onto the identical parent would
    // reproduce a byte-identical commit (same tree, parent, message, author) and
    // hence the same SHA, which is not the case this test exists to cover.
    await co(dir, 'checkout', 'main');
    await co(dir, 'checkout', '-b', 'feat-cherry');
    await commit(dir, 'c1', 'c1.txt', 'c1');
    const cherrySha = (await runGit(dir, ['rev-parse', 'HEAD'])).trim();
    await co(dir, 'checkout', 'main');
    await commit(dir, 'main advances before the pick', 'main-extra.txt', 'extra');
    await runGit(dir, ['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'cherry-pick', cherrySha]);

    // feat-conflict: edits the same file main edits, differently.
    await co(dir, 'checkout', '-b', 'feat-conflict', 'main');
    await commit(dir, 'conflict side', 'shared.txt', 'from-branch');
    await co(dir, 'checkout', 'main');
    await commit(dir, 'main side', 'shared.txt', 'from-main');

    await co(dir, 'checkout', 'main');
    resetGitSpies();
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('reports ahead-count and not-merged for a branch with unmerged work', async () => {
    const { statuses } = await svc.getBranchStatuses('p1', ['feat-ahead'], { baseBranch: 'main' });
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toMatchObject({ branch: 'feat-ahead', baseBranch: 'main', ahead: 2, mergedIntoBase: false });
  });

  it('detects a branch whose work landed via CHERRY-PICK (new SHAs) as merged into base', async () => {
    // This is precisely what the GitHub PR state cannot tell you.
    const { statuses } = await svc.getBranchStatuses('p1', ['feat-cherry'], { baseBranch: 'main' });
    expect(statuses[0].ahead).toBe(1);          // still has its own commit
    expect(statuses[0].mergedIntoBase).toBe(true); // …but its patch is already in main
  });

  it('returns every requested branch from a SINGLE call', async () => {
    const { statuses, unknown } = await svc.getBranchStatuses('p1', ['feat-ahead', 'feat-cherry'], { baseBranch: 'main' });
    expect(unknown).toEqual([]);
    expect(statuses.map((s) => s.branch).sort()).toEqual(['feat-ahead', 'feat-cherry']);
  });

  it('reports an unresolvable branch in `unknown` instead of failing the batch', async () => {
    const { statuses, unknown } = await svc.getBranchStatuses('p1', ['feat-ahead', 'no-such-branch', 'bad branch!'], { baseBranch: 'main' });
    expect(statuses.map((s) => s.branch)).toEqual(['feat-ahead']);
    expect(unknown.sort()).toEqual(['bad branch!', 'no-such-branch']);
  });

  describe('the merge-tree conflict probe is opt-in (it is the expensive one)', () => {
    it('is SKIPPED — and reported null — when the branch did not opt in', async () => {
      const { statuses } = await svc.getBranchStatuses('p1', ['feat-conflict'], { baseBranch: 'main' });
      expect(statuses[0].conflictsWithBase).toBeNull();
      expect(gitExitCalls().some((c) => c.startsWith('merge-tree'))).toBe(false);
    });

    it('runs and detects a real conflict when the branch opts in', async () => {
      const { statuses } = await svc.getBranchStatuses('p1', ['feat-conflict'], { baseBranch: 'main', conflictsFor: ['feat-conflict'] });
      expect(statuses[0].conflictsWithBase).toBe(true);
      expect(gitExitCalls().some((c) => c.startsWith('merge-tree'))).toBe(true);
    });

    it('reports false for a branch that merges cleanly', async () => {
      const { statuses } = await svc.getBranchStatuses('p1', ['feat-ahead'], { baseBranch: 'main', conflictsFor: ['feat-ahead'] });
      expect(statuses[0].conflictsWithBase).toBe(false);
    });

    it('probes only the branches named in conflictsFor, not the whole batch', async () => {
      await svc.getBranchStatuses('p1', ['feat-ahead', 'feat-conflict'], { baseBranch: 'main', conflictsFor: ['feat-conflict'] });
      const probes = gitExitCalls().filter((c) => c.startsWith('merge-tree'));
      expect(probes).toHaveLength(1);
      expect(probes[0]).toContain('feat-conflict');
    });
  });

  describe('ref-SHA cache', () => {
    it('serves an unchanged branch without re-running the diff walks', async () => {
      await svc.getBranchStatuses('p1', ['feat-ahead'], { baseBranch: 'main' });
      const first = gitCalls();
      expect(first.some((c) => c.startsWith('merge-base'))).toBe(true);
      expect(first.some((c) => c.startsWith('rev-list'))).toBe(true);

      resetGitSpies();
      const { statuses } = await svc.getBranchStatuses('p1', ['feat-ahead'], { baseBranch: 'main' });
      const second = gitCalls();

      // A cache hit costs exactly ONE git process — a single ref snapshot that
      // proves none of the refs moved — no matter how many branches are asked.
      expect(second.some((c) => c.startsWith('merge-base'))).toBe(false);
      expect(second.some((c) => c.startsWith('rev-list'))).toBe(false);
      expect(second).toHaveLength(1);
      expect(second[0].startsWith('for-each-ref')).toBe(true);
      expect(gitExitCalls()).toHaveLength(0);
      expect(statuses[0].ahead).toBe(2); // …and still returns the right answer
    });

    it('costs one git process for a whole warm batch, however many branches it names', async () => {
      const branches = ['feat-ahead', 'feat-cherry', 'feat-conflict', 'main'];
      await svc.getBranchStatuses('p1', branches, { baseBranch: 'main' });
      resetGitSpies();
      const { statuses, unknown } = await svc.getBranchStatuses('p1', [...branches, 'no-such-branch'], { baseBranch: 'main' });
      expect(gitCalls()).toHaveLength(1);
      expect(gitExitCalls()).toHaveLength(0);
      expect(statuses.map((s) => s.branch).sort()).toEqual([...branches].sort());
      expect(unknown).toEqual(['no-such-branch']);
    });

    it('resolves refs the way git does — a remote-tracking name and a tag both count', async () => {
      await co(dir, 'tag', 'v1', 'feat-ahead');
      await co(dir, 'update-ref', 'refs/remotes/origin/feat-ahead', 'feat-ahead');
      const { statuses } = await svc.getBranchStatuses('p1', ['v1', 'origin/feat-ahead'], { baseBranch: 'main' });
      expect(statuses.map((s) => [s.branch, s.ahead]).sort()).toEqual([['origin/feat-ahead', 2], ['v1', 2]]);
    });

    it('shares one computation between identical requests in flight (two tabs polling)', async () => {
      await svc.getBranchStatuses('p1', ['feat-ahead', 'feat-cherry'], { baseBranch: 'main' });
      resetGitSpies();
      const [a, b] = await Promise.all([
        svc.getBranchStatuses('p1', ['feat-ahead', 'feat-cherry'], { baseBranch: 'main' }),
        svc.getBranchStatuses('p1', ['feat-cherry', 'feat-ahead'], { baseBranch: 'main' }),
      ]);
      expect(gitCalls()).toHaveLength(1);
      expect(a.statuses.map((s) => s.branch).sort()).toEqual(['feat-ahead', 'feat-cherry']);
      expect(b.statuses.map((s) => s.branch).sort()).toEqual(['feat-ahead', 'feat-cherry']);
    });

    it('recomputes when the BRANCH tip moves', async () => {
      await svc.getBranchStatuses('p1', ['feat-ahead'], { baseBranch: 'main' });
      await co(dir, 'checkout', 'feat-ahead');
      await commit(dir, 'a3', 'a3.txt', 'a3');
      await co(dir, 'checkout', 'main');
      resetGitSpies();

      const { statuses } = await svc.getBranchStatuses('p1', ['feat-ahead'], { baseBranch: 'main' });
      expect(statuses[0].ahead).toBe(3);
      expect(gitCalls().some((c) => c.startsWith('rev-list'))).toBe(true);
    });

    it('recomputes when the BASE tip moves (a merge landed)', async () => {
      const before = await svc.getBranchStatuses('p1', ['feat-ahead'], { baseBranch: 'main' });
      expect(before.statuses[0].ahead).toBe(2);

      await commit(dir, 'main advances', 'other.txt', 'o');
      resetGitSpies();

      const { statuses } = await svc.getBranchStatuses('p1', ['feat-ahead'], { baseBranch: 'main' });
      expect(gitCalls().some((c) => c.startsWith('rev-list'))).toBe(true);
      expect(statuses[0].ahead).toBe(2); // still 2 of its own, but recomputed
    });

    it('upgrades a cached entry in place when a later caller wants the conflict probe', async () => {
      const first = await svc.getBranchStatuses('p1', ['feat-conflict'], { baseBranch: 'main' });
      expect(first.statuses[0].conflictsWithBase).toBeNull();
      resetGitSpies();

      const second = await svc.getBranchStatuses('p1', ['feat-conflict'], { baseBranch: 'main', conflictsFor: ['feat-conflict'] });
      expect(second.statuses[0].conflictsWithBase).toBe(true);
      // Only the probe re-ran — the divergence walks stayed cached.
      expect(gitExitCalls().some((c) => c.startsWith('merge-tree'))).toBe(true);
      expect(gitCalls().some((c) => c.startsWith('rev-list'))).toBe(false);
    });

    it('invalidateBranchStatuses forces a recompute', async () => {
      await svc.getBranchStatuses('p1', ['feat-ahead'], { baseBranch: 'main' });
      svc.invalidateBranchStatuses('p1', ['feat-ahead']);
      resetGitSpies();
      await svc.getBranchStatuses('p1', ['feat-ahead'], { baseBranch: 'main' });
      expect(gitCalls().some((c) => c.startsWith('rev-list'))).toBe(true);
    });

    it('invalidateBranchStatuses with no branch list clears the whole project', async () => {
      await svc.getBranchStatuses('p1', ['feat-ahead', 'feat-cherry'], { baseBranch: 'main' });
      svc.invalidateBranchStatuses('p1', null);
      resetGitSpies();
      await svc.getBranchStatuses('p1', ['feat-ahead', 'feat-cherry'], { baseBranch: 'main' });
      expect(gitCalls().filter((c) => c.startsWith('merge-base'))).toHaveLength(2);
    });
  });

  it('is markedly leaner than getBranchSummary for the same branch', async () => {
    await svc.getBranchStatuses('p1', ['feat-ahead'], { baseBranch: 'main', conflictsFor: ['feat-ahead'] });
    const lean = gitCalls().length + gitExitCalls().length;

    resetGitSpies();
    await svc.getBranchSummary('p1', 'feat-ahead', { baseBranch: 'main' });
    const fat = gitCalls().length + gitExitCalls().length;

    // The header doesn't need stats / authors / creation-walk / behind / isCurrent.
    expect(lean).toBeLessThan(fat);
  });
});

/**
 * The header's merge signals must be measured against what ORIGIN holds — the
 * same yardstick the Open-PR preflight ({@link WorktreeManager.getBranchWorkState})
 * and GitHub itself use. The workspace's LOCAL base branch is only a mirror that
 * fast-forwards after a merge, and that fast-forward is legitimately refused
 * when the checkout is dirty — so the local base can sit behind origin
 * indefinitely. Measured against it, a branch whose PR already merged reads
 * "2 ahead, not merged" (→ a "New PR" button) while the preflight, measured
 * against origin, answers "nothing to open a PR for". Both must agree.
 */
describe('ProjectRepoService.getBranchStatuses — measured against what origin holds', () => {
  let root: string;
  let bare: string;
  let ws: string;
  let svc: ProjectRepoService;

  const gitC = (dir: string, ...args: string[]) =>
    runGit(dir, ['-c', 'user.email=t@example.com', '-c', 'user.name=T', ...args]);

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-status-origin-'));
    bare = path.join(root, 'origin.git');
    fs.mkdirSync(bare);
    await runGit(bare, ['init', '--bare', '-b', 'main']);

    ws = path.join(root, 'workspace');
    fs.mkdirSync(ws);
    await co(ws, 'init', '-b', 'main');
    await co(ws, 'remote', 'add', 'origin', bare);
    await commit(ws, 'base', 'base.txt', 'base');
    await co(ws, 'push', '-u', 'origin', 'main');

    // The task branch: two commits, pushed (what the coder does at the end).
    await co(ws, 'checkout', '-b', 'ticket-1');
    await commit(ws, 't1', 't1.txt', 't1');
    await commit(ws, 't2', 't2.txt', 't2');
    await co(ws, 'push', '-u', 'origin', 'ticket-1');
    await co(ws, 'checkout', 'main');

    svc = new ProjectRepoService(lookup({ p1: { startingFolder: ws } }));
    resetGitSpies();
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  /** Land `branch` on origin/main the way GitHub does, leaving LOCAL main behind. */
  async function mergeOnOrigin(branch: string, how: 'merge' | 'squash'): Promise<number> {
    await co(ws, 'checkout', 'main');
    if (how === 'merge') {
      await gitC(ws, 'merge', '--no-ff', branch, '-m', `Merge pull request #1 from o/${branch}`);
    } else {
      await co(ws, 'merge', '--squash', branch);
      await gitC(ws, 'commit', '-m', `${branch} (#1)`);
    }
    const landedAt = Number((await runGit(ws, ['log', '-1', '--format=%ct'])).trim()) * 1000;
    await co(ws, 'push', 'origin', 'main');
    // Rewind local main: the post-merge fast-forward was refused (dirty checkout).
    await co(ws, 'reset', '--hard', 'HEAD~1');
    expect((await runGit(ws, ['rev-parse', 'main'])).trim())
      .not.toBe((await runGit(ws, ['rev-parse', 'origin/main'])).trim());
    return landedAt;
  }

  it('reads unmerged work off origin/<base>, not the stale local base', async () => {
    const before = await svc.getBranchStatuses('p1', ['ticket-1'], { baseBranch: 'main' });
    expect(before.statuses[0]).toMatchObject({ ahead: 2, mergedIntoBase: false });

    const landedAt = await mergeOnOrigin('ticket-1', 'merge');

    const { statuses } = await svc.getBranchStatuses('p1', ['ticket-1'], { baseBranch: 'main' });
    // Nothing left that origin doesn't have → no "New PR" to offer.
    expect(statuses[0]).toMatchObject({ branch: 'ticket-1', baseBranch: 'main', ahead: 0 });
    // …and the landing time comes from origin's merge commit.
    expect(statuses[0].mergedIntoBaseAt).toBe(landedAt);
  });

  it('a MERGE-COMMIT land on origin reads as merged into base, not merely 0-ahead', async () => {
    // The commonest outcome in the wild — GitHub's "Merge pull request" — and the
    // one the old `ahead > 0` guard got wrong: a real merge leaves NOTHING on the
    // branch that base doesn't have (`ahead: 0`), so the patch-equivalence probe
    // was skipped and the branch reported "not merged". The header reads this
    // exact field to decide whether to swap the Merge button for "Already
    // merged" — so every ff/merge-commit land silently lost that affordance.
    const landedAt = await mergeOnOrigin('ticket-1', 'merge');

    const { statuses } = await svc.getBranchStatuses('p1', ['ticket-1'], { baseBranch: 'main' });
    expect(statuses[0]).toMatchObject({ ahead: 0, mergedIntoBase: true });
    expect(statuses[0].mergedIntoBaseAt).toBe(landedAt);
  });

  it('a branch that never diverged is NOT merged — 0-ahead alone is not a landing', async () => {
    // The case the old guard was protecting, and the one this must keep: a branch
    // cut from base with no commits of its own is also `ahead: 0`, but nothing of
    // it ever landed anywhere. Announcing "Already merged" for it would claim work
    // that does not exist. What separates the two is base carrying a commit that
    // brought this branch IN — exactly what `mergedIntoBaseAt` records.
    await co(ws, 'checkout', '-b', 'ticket-fresh', 'main');
    await co(ws, 'push', '-u', 'origin', 'ticket-fresh');

    const { statuses } = await svc.getBranchStatuses('p1', ['ticket-fresh'], { baseBranch: 'main' });
    expect(statuses[0]).toMatchObject({ ahead: 0, mergedIntoBase: false });
    expect(statuses[0].mergedIntoBaseAt).toBeNull();
  });

  it('a squash-merge on origin reads as merged while the local base is behind', async () => {
    // One commit, so the squash's patch is equivalent to it (`--cherry-pick`
    // matches per commit — a multi-commit squash is a different patch).
    await co(ws, 'checkout', '-b', 'ticket-2', 'main');
    await commit(ws, 's1', 's1.txt', 's1');
    await co(ws, 'push', '-u', 'origin', 'ticket-2');
    await mergeOnOrigin('ticket-2', 'squash');

    const { statuses } = await svc.getBranchStatuses('p1', ['ticket-2'], { baseBranch: 'main' });
    // The tip is not an ancestor of origin/main (new SHA), so it's 1 "ahead" —
    // but its patch is already there, which is what the header keys on.
    expect(statuses[0]).toMatchObject({ ahead: 1, mergedIntoBase: true });
  });

  it('the ref-SHA cache recomputes when origin/<base> moves and the local base does not', async () => {
    const before = await svc.getBranchStatuses('p1', ['ticket-1'], { baseBranch: 'main' });
    expect(before.statuses[0].ahead).toBe(2);

    await mergeOnOrigin('ticket-1', 'merge');
    resetGitSpies();

    const { statuses } = await svc.getBranchStatuses('p1', ['ticket-1'], { baseBranch: 'main' });
    expect(gitCalls().some((c) => c.startsWith('rev-list'))).toBe(true);
    expect(statuses[0].ahead).toBe(0);
  });

  it('agrees with the Open-PR preflight for the same branch', async () => {
    const { WorktreeManager } = await import('../WorktreeManager.js');
    await mergeOnOrigin('ticket-1', 'merge');
    await co(ws, 'checkout', 'ticket-1');

    const work = await new WorktreeManager(path.join(root, 'wt')).getBranchWorkState(ws, 'main');
    const { statuses } = await svc.getBranchStatuses('p1', ['ticket-1'], { baseBranch: 'main' });

    // Preflight: nothing to open a PR for. Header: nothing to offer a "New PR" for.
    expect(work.classification).toBe('empty');
    expect(statuses[0].ahead).toBe(work.aheadOfBase);
  });

  describe('a local base carrying UNPUSHED commits (the shared checkout committed to directly)', () => {
    // A task branch is cut from local <base> when it has diverged from origin
    // (`WorktreeManager.resolveStartPoint` keeps the unpushed work). Those commits
    // are the BASE's, not the branch's: measured against origin/<base> alone they
    // read as the branch's own "ahead" work — a job that committed nothing to its
    // branch showed "Open PR" and counted as waiting to be merged.
    beforeEach(async () => {
      await co(ws, 'checkout', 'main');
      await commit(ws, 'unpushed on the shared checkout', 'u.txt', 'u');
    });

    it('a branch with no commits of its own is 0 ahead, not "1 ahead, unmerged"', async () => {
      await co(ws, 'checkout', '-b', 'ticket-inherits', 'main');
      await co(ws, 'checkout', 'main');
      // The job's work then went straight onto the shared checkout's main.
      await commit(ws, 'the job, committed to main directly', 'direct.txt', 'd');

      const { statuses } = await svc.getBranchStatuses('p1', ['ticket-inherits'], { baseBranch: 'main' });
      expect(statuses[0]).toMatchObject({ ahead: 0, mergedIntoBase: false });
    });

    it('counts only the branch\'s own commits', async () => {
      await co(ws, 'checkout', '-b', 'ticket-own', 'main');
      await commit(ws, 'own', 'own.txt', 'own');
      await co(ws, 'checkout', 'main');

      const { statuses } = await svc.getBranchStatuses('p1', ['ticket-own'], { baseBranch: 'main' });
      expect(statuses[0]).toMatchObject({ ahead: 1, mergedIntoBase: false });
      const summary = await svc.getBranchSummary('p1', 'ticket-own', { baseBranch: 'main' });
      expect(summary).toMatchObject({ ahead: 1, behind: 0, mergedIntoBase: false });
      expect(summary.authors).toEqual(['T']);
    });

    it('reads as merged once its own work lands on origin, whatever the base still has unpushed', async () => {
      await co(ws, 'checkout', '-b', 'ticket-picked', 'main');
      await commit(ws, 'own', 'own.txt', 'own');
      const own = (await runGit(ws, ['rev-parse', 'HEAD'])).trim();
      // GitHub lands the branch's own change (new SHA) — the base's unpushed
      // commit is not part of it and never reaches origin.
      await co(ws, 'checkout', '-b', 'land', 'origin/main');
      await commit(ws, 'advance origin', 'o.txt', 'o');
      await gitC(ws, 'cherry-pick', own);
      await co(ws, 'push', 'origin', 'land:main');
      await co(ws, 'checkout', 'main');

      const { statuses } = await svc.getBranchStatuses('p1', ['ticket-picked'], { baseBranch: 'main' });
      expect(statuses[0]).toMatchObject({ ahead: 1, mergedIntoBase: true });
    });

    it('agrees with the Open-PR preflight: nothing of its own to open a PR for', async () => {
      const { WorktreeManager } = await import('../WorktreeManager.js');
      await co(ws, 'checkout', '-b', 'ticket-inherits', 'main');

      const work = await new WorktreeManager(path.join(root, 'wt')).getBranchWorkState(ws, 'main');
      const { statuses } = await svc.getBranchStatuses('p1', ['ticket-inherits'], { baseBranch: 'main' });

      expect(work.classification).toBe('empty');
      expect(statuses[0].ahead).toBe(work.aheadOfBase);
    });

    it('the ref-SHA cache recomputes when only the LOCAL base moves', async () => {
      await co(ws, 'checkout', '-b', 'ticket-behind', 'main~1');
      await co(ws, 'checkout', 'main');
      const before = await svc.getBranchStatuses('p1', ['ticket-behind'], { baseBranch: 'main' });
      expect(before.statuses[0].ahead).toBe(0);

      // The branch gains a commit that the local base then takes in by hand.
      await co(ws, 'checkout', 'ticket-behind');
      await commit(ws, 'b1', 'b1.txt', 'b1');
      const mid = await svc.getBranchStatuses('p1', ['ticket-behind'], { baseBranch: 'main' });
      expect(mid.statuses[0].ahead).toBe(1);
      await co(ws, 'checkout', 'main');
      await gitC(ws, 'merge', '--no-ff', 'ticket-behind', '-m', 'local merge');

      const after = await svc.getBranchStatuses('p1', ['ticket-behind'], { baseBranch: 'main' });
      expect(after.statuses[0].ahead).toBe(0);
    });
  });

  it('falls back to the local base when there is no origin/<base> yet', async () => {
    await co(ws, 'branch', '-r', '-D', 'origin/main');
    const { statuses } = await svc.getBranchStatuses('p1', ['ticket-1'], { baseBranch: 'main' });
    expect(statuses[0]).toMatchObject({ baseBranch: 'main', ahead: 2, mergedIntoBase: false });
  });
});
