/**
 * Integration test: provisionWorktreeForJob against a REAL git repo and the
 * REAL WorktreeManager (no mocks for the git layer). Proves the per-task
 * worktree is physically created on disk on a `session/.../ticket-<8hex>`
 * branch and recorded on the job — the same path the interactive POST /api/jobs
 * and scheduled JobCreator entry points drive.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { promisify } from 'util';
import { exec as execCb } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WorktreeManager } from '../services/WorktreeManager.js';
import { provisionWorktreeForJob } from './jobWorktree.js';

const exec = promisify(execCb);

async function makeRepo(): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wt-itest-'));
  await exec('git init -b main', { cwd: dir });
  await exec('git config user.email test@test.invalid && git config user.name Test', { cwd: dir });
  await fs.promises.writeFile(path.join(dir, 'README.md'), '# itest\n');
  await exec('git add -A && git commit -m init', { cwd: dir });
  return dir;
}

describe('provisionWorktreeForJob (real git)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const c of cleanups.splice(0)) { try { await c(); } catch { /* ignore */ } }
  });

  it('creates a real worktree on a ticket branch and records it on the job', async () => {
    const repo = await makeRepo();
    // Unique job id so the worktree path (~/sessions/<jobId>) cannot collide.
    const jobId = `job_itest_${Date.now().toString(36)}_${Math.floor(performance.now())}`;
    const worktreeManager = new WorktreeManager();

    let recorded: { branch?: string; path?: string } = {};
    const jobService = {
      setGitBranch: (_id: string, branch: string, worktreePath?: string) => {
        recorded = { branch, path: worktreePath };
      },
    };
    const projectService = {
      get: () => ({ startingFolder: repo, github: { defaultBranch: 'main' } }),
    };

    cleanups.push(async () => {
      // Worktrees are keyed by ticket slug now, not job id.
      await worktreeManager.delete('ticket-abcdef01', repo).catch(() => {});
      await fs.promises.rm(repo, { recursive: true, force: true }).catch(() => {});
    });

    const ok = await provisionWorktreeForJob(
      { jobService, projectService, worktreeManager } as any,
      { jobId, projectId: 'p1', canonicalTaskId: 'abcdef0123456789' },
    );

    expect(ok).toBe(true);

    // Branch is the deterministic ticket-<8hex> slug (PR auto-link), keyed by
    // ticket — no session/<jobId>/ prefix.
    const expectedBranch = `ticket-abcdef01`;
    expect(recorded.branch).toBe(expectedBranch);
    expect(recorded.path).toBeTruthy();
    // Path is ticket-keyed under ~/worktrees/.
    expect(recorded.path).toContain('worktrees/ticket-abcdef01');

    // The worktree directory really exists and is checked out on that branch.
    expect(fs.existsSync(recorded.path!)).toBe(true);
    const { stdout } = await exec('git rev-parse --abbrev-ref HEAD', { cwd: recorded.path! });
    expect(stdout.trim()).toBe(expectedBranch);

    // And git recognizes it as a linked worktree of the base repo on the
    // ticket branch. (Match on the branch, not the path: git canonicalizes the
    // worktree path through symlinks, e.g. /root → /app/data/home, so the
    // recorded ~/sessions path and the listed path can differ textually.)
    const { stdout: list } = await exec('git worktree list', { cwd: repo });
    expect(list).toContain(expectedBranch);
  });
});
