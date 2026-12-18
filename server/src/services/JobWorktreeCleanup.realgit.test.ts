/**
 * JobWorktreeCleanup against a REAL repo whose worktree root is reached through
 * a SYMLINK — which is every deployed workspace: entrypoint.sh does
 * `ln -sf /app/data/home /root` and `HOME=/root`, so jobs record
 * `/root/worktrees/<key>` while `git worktree list` reports the realpath
 * `/app/data/home/worktrees/<key>`. A guard comparing those two strings would
 * refuse every worktree that ever existed (fail-safe — and useless).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Job } from '@runhq/server-protocol';
import { WorktreeManager } from './WorktreeManager.js';
import { JobWorktreeCleanup, type JobWorktreeCleanupDeps } from './JobWorktreeCleanup.js';

const execFileAsync = promisify(execFile);

describe('JobWorktreeCleanup through a symlinked worktree root (real git)', () => {
  let tmp: string;
  let repo: string;
  /** The symlink jobs record paths under — stands in for /root. */
  let linkHome: string;
  /** Where the symlink actually points — stands in for /app/data/home. */
  let realHome: string;
  const git = (cwd: string, ...args: string[]) => execFileAsync('git', args, { cwd });

  beforeEach(async () => {
    tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wt-symlink-'));
    realHome = path.join(tmp, 'real-home');
    linkHome = path.join(tmp, 'root');
    await fs.promises.mkdir(path.join(realHome, 'worktrees'), { recursive: true });
    await fs.promises.symlink(realHome, linkHome);
    repo = path.join(realHome, 'repo');
    await fs.promises.mkdir(repo);
    await git(repo, 'init', '-q', '-b', 'master');
    await git(repo, 'config', 'user.email', 't@example.com');
    await git(repo, 'config', 'user.name', 'T');
    await fs.promises.writeFile(path.join(repo, 'README.md'), 'x\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'init');
  });

  afterEach(async () => {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  });

  function makeCleanup(manager: WorktreeManager, jobs: Job[], branchState: { ahead: number; mergedIntoBase: boolean } = { ahead: 0, mergedIntoBase: false }) {
    const cleared: string[] = [];
    const deps: JobWorktreeCleanupDeps = {
      jobService: {
        get: (id) => jobs.find((j) => j.id === id) ?? null,
        listByProject: () => jobs,
        setGitBranch: (id) => { cleared.push(id); },
      },
      projectService: { get: () => ({ startingFolder: repo, baseBranch: 'master' }) },
      worktreeManager: manager,
      projectRepoService: {
        // Nothing over base by default; only the path question is under test then.
        getBranchStatuses: async (_p, branches) => ({
          statuses: branches.map((b) => ({ branch: b, baseBranch: 'master', ...branchState, mergedIntoBaseAt: null, conflictsWithBase: null })),
          unknown: [],
        }),
      },
    };
    return { cleanup: new JobWorktreeCleanup(deps), cleared };
  }

  it('recognises and removes a worktree the job recorded via the symlink', async () => {
    // Provision exactly as the workspace does: through the symlinked HOME.
    const manager = new WorktreeManager(path.join(linkHome, 'worktrees'));
    const info = await manager.create('ticket-deadbeef', repo, 'master');
    expect(info.worktreePath.startsWith(linkHome)).toBe(true); // what gets persisted
    // …and what git reports is the realpath — a different string.
    const listed = await manager.list(repo);
    expect(listed.map((w) => w.worktreePath)).toContain(path.join(realHome, 'worktrees', 'ticket-deadbeef'));
    expect(listed.map((w) => w.worktreePath)).not.toContain(info.worktreePath);

    const job = { id: 'job_1', projectId: 'p1', status: 'working', gitBranch: info.branch, gitWorktreePath: info.worktreePath } as unknown as Job;
    const { cleanup, cleared } = makeCleanup(manager, [job]);

    const verdict = await cleanup.assess(job);
    expect(verdict).toEqual({ safe: true, reason: 'no_commits', branch: 'ticket-deadbeef', discardable: false });

    const result = await cleanup.removeIfSafe(job);
    expect(result.deleted).toBe(true);
    expect(fs.existsSync(path.join(realHome, 'worktrees', 'ticket-deadbeef'))).toBe(false);
    expect(cleared).toEqual(['job_1']);
  });

  it('still refuses a recorded path that resolves to nothing git lists', async () => {
    const manager = new WorktreeManager(path.join(linkHome, 'worktrees'));
    await manager.create('ticket-deadbeef', repo, 'master');
    const job = { id: 'job_1', projectId: 'p1', status: 'working', gitBranch: 'ticket-deadbeef', gitWorktreePath: path.join(linkHome, 'worktrees', 'ticket-nope') } as unknown as Job;
    const { cleanup } = makeCleanup(manager, [job]);

    expect(await cleanup.assess(job)).toEqual({ safe: false, reason: 'no_worktree', branch: 'ticket-deadbeef', discardable: false });
    await expect(cleanup.remove(job)).rejects.toThrow(/not a linked worktree/);
  });
  it('discards an unmerged, dirty worktree and its local branch only when asked', async () => {
    const manager = new WorktreeManager(path.join(linkHome, 'worktrees'));
    const info = await manager.create('ticket-deadbeef', repo, 'master');
    await fs.promises.writeFile(path.join(info.worktreePath, 'work.txt'), 'not worth keeping\n');
    await git(info.worktreePath, 'add', '.');
    await git(info.worktreePath, 'commit', '-q', '-m', 'unmerged work');
    await fs.promises.writeFile(path.join(info.worktreePath, 'scratch.txt'), 'uncommitted\n');
    const job = { id: 'job_1', projectId: 'p1', status: 'working', gitBranch: info.branch, gitWorktreePath: info.worktreePath } as unknown as Job;
    const { cleanup } = makeCleanup(manager, [job], { ahead: 1, mergedIntoBase: false });
    const onDisk = path.join(realHome, 'worktrees', 'ticket-deadbeef');

    expect(await cleanup.assess(job)).toEqual({ safe: false, reason: 'unmerged', branch: 'ticket-deadbeef', discardable: true });
    expect(await cleanup.removeIfSafe(job)).toEqual({ deleted: false, reason: 'unmerged', branch: 'ticket-deadbeef' });
    expect(fs.existsSync(onDisk)).toBe(true);

    expect(await cleanup.removeIfSafe(job, undefined, { discardWork: true }))
      .toEqual({ deleted: true, reason: 'unmerged', branch: 'ticket-deadbeef' });
    expect(fs.existsSync(onDisk)).toBe(false);
    const { stdout } = await git(repo, 'branch', '--list', 'ticket-deadbeef');
    expect(stdout.trim()).toBe('');
  });
});
