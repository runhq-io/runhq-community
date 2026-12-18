import { describe, it, expect, vi } from 'vitest';
import { provisionWorktreeForJob } from './jobWorktree.js';

/**
 * Task 4: provisionWorktreeForJob must fork from the project's computed
 * `baseBranch` (override ?? github.defaultBranch mirror ?? null) — not
 * directly from `github.defaultBranch` — so a user-set override actually
 * changes what a worktree forks from.
 */
function makeDeps(over: any = {}) {
  return {
    jobService: { setGitBranch: vi.fn() },
    projectService: {
      get: vi.fn().mockReturnValue({ startingFolder: '/x', baseBranch: 'release', github: { defaultBranch: 'main' } }),
    },
    worktreeManager: { create: vi.fn().mockResolvedValue({ branch: 'ticket-abc12345', worktreePath: '/wt/ticket-abc12345' }) },
    ...over,
  };
}

describe('provisionWorktreeForJob — project.baseBranch override', () => {
  it('forks from project.baseBranch when set, even though github.defaultBranch differs', async () => {
    const deps = makeDeps();
    await provisionWorktreeForJob(deps as any, { jobId: 'job1', projectId: 'p1', canonicalTaskId: 'abc12345xyz' });
    expect(deps.worktreeManager.create).toHaveBeenCalledWith('ticket-abc12345', '/x', 'release');
  });

  it('falls back to github.defaultBranch, then main, when baseBranch is null', async () => {
    const deps = makeDeps({
      projectService: {
        get: vi.fn().mockReturnValue({ startingFolder: '/x', baseBranch: null, github: { defaultBranch: 'main' } }),
      },
    });
    await provisionWorktreeForJob(deps as any, { jobId: 'job1', projectId: 'p1', canonicalTaskId: 'abc12345xyz' });
    expect(deps.worktreeManager.create).toHaveBeenCalledWith('ticket-abc12345', '/x', 'main');
  });
});
