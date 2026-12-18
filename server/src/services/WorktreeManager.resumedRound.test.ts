import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WorktreeManager } from './WorktreeManager.js';

const execFileAsync = promisify(execFile);

/**
 * Drives getResumedRoundWork() against REAL git repositories with a REAL bare
 * "origin" — no mocking of git.
 *
 * The scenario under test is the one the ticket is about: a task branch that
 * ALREADY SHIPPED (its PR merged), whose session is then resumed and asked to
 * do more. The measurement has to tell "the agent is doing a new round of
 * work" apart from "this is the same code that shipped", under both landing
 * strategies — a merge commit (branch contained in base) and a squash merge
 * (branch permanently diverged from base).
 */
describe('WorktreeManager.getResumedRoundWork (real git repo)', () => {
  let root: string;
  let origin: string;
  let repo: string;
  const manager = new WorktreeManager();

  const git = (cwd: string, ...args: string[]) => execFileAsync('git', args, { cwd });
  const write = (rel: string, body: string) =>
    fs.promises.mkdir(path.dirname(path.join(repo, rel)), { recursive: true })
      .then(() => fs.promises.writeFile(path.join(repo, rel), body));
  const lines = (n: number, tag = 'x') => Array.from({ length: n }, (_, i) => `${tag} line ${i}`).join('\n') + '\n';

  /** The branch's first round: a feature commit, pushed — i.e. what the PR held. */
  const shipFirstRound = async () => {
    await write('feature.ts', lines(10, 'shipped'));
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'feature');
    await git(repo, 'push', '-q', '-u', 'origin', 'ticket-abc');
  };

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wt-resumed-'));
    origin = path.join(root, 'origin.git');
    repo = path.join(root, 'checkout');

    await git(root, 'init', '-q', '--bare', '-b', 'master', origin);
    await git(root, 'clone', '-q', origin, repo);
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');
    await write('README.md', '# base\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'base');
    await git(repo, 'push', '-q', 'origin', 'master');
    await git(repo, 'checkout', '-q', '-b', 'ticket-abc');
  });

  afterEach(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  /**
   * Land the branch in master the way GitHub's "Merge pull request" button does
   * (a merge commit), then fetch so the worktree sees it — the state a shipped
   * ticket's worktree is actually in when its session is resumed.
   */
  const landAsMergeCommit = async () => {
    const clone = path.join(root, 'integrator');
    await git(root, 'clone', '-q', origin, clone);
    await git(clone, 'config', 'user.email', 'test@example.com');
    await git(clone, 'config', 'user.name', 'Test');
    await git(clone, 'merge', '-q', '--no-ff', '-m', 'Merge PR', 'origin/ticket-abc');
    await git(clone, 'push', '-q', 'origin', 'master');
    await git(repo, 'fetch', '-q', 'origin');
  };

  /** Land it the way "Squash and merge" does: base gets the content, not the commits. */
  const landAsSquash = async () => {
    const clone = path.join(root, 'integrator');
    await git(root, 'clone', '-q', origin, clone);
    await git(clone, 'config', 'user.email', 'test@example.com');
    await git(clone, 'config', 'user.name', 'Test');
    await git(clone, 'merge', '-q', '--squash', 'origin/ticket-abc');
    await git(clone, 'commit', '-q', '-m', 'Squashed PR');
    await git(clone, 'push', '-q', 'origin', 'master');
    await git(repo, 'fetch', '-q', 'origin');
  };

  describe('a shipped branch whose session is resumed but idle', () => {
    for (const [label, land] of [['merge commit', landAsMergeCommit], ['squash merge', landAsSquash]] as const) {
      it(`reports no new work after a ${label} landing`, async () => {
        await shipFirstRound();
        await land();

        const work = await manager.getResumedRoundWork(repo);
        expect(work).toMatchObject({ branch: 'ticket-abc', commitsAhead: 0, changedFiles: 0, changedLines: 0 });
      });
    }
  });

  it('anchors on origin/<branch>, so the shipped round is never counted as new work', async () => {
    await shipFirstRound();
    await landAsSquash();

    const work = await manager.getResumedRoundWork(repo);
    const originTip = (await git(repo, 'rev-parse', 'origin/ticket-abc')).stdout.trim();
    expect(work.anchorSha).toBe(originTip);
  });

  it('counts uncommitted edits to tracked files made after the ticket shipped', async () => {
    await shipFirstRound();
    await landAsMergeCommit();
    await write('feature.ts', lines(10, 'shipped') + lines(30, 'round two'));

    const work = await manager.getResumedRoundWork(repo);
    expect(work.commitsAhead).toBe(0);
    expect(work.changedFiles).toBe(1);
    expect(work.changedLines).toBe(30);
  });

  it('counts brand-new untracked files — a diff against the anchor cannot see them', async () => {
    await shipFirstRound();
    await landAsMergeCommit();
    await write('src/newModule.ts', lines(42, 'new'));

    const work = await manager.getResumedRoundWork(repo);
    expect(work.changedFiles).toBe(1);
    expect(work.changedLines).toBe(42);
  });

  it('counts commits the resumed round made but has not pushed', async () => {
    await shipFirstRound();
    await landAsMergeCommit();
    await write('feature.ts', lines(10, 'shipped') + lines(3, 'round two'));
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'round two');

    const work = await manager.getResumedRoundWork(repo);
    expect(work.commitsAhead).toBe(1);
    expect(work.changedFiles).toBe(1);
    expect(work.changedLines).toBe(3);
  });

  it('ignores coder-runtime state — a rewritten lock file is not a round of work', async () => {
    await write('.claude/scheduled_tasks.lock', 'pid=1\n');
    await git(repo, 'add', '-f', '.claude/scheduled_tasks.lock');
    await shipFirstRound();
    await landAsMergeCommit();
    // The harness deletes and rewrites its lock as a session runs.
    await fs.promises.rm(path.join(repo, '.claude/scheduled_tasks.lock'));
    await write('.claude/other.lock', 'pid=2\n');

    const work = await manager.getResumedRoundWork(repo);
    expect(work).toMatchObject({ changedFiles: 0, changedLines: 0 });
  });

  it('counts ordinary repo content under .claude/ — only runtime state is exempt', async () => {
    await shipFirstRound();
    await landAsMergeCommit();
    await write('.claude/skills/thing/SKILL.md', lines(25, 'skill'));

    const work = await manager.getResumedRoundWork(repo);
    expect(work).toMatchObject({ changedFiles: 1, changedLines: 25 });
  });

  it('counts a binary file as a changed file but contributes no lines', async () => {
    await shipFirstRound();
    await landAsMergeCommit();
    await fs.promises.writeFile(path.join(repo, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));

    const work = await manager.getResumedRoundWork(repo);
    expect(work).toMatchObject({ changedFiles: 1, changedLines: 0 });
  });

  // git C-quotes non-ASCII paths in `status --porcelain` ("src/\355\225\234.ts").
  // Read literally, the file is not found and its lines go uncounted.
  it('counts an untracked file whose name git quotes', async () => {
    await shipFirstRound();
    await landAsMergeCommit();
    await write('src/한글파일.ts', lines(30, 'hangul'));

    const work = await manager.getResumedRoundWork(repo);
    expect(work).toMatchObject({ changedFiles: 1, changedLines: 30 });
  });

  it('counts an untracked file whose name has a space', async () => {
    await shipFirstRound();
    await landAsMergeCommit();
    await write('src/new module.ts', lines(30, 'spaced'));

    const work = await manager.getResumedRoundWork(repo);
    expect(work).toMatchObject({ changedFiles: 1, changedLines: 30 });
  });

  // A clone usually has an `origin/HEAD` symbolic ref; resolving it for a
  // detached checkout would anchor on the base branch and read the whole
  // history as this round's work.
  it('does not mistake origin/HEAD for the branch tip on a detached HEAD', async () => {
    await shipFirstRound();
    await landAsMergeCommit();
    await git(repo, 'remote', 'set-head', 'origin', 'master');
    await git(repo, 'checkout', '-q', '--detach');

    const work = await manager.getResumedRoundWork(repo);
    const head = (await git(repo, 'rev-parse', 'HEAD')).stdout.trim();
    expect(work).toMatchObject({ branch: 'HEAD', anchorSha: head, commitsAhead: 0, changedFiles: 0, changedLines: 0 });
  });

  it('falls back to HEAD as the anchor on a branch the remote never received', async () => {
    await write('feature.ts', lines(10, 'local'));
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'local only');

    const work = await manager.getResumedRoundWork(repo);
    const head = (await git(repo, 'rev-parse', 'HEAD')).stdout.trim();
    expect(work).toMatchObject({ anchorSha: head, commitsAhead: 0, changedFiles: 0 });
  });
});
