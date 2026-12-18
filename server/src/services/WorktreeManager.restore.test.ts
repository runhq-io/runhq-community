import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WorktreeManager } from './WorktreeManager.js';

const execFileAsync = promisify(execFile);

/**
 * Drives WorktreeManager.restore() against a REAL git repo + origin.
 *
 * Regression (ticket e0100012): a merged job's worktree directory was gone
 * while the job still recorded it, so Resume launched its Claude coder into a
 * directory that did not exist — the spawn failed, nothing was shown. restore()
 * puts the tree back at the RECORDED path (Claude files the conversation under
 * it) on the job's OWN branch, never a fresh one.
 */
describe('WorktreeManager.restore (real git repo)', () => {
  let root: string;
  let checkout: string;
  let worktreePath: string;
  let manager: WorktreeManager;
  const branch = 'ticket-e0000016';

  const git = (cwd: string, ...args: string[]) => execFileAsync('git', args, { cwd });
  const sha = async (cwd: string, ref: string) => (await git(cwd, 'rev-parse', ref)).stdout.trim();

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wt-restore-'));
    const origin = path.join(root, 'origin.git');
    checkout = path.join(root, 'checkout');
    await fs.promises.mkdir(origin, { recursive: true });
    await git(origin, 'init', '-q', '--bare', '-b', 'main');
    await git(root, 'clone', '-q', origin, checkout);
    await git(checkout, 'config', 'user.email', 't@example.com');
    await git(checkout, 'config', 'user.name', 'T');
    await fs.promises.writeFile(path.join(checkout, 'app.js'), 'v1\n');
    await git(checkout, 'add', '-A');
    await git(checkout, 'commit', '-qm', 'base');
    await git(checkout, 'push', '-q', 'origin', 'main');

    manager = new WorktreeManager(path.join(root, 'worktrees'));
    const created = await manager.create(branch, checkout, 'main');
    worktreePath = created.worktreePath;
    await fs.promises.writeFile(path.join(worktreePath, 'app.js'), 'the job\'s work\n');
    await git(worktreePath, 'commit', '-qam', 'job work');
    await git(worktreePath, 'push', '-q', 'origin', branch);
  });

  afterEach(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  it('puts a deleted worktree back at its recorded path on its own branch', async () => {
    const jobTip = await sha(worktreePath, 'HEAD');
    await fs.promises.rm(worktreePath, { recursive: true, force: true });

    const restored = await manager.restore(worktreePath, branch, checkout);

    expect(restored.worktreePath).toBe(worktreePath);
    expect(restored.headCommit).toBe(jobTip);
    expect((await git(worktreePath, 'branch', '--show-current')).stdout.trim()).toBe(branch);
    expect(await fs.promises.readFile(path.join(worktreePath, 'app.js'), 'utf8')).toBe('the job\'s work\n');
  });

  it('recovers the branch from origin when the local branch was deleted too', async () => {
    const jobTip = await sha(worktreePath, 'HEAD');
    await git(checkout, 'worktree', 'remove', '--force', worktreePath);
    await git(checkout, 'branch', '-D', branch);

    const restored = await manager.restore(worktreePath, branch, checkout);

    expect(restored.headCommit).toBe(jobTip);
    expect((await git(worktreePath, 'branch', '--show-current')).stdout.trim()).toBe(branch);
  });

  it('refuses, naming the branch, when the branch exists nowhere', async () => {
    await git(checkout, 'worktree', 'remove', '--force', worktreePath);
    await git(checkout, 'branch', '-D', branch);
    await git(checkout, 'push', '-q', 'origin', '--delete', branch);
    await git(checkout, 'fetch', '-q', '--prune', 'origin');

    await expect(manager.restore(worktreePath, branch, checkout)).rejects.toThrow(`branch ${branch} no longer exists`);
    expect(fs.existsSync(worktreePath)).toBe(false);
  });

  it('leaves a worktree that is still there untouched', async () => {
    await fs.promises.writeFile(path.join(worktreePath, 'scratch.txt'), 'uncommitted\n');
    const restored = await manager.restore(worktreePath, branch, checkout);
    expect(restored.worktreePath).toBe(worktreePath);
    expect(fs.existsSync(path.join(worktreePath, 'scratch.txt'))).toBe(true);
  });
});
