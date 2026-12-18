import { describe, it, expect, vi } from 'vitest';
import { WorktreeNodeExecutor } from './worktree.js';

function makeExec() {
  return {
    jobId: 'job1',
    ctx: { $job: { canonicalTaskId: 'abc12345' } },
    secrets: {},
    emit: vi.fn(),
  } as any;
}

describe('WorktreeNodeExecutor idempotency', () => {
  it('no-ops (does not call worktreeManager.create) when the job already has a branch', async () => {
    const worktreeManager = { create: vi.fn() };
    const jobService = {
      get: vi.fn().mockReturnValue({ projectId: 'p1', todoId: 't1', gitBranch: 'session/job1/ticket-abc12345', gitWorktreePath: '/wt/job1' }),
      setGitBranch: vi.fn(),
    };
    const projectService = { get: vi.fn().mockReturnValue({ startingFolder: '/repo' }) };
    const exec = new WorktreeNodeExecutor({ jobService, projectService, worktreeManager } as any);
    const result: any = await exec.execute({ type: 'worktree', data: {} } as any, makeExec());
    expect(worktreeManager.create).not.toHaveBeenCalled();
    expect(result.branch).toBe('session/job1/ticket-abc12345');
  });

  it('provisions when the job has no branch yet', async () => {
    const worktreeManager = { create: vi.fn().mockResolvedValue({ branch: 'b', worktreePath: '/wt', headCommit: 'c' }) };
    const jobService = {
      get: vi.fn().mockReturnValue({ projectId: 'p1', todoId: 't1' }),
      setGitBranch: vi.fn(),
    };
    const projectService = { get: vi.fn().mockReturnValue({ startingFolder: '/repo', github: { defaultBranch: 'main' } }) };
    const exec = new WorktreeNodeExecutor({ jobService, projectService, worktreeManager } as any);
    await exec.execute({ type: 'worktree', data: {} } as any, makeExec());
    expect(worktreeManager.create).toHaveBeenCalled();
  });
});
