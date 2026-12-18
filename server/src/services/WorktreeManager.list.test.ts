import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WorktreeManager } from './WorktreeManager.js';

const execFileAsync = promisify(execFile);

/**
 * Drives WorktreeManager.list() against a REAL git repository with REAL
 * worktrees — no mocking of git or the filesystem. This is the exact path the
 * /repo/worktrees endpoint exercises.
 *
 * Regression: list() used to filter to worktrees under ~/worktrees/ only, which
 * discarded every developer worktree (.worktrees/, sibling checkouts) so the
 * Git → Worktrees tab showed "No worktrees yet" despite dozens existing.
 */
describe('WorktreeManager.list (real git repo)', () => {
  let root: string;
  let repo: string;
  const manager = new WorktreeManager();

  const git = (cwd: string, ...args: string[]) => execFileAsync('git', args, { cwd });

  beforeAll(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wt-list-test-'));
    repo = path.join(root, 'main-repo');
    await fs.promises.mkdir(repo, { recursive: true });

    await git(repo, 'init', '-q', '-b', 'master');
    await git(repo, 'config', 'user.email', 'test@example.com');
    await git(repo, 'config', 'user.name', 'Test');
    await fs.promises.writeFile(path.join(repo, 'README.md'), '# test\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'initial');

    // A developer feature worktree inside the repo's .worktrees/ dir.
    await git(repo, 'worktree', 'add', '-q', '-b', 'feat/alpha', path.join(repo, '.worktrees', 'alpha'));
    // A sibling worktree outside the repo tree.
    await git(repo, 'worktree', 'add', '-q', '-b', 'fix/beta', path.join(root, 'sibling-beta'));
    // A Claude Code internal worktree under .claude/worktrees/ — must be hidden.
    await git(repo, 'worktree', 'add', '-q', '-b', 'worktree-agent-x', path.join(repo, '.claude', 'worktrees', 'agent-x'));
  });

  afterAll(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  it('returns developer worktrees, excluding the main checkout and .claude/worktrees', async () => {
    const result = await manager.list(repo);
    const branches = result.map((w) => w.branch).sort();

    expect(branches).toEqual(['feat/alpha', 'fix/beta']);
    // Main checkout (master) is never listed.
    expect(branches).not.toContain('master');
    // Claude Code internal worktree is filtered out.
    expect(branches).not.toContain('worktree-agent-x');
    // Each entry carries its absolute path and HEAD commit.
    for (const wt of result) {
      expect(path.isAbsolute(wt.worktreePath)).toBe(true);
      expect(wt.headCommit).toMatch(/^[0-9a-f]{40}$/);
    }
  });

  it('resolveBaseBranch picks the existing trunk', async () => {
    // origin/HEAD isn't configured here, so it falls through to master/main.
    expect(await manager.resolveBaseBranch(repo, 'develop')).toBe('master');
    expect(await manager.resolveBaseBranch(repo, null)).toBe('master');
  });

  it('diskUsageBytes and createdAtMs report a real footprint and creation time', async () => {
    const alpha = path.join(repo, '.worktrees', 'alpha');

    const size = await manager.diskUsageBytes(alpha);
    expect(size).not.toBeNull();
    expect(size!).toBeGreaterThan(0);

    const createdAt = await manager.createdAtMs(alpha);
    expect(createdAt).not.toBeNull();
    expect(createdAt!).toBeLessThanOrEqual(Date.now());
    expect(createdAt!).toBeGreaterThan(0);

    // A path with no worktree → both probes yield null rather than throwing.
    const missing = path.join(repo, 'does-not-exist');
    expect(await manager.createdAtMs(missing)).toBeNull();
    expect(await manager.diskUsageBytes(missing)).toBeNull();
  });

  it('diskUsageBytes counts files unique to the worktree but excludes hard-linked (shared store) files', async () => {
    // pnpm hard-links every installed package from a shared global store, so an
    // installed worktree's node_modules are hard links (nlink >= 2) into that
    // store — not private copies, and not freed by deleting the worktree. The
    // reported size must reflect only what deleting the worktree would reclaim:
    // its unique (nlink==1) files. A plain `du -sb` would count the shared blob
    // in full for every worktree that links it, overstating each by ~30x.
    const sizeUnique = 4096; // this worktree's own file
    const sizeShared = 1_000_000; // a "store" blob hard-linked in — must NOT count
    const dir = path.join(root, 'hardlink-case');
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(path.join(dir, 'unique.bin'), Buffer.alloc(sizeUnique));

    // One inode, two links (store copy + worktree copy) — the pnpm store shape.
    const storeBlob = path.join(root, 'store-blob.bin');
    await fs.promises.writeFile(storeBlob, Buffer.alloc(sizeShared));
    await fs.promises.link(storeBlob, path.join(dir, 'linked.bin'));

    const size = await manager.diskUsageBytes(dir);
    expect(size).not.toBeNull();
    // Only the unique file's bytes; the 1 MB shared/store-linked file is excluded.
    expect(size!).toBe(sizeUnique);
  });

  it('baseDivergence reports merged vs ahead against the base branch', async () => {
    const alpha = path.join(repo, '.worktrees', 'alpha');

    // feat/alpha has no unique commits yet → never diverged → not "merged".
    expect(await manager.baseDivergence(alpha, 'master')).toEqual({
      aheadOfBase: 0,
      mergedIntoBase: false,
    });

    // Add a unique commit → ahead 1, not merged.
    await fs.promises.writeFile(path.join(alpha, 'a.txt'), 'a\n');
    await git(alpha, 'add', '.');
    await git(alpha, 'commit', '-q', '-m', 'alpha work');
    expect(await manager.baseDivergence(alpha, 'master')).toEqual({
      aheadOfBase: 1,
      mergedIntoBase: false,
    });

    // Advance master independently, then cherry-pick alpha's commit onto it. The
    // distinct parent guarantees a NEW SHA, so the branch tip is no longer an
    // ancestor of master — yet its patch is now present. Patch-id equivalence
    // (`--cherry-pick`) must still report it merged. This is the squash/
    // rebase-merge case the field exists for.
    await fs.promises.writeFile(path.join(repo, 'base.txt'), 'base\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'base advances');
    const alphaSha = (await git(alpha, 'rev-parse', 'HEAD')).stdout.trim();
    await git(repo, 'cherry-pick', alphaSha);
    expect(await manager.baseDivergence(alpha, 'master')).toEqual({
      aheadOfBase: 1,
      mergedIntoBase: true,
    });

    // A base that doesn't exist → unknown (null), not an error.
    expect(await manager.baseDivergence(alpha, 'nope')).toEqual({
      aheadOfBase: null,
      mergedIntoBase: null,
    });
  });
});
