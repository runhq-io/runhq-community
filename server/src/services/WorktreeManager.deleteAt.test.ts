import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WorktreeManager, WorktreeDirtyError } from './WorktreeManager.js';

const execFileAsync = promisify(execFile);

/**
 * Drives WorktreeManager.deleteAt() against a REAL git repository with a REAL
 * linked worktree — no mocking. deleteAt is what the bulk /repo/worktrees DELETE
 * endpoint calls, and unlike delete(key) it removes the worktree at the exact
 * path list() reported, so it must work for a worktree created ANYWHERE (not
 * just RunHQ's ~/worktrees/<slug> layout).
 */
describe('WorktreeManager.deleteAt (real git repo)', () => {
  let root: string;
  let repo: string;
  const manager = new WorktreeManager();
  const git = (cwd: string, ...args: string[]) => execFileAsync('git', args, { cwd });

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wt-del-test-'));
    repo = path.join(root, 'main-repo');
    await fs.promises.mkdir(repo, { recursive: true });
    await git(repo, 'init', '-q', '-b', 'master');
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');
    await fs.promises.writeFile(path.join(repo, 'README.md'), '# test\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'initial');
  });

  afterEach(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  it('removes a worktree at an arbitrary path and deletes its branch', async () => {
    // A worktree OUTSIDE any ~/worktrees/ layout — a sibling of the repo.
    const wtPath = path.join(root, 'sibling-alpha');
    await git(repo, 'worktree', 'add', '-q', '-b', 'feat/alpha', wtPath);
    expect(fs.existsSync(wtPath)).toBe(true);
    // Sanity: the worktree and branch both exist before deletion.
    expect((await manager.list(repo)).map((w) => w.branch)).toContain('feat/alpha');

    await manager.deleteAt(wtPath, 'feat/alpha', repo);

    // The working tree is gone from disk...
    expect(fs.existsSync(wtPath)).toBe(false);
    // ...git no longer tracks it as a worktree...
    expect((await manager.list(repo)).map((w) => w.branch)).not.toContain('feat/alpha');
    // ...and the local branch was deleted.
    const { stdout } = await git(repo, 'branch', '--list', 'feat/alpha');
    expect(stdout.trim()).toBe('');
  });

  it('is idempotent — deleting an already-gone worktree does not throw', async () => {
    const wtPath = path.join(root, 'sibling-beta');
    await git(repo, 'worktree', 'add', '-q', '-b', 'fix/beta', wtPath);
    await manager.deleteAt(wtPath, 'fix/beta', repo);
    // A second delete of the same (now absent) worktree/branch is a no-op.
    await expect(manager.deleteAt(wtPath, 'fix/beta', repo)).resolves.toBeUndefined();
  });

  it('reclaimSpace returns disk held by a deleted branch (delete alone does not)', async () => {
    const dirSize = async (p: string): Promise<number> => {
      let total = 0;
      for (const entry of await fs.promises.readdir(p, { withFileTypes: true })) {
        const full = path.join(p, entry.name);
        if (entry.isDirectory()) total += await dirSize(full);
        else total += (await fs.promises.stat(full)).size;
      }
      return total;
    };

    // A worktree whose branch commits a large (4MB) blob — that content lives in
    // the SHARED object store, not just the checkout. Use RANDOM bytes so git's
    // zlib compression can't shrink it away (identical bytes would compress to
    // nothing and defeat the point of the test).
    const wtPath = path.join(root, 'sibling-big');
    await git(repo, 'worktree', 'add', '-q', '-b', 'feat/big', wtPath);
    await fs.promises.writeFile(path.join(wtPath, 'big.bin'), randomBytes(4 * 1024 * 1024));
    await git(wtPath, 'add', '.');
    await git(wtPath, '-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-q', '-m', 'big');

    const gitDir = path.join(repo, '.git');
    const before = await dirSize(gitDir);

    // Deleting the worktree removes the checkout but ORPHANS the blob — the object
    // store still holds it, so .git barely shrinks.
    await manager.deleteAt(wtPath, 'feat/big', repo);
    const afterDelete = await dirSize(gitDir);
    expect(afterDelete).toBeGreaterThan(3 * 1024 * 1024); // the 4MB blob is still there

    // gc prunes the now-unreachable blob and the space comes back.
    await manager.reclaimSpace(repo);
    const afterGc = await dirSize(gitDir);
    expect(afterGc).toBeLessThan(before - 3 * 1024 * 1024);
  });

  // ── Non-forced removal ────────────────────────────────────────────────────
  // The guarded End Session cleanup must NOT force: `git worktree remove`
  // without --force re-checks the tree for modified/untracked files at the
  // moment of removal, so a tree that turned dirty between the safety
  // assessment and the removal is refused by git itself — atomically, with no
  // window for the check and the delete to disagree.
  describe('without force', () => {
    it('refuses a tree with an untracked file, leaving it intact', async () => {
      const wtPath = path.join(root, 'wt-dirty');
      await git(repo, 'worktree', 'add', '-q', '-b', 'feat/dirty', wtPath);
      await fs.promises.writeFile(path.join(wtPath, 'scratch.txt'), 'unsaved work\n');

      await expect(manager.deleteAt(wtPath, 'feat/dirty', repo, { force: false })).rejects.toBeInstanceOf(WorktreeDirtyError);

      // Nothing was touched: tree, file, worktree registration, branch.
      expect(fs.existsSync(path.join(wtPath, 'scratch.txt'))).toBe(true);
      expect((await manager.list(repo)).map((w) => w.branch)).toContain('feat/dirty');
      expect((await git(repo, 'branch', '--list', 'feat/dirty')).stdout.trim()).not.toBe('');
    });

    it('refuses a tree with a modified tracked file', async () => {
      const wtPath = path.join(root, 'wt-modified');
      await git(repo, 'worktree', 'add', '-q', '-b', 'feat/modified', wtPath);
      await fs.promises.appendFile(path.join(wtPath, 'README.md'), 'edited\n');

      await expect(manager.deleteAt(wtPath, 'feat/modified', repo, { force: false })).rejects.toBeInstanceOf(WorktreeDirtyError);
      expect(fs.existsSync(wtPath)).toBe(true);
    });

    it('refuses an untracked file even when the repo config hides untracked files', async () => {
      // `status.showUntrackedFiles=no` silences untracked files in `git status`
      // AND in git's own worktree-remove dirtiness check. A safety guard that
      // honoured that config would delete real files; ours must override it.
      await git(repo, 'config', 'status.showUntrackedFiles', 'no');
      const wtPath = path.join(root, 'wt-hidden');
      await git(repo, 'worktree', 'add', '-q', '-b', 'feat/hidden', wtPath);
      await fs.promises.writeFile(path.join(wtPath, 'hidden.txt'), 'real work\n');

      await expect(manager.deleteAt(wtPath, 'feat/hidden', repo, { force: false })).rejects.toBeInstanceOf(WorktreeDirtyError);
      expect(fs.existsSync(path.join(wtPath, 'hidden.txt'))).toBe(true);
    });

    it('removes a clean tree that holds only git-ignored files', async () => {
      // Ignored files (.env) are expendable by git's own definition; the dialog
      // says so, and this is what makes the cleanup useful at all.
      const wtPath = path.join(root, 'wt-ignored');
      await git(repo, 'worktree', 'add', '-q', '-b', 'feat/ignored', wtPath);
      await fs.promises.writeFile(path.join(wtPath, '.gitignore'), '.env\n');
      await git(wtPath, 'add', '.gitignore');
      await git(wtPath, 'commit', '-q', '-m', 'ignore env');
      await fs.promises.writeFile(path.join(wtPath, '.env'), 'SECRET=1\n');

      await manager.deleteAt(wtPath, 'feat/ignored', repo, { force: false });

      expect(fs.existsSync(wtPath)).toBe(false);
      expect((await manager.list(repo)).map((w) => w.branch)).not.toContain('feat/ignored');
    });
  });

});
