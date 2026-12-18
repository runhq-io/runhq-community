import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WorktreeManager } from './WorktreeManager.js';

const execFileAsync = promisify(execFile);

/**
 * Drives getBranchWorkState() + push() against REAL git repositories with a REAL
 * bare "origin" — no mocking of git. This is the exact path the /open-pr flow
 * exercises when it decides whether a branch is ready for a PR and (on confirm)
 * commits + pushes it.
 *
 * The scenario mirrors production: a task worktree branched off base, with NO
 * upstream configured (the agent hasn't pushed), so `@{upstream}` is unusable —
 * divergence must be measured against origin/<base>.
 */
describe('WorktreeManager.getBranchWorkState / push (real git repo)', () => {
  let root: string;
  let origin: string;
  let repo: string;
  const manager = new WorktreeManager();

  const git = (cwd: string, ...args: string[]) => execFileAsync('git', args, { cwd });

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wt-workstate-'));
    origin = path.join(root, 'origin.git');
    repo = path.join(root, 'checkout');

    // Bare origin with a master branch holding one commit.
    await git(root, 'init', '-q', '--bare', '-b', 'master', origin);
    await git(root, 'clone', '-q', origin, repo);
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');
    await fs.promises.writeFile(path.join(repo, 'README.md'), '# base\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'base');
    await git(repo, 'push', '-q', 'origin', 'master');

    // A task branch off master with NO upstream (never pushed) — production shape.
    await git(repo, 'checkout', '-q', '-b', 'ticket-abc');
  });

  afterEach(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  it('classifies a clean branch with no new commits as empty', async () => {
    const state = await manager.getBranchWorkState(repo, 'master');
    expect(state).toMatchObject({ branch: 'ticket-abc', classification: 'empty', aheadOfBase: 0, uncommittedFiles: 0 });
  });

  it('classifies an unstaged/untracked change as uncommitted', async () => {
    await fs.promises.writeFile(path.join(repo, 'feature.txt'), 'wip\n');
    const state = await manager.getBranchWorkState(repo, 'master');
    expect(state.classification).toBe('uncommitted');
    expect(state.uncommittedFiles).toBe(1);
  });

  it('classifies a committed-but-unpushed branch as unpushed (no upstream)', async () => {
    await fs.promises.writeFile(path.join(repo, 'feature.txt'), 'done\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'feature');

    const state = await manager.getBranchWorkState(repo, 'master');
    expect(state.classification).toBe('unpushed');
    expect(state.aheadOfBase).toBe(1);
    expect(state.pushedUpToDate).toBe(false);
    expect(state.uncommittedFiles).toBe(0);
  });

  it('push() sends the branch to origin, after which state is pushed', async () => {
    await fs.promises.writeFile(path.join(repo, 'feature.txt'), 'done\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'feature');

    await manager.push(repo);

    // origin now has the branch...
    const { stdout } = await git(origin, 'branch', '--list', 'ticket-abc');
    expect(stdout).toContain('ticket-abc');

    // ...and the workspace (which fetched via -u) reports it as pushed.
    await git(repo, 'fetch', '-q', 'origin');
    const state = await manager.getBranchWorkState(repo, 'master');
    expect(state.classification).toBe('pushed');
    expect(state.pushedUpToDate).toBe(true);
  });

  it('commit() then push() takes an uncommitted branch to pushed', async () => {
    await fs.promises.writeFile(path.join(repo, 'feature.txt'), 'wip\n');
    expect((await manager.getBranchWorkState(repo, 'master')).classification).toBe('uncommitted');

    await manager.commit(repo, 'WIP: my task');
    await manager.push(repo);
    await git(repo, 'fetch', '-q', 'origin');

    const state = await manager.getBranchWorkState(repo, 'master');
    expect(state.classification).toBe('pushed');
    expect(state.aheadOfBase).toBe(1);
  });

  it('commit() attributes the commit to the given identity, verbatim, or else to the checkout identity', async () => {
    await fs.promises.writeFile(path.join(repo, 'a.txt'), 'a\n');
    await manager.commit(repo, 'by a member', { name: 'Dana Smith', email: 'dana@example.com' });
    expect((await git(repo, 'log', '-1', '--format=%an <%ae>|%cn <%ce>')).stdout.trim())
      .toBe('Dana Smith <dana@example.com>|Test <test@example.com>');

    await fs.promises.writeFile(path.join(repo, 'b.txt'), 'b\n');
    await manager.commit(repo, 'no author given');
    expect((await git(repo, 'log', '-1', '--format=%an <%ae>')).stdout.trim()).toBe('Test <test@example.com>');
  });

  it('stays pushed when the pushed branch also has incidental local edits', async () => {
    // The reported bug: the agent committed + pushed everything, but the worktree
    // still holds an unrelated dirty file (a runtime lock file, agent scratch, an
    // editor artifact). The PR-able commits are ALL on the remote, so "New PR"
    // must open the PR — not demand a WIP commit of whatever the tree happens to
    // hold. Dirtiness only blocks a PR when the remote doesn't already have the
    // commits.
    await fs.promises.writeFile(path.join(repo, 'feature.txt'), 'done\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'feature');
    await manager.push(repo);
    await git(repo, 'fetch', '-q', 'origin');

    await fs.promises.writeFile(path.join(repo, 'README.md'), '# base\ntouched by a background process\n');

    const state = await manager.getBranchWorkState(repo, 'master');
    expect(state.classification).toBe('pushed');
    expect(state.pushedUpToDate).toBe(true);
    expect(state.aheadOfBase).toBe(1);
    // The dirt is still reported — callers that care (reopen-on-resume) read it.
    expect(state.uncommittedFiles).toBe(1);
  });

  it('classifies dirt on a branch with nothing pushed yet as uncommitted', async () => {
    // Counterpart to the case above: with no commits over base, the dirty tree IS
    // the only work, so it must still be committed before a PR can exist.
    await fs.promises.writeFile(path.join(repo, 'feature.txt'), 'wip\n');
    const state = await manager.getBranchWorkState(repo, 'master');
    expect(state.classification).toBe('uncommitted');
    expect(state.pushedUpToDate).toBe(false);
  });

  it('classifies dirt alongside unpushed commits as uncommitted', async () => {
    // Commits exist but the remote doesn't have them, so the dialog is still the
    // right answer — the confirm path commits the dirt and pushes both.
    await fs.promises.writeFile(path.join(repo, 'feature.txt'), 'done\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'feature');
    await fs.promises.writeFile(path.join(repo, 'extra.txt'), 'more\n');

    const state = await manager.getBranchWorkState(repo, 'master');
    expect(state.classification).toBe('uncommitted');
    expect(state.pushedUpToDate).toBe(false);
  });

  it('treats a null base as no divergence (aheadOfBase 0)', async () => {
    await fs.promises.writeFile(path.join(repo, 'feature.txt'), 'done\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'feature');

    const state = await manager.getBranchWorkState(repo, null);
    expect(state.aheadOfBase).toBe(0);
    // Clean tree + no measurable divergence → empty (nothing we can PR without a base).
    expect(state.classification).toBe('empty');
  });
  describe('pushJobBranch() — the server publishing a job branch the job cannot push itself', () => {
    const remoteHead = async (branch: string) => (await git(origin, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).catch(() => ({ stdout: '' }))).stdout.trim();

    it('pushes the named branch, not whatever HEAD the job left checked out', async () => {
      await fs.promises.writeFile(path.join(repo, 'feature.txt'), 'done\n');
      await git(repo, 'add', '.');
      await git(repo, 'commit', '-q', '-m', 'feature');
      const branchHead = (await git(repo, 'rev-parse', 'HEAD')).stdout.trim();
      // The job switches to the base and commits there: none of that is the server's to publish.
      await git(repo, 'checkout', '-q', 'master');
      await fs.promises.writeFile(path.join(repo, 'stray.txt'), 'x\n');
      await git(repo, 'add', '.');
      await git(repo, 'commit', '-q', '-m', 'stray on base');
      const originMaster = await remoteHead('master');

      expect(await manager.pushJobBranch(repo, 'ticket-abc', 'master')).toBe('pushed');
      expect(await remoteHead('ticket-abc')).toBe(branchHead);
      expect(await remoteHead('master')).toBe(originMaster);
    });

    it('does not push a branch with nothing over base', async () => {
      expect(await manager.pushJobBranch(repo, 'ticket-abc', 'master')).toBe('empty');
      expect(await remoteHead('ticket-abc')).toBe('');
    });

    it('never forces over a remote branch that moved', async () => {
      await fs.promises.writeFile(path.join(repo, 'feature.txt'), 'one\n');
      await git(repo, 'add', '.');
      await git(repo, 'commit', '-q', '-m', 'one');
      await manager.pushJobBranch(repo, 'ticket-abc', 'master');
      const pushed = await remoteHead('ticket-abc');
      await git(repo, 'reset', '-q', '--hard', 'master');
      await fs.promises.writeFile(path.join(repo, 'feature.txt'), 'rewritten\n');
      await git(repo, 'add', '.');
      await git(repo, 'commit', '-q', '-m', 'rewritten');

      await expect(manager.pushJobBranch(repo, 'ticket-abc', 'master')).rejects.toThrow();
      expect(await remoteHead('ticket-abc')).toBe(pushed);
    });

    it('refuses a branch field that is an option or a refspec', async () => {
      await expect(manager.pushJobBranch(repo, '--force', 'master')).rejects.toThrow();
      await expect(manager.pushJobBranch(repo, 'ticket-abc:master', 'master')).rejects.toThrow();
    });
  });
});
