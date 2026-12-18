import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFile } from 'child_process';
import { promisify } from 'util';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WorktreeManager } from './WorktreeManager.js';
import { branchToAdopt, followJobBranch, type FollowJobBranchDeps, type FollowJobBranchJob } from './jobBranchFollow.js';

const execFileAsync = promisify(execFile);

describe('branchToAdopt', () => {
  const base = {
    recordedBranch: 'ticket-e0000024',
    sharedBranches: new Set(['main', 'production']),
    jobIdsOnBranch: [] as string[],
    jobId: 'job_a',
  };

  it('adopts a new branch the worktree moved to', () => {
    expect(branchToAdopt({ ...base, worktreeBranch: 'tools-download-names\n' }))
      .toEqual({ adopt: true, branch: 'tools-download-names' });
  });

  it('keeps the record when HEAD is detached (mid-merge into base)', () => {
    expect(branchToAdopt({ ...base, worktreeBranch: 'HEAD' })).toEqual({ adopt: false, reason: 'detached' });
  });

  it('does nothing when the branch is already recorded', () => {
    expect(branchToAdopt({ ...base, worktreeBranch: 'ticket-e0000024' })).toEqual({ adopt: false, reason: 'unchanged' });
  });

  it('never claims the base or a deploy environment branch', () => {
    expect(branchToAdopt({ ...base, worktreeBranch: 'main' })).toEqual({ adopt: false, reason: 'shared' });
    expect(branchToAdopt({ ...base, worktreeBranch: 'production' })).toEqual({ adopt: false, reason: 'shared' });
  });

  it("never takes another job's branch", () => {
    expect(branchToAdopt({ ...base, worktreeBranch: 'ticket-other', jobIdsOnBranch: ['job_b'] }))
      .toEqual({ adopt: false, reason: 'held_by_other_job' });
  });
});

/**
 * The regression, end to end against real git: a job whose first PR merged is
 * asked for a different change, and its coder starts a fresh branch off main
 * in the job's worktree, then merges it into main detached. The record must
 * name the new branch — and keep naming it through the detached merge — so
 * the deploy net can map "Merge branch 'tools-download-names'" to the ticket.
 */
describe('followJobBranch (real git worktree)', () => {
  let root: string;
  let repo: string;
  let worktree: string;
  const manager = new WorktreeManager();
  const git = (cwd: string, ...args: string[]) => execFileAsync('git', args, { cwd });

  let job: FollowJobBranchJob & { gitBranch: string | null };
  let ticketBranch: string | null;
  let changed: string[];
  let deps: FollowJobBranchDeps;

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'job-branch-follow-'));
    repo = path.join(root, 'repo');
    worktree = path.join(root, 'wt');
    await fs.promises.mkdir(repo);
    await git(repo, 'init', '-q', '-b', 'main');
    await git(repo, 'config', 'user.email', 't@example.com');
    await git(repo, 'config', 'user.name', 'T');
    await fs.promises.writeFile(path.join(repo, 'a.txt'), 'a\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'init');
    await git(repo, 'worktree', 'add', '-q', '-b', 'ticket-e0000024', worktree);

    job = { id: 'job_a', projectId: 'proj', gitBranch: 'ticket-e0000024', gitWorktreePath: worktree, todoId: 'todo_a' };
    ticketBranch = 'ticket-e0000024';
    changed = [];
    deps = {
      readWorktreeBranch: (p) => manager.currentBranch(p),
      sharedBranches: () => new Set(['main']),
      jobIdsOnBranch: (b) => (b === job.gitBranch ? [job.id] : []),
      setJobBranch: (_id, branch) => { job.gitBranch = branch; return { gitBranch: branch }; },
      setTicketBranch: (_todo, branch) => { ticketBranch = branch; },
      onChanged: (id) => { changed.push(id); },
    };
  });

  afterEach(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  it('follows the coder onto a new branch and keeps it through a detached merge into main', async () => {
    expect(await followJobBranch(job, deps)).toBeNull(); // still on its ticket branch

    await git(worktree, 'switch', '-q', '-c', 'tools-download-names', 'main');
    await fs.promises.writeFile(path.join(worktree, 'b.txt'), 'b\n');
    await git(worktree, 'add', '.');
    await git(worktree, 'commit', '-q', '-m', 'download names');

    expect(await followJobBranch(job, deps)).toBe('tools-download-names');
    expect(job.gitBranch).toBe('tools-download-names');
    expect(ticketBranch).toBe('tools-download-names');
    expect(changed).toEqual(['job_a']);

    // The coder merges it into main from a detached HEAD, as in the regression.
    await git(worktree, 'switch', '-q', '--detach', 'main');
    await git(worktree, 'merge', '--no-ff', '-q', 'tools-download-names', '-m', "Merge branch 'tools-download-names'");

    expect(await followJobBranch(job, deps)).toBeNull();
    expect(job.gitBranch).toBe('tools-download-names');
  });

  it('does not adopt when the move is refused (private browser branch)', async () => {
    await git(worktree, 'switch', '-q', '-c', 'elsewhere');
    deps.setJobBranch = () => ({ gitBranch: 'ticket-e0000024' });
    expect(await followJobBranch(job, deps)).toBeNull();
    expect(ticketBranch).toBe('ticket-e0000024');
    expect(changed).toEqual([]);
  });

  it('leaves a job without a worktree alone', async () => {
    expect(await followJobBranch({ ...job, gitWorktreePath: null }, deps)).toBeNull();
  });
});
