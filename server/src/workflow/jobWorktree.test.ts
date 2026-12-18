import { describe, it, expect, vi } from 'vitest';
import { strictCoderWorktreeSlug, provisionWorktreeForJob } from './jobWorktree.js';

describe('strictCoderWorktreeSlug', () => {
  it('uses the canonical task id (first 8) when present', () => {
    expect(strictCoderWorktreeSlug('job_xyz', 'abcdef0123456789')).toBe('ticket-abcdef01');
  });
  it('falls back to the job id when there is no canonical task', () => {
    expect(strictCoderWorktreeSlug('job_abcdef0123', null)).toBe('ticket-job_abcd');
    expect(strictCoderWorktreeSlug('job_abcdef0123', undefined)).toBe('ticket-job_abcd');
  });
});

function makeDeps(over: any = {}) {
  return {
    jobService: { setGitBranch: vi.fn() },
    projectService: { get: vi.fn().mockReturnValue({ startingFolder: '/repo', github: { defaultBranch: 'main' } }) },
    worktreeManager: { create: vi.fn().mockResolvedValue({ branch: 'ticket-abc12345', worktreePath: '/wt/ticket-abc12345' }) },
    ...over,
  };
}

describe('provisionWorktreeForJob', () => {
  it('provisions a ticket-keyed worktree and records it on the job', async () => {
    const deps = makeDeps();
    const ok = await provisionWorktreeForJob(deps as any, { jobId: 'job1', projectId: 'p1', canonicalTaskId: 'abc12345xyz' });
    expect(ok).toBe(true);
    // Keyed by the ticket slug (not the job id), 3-arg signature.
    expect(deps.worktreeManager.create).toHaveBeenCalledWith('ticket-abc12345', '/repo', 'main');
    expect(deps.jobService.setGitBranch).toHaveBeenCalledWith('job1', 'ticket-abc12345', '/wt/ticket-abc12345');
  });

  it('returns false (no throw) when project has no startingFolder', async () => {
    const deps = makeDeps({ projectService: { get: vi.fn().mockReturnValue({ startingFolder: null }) } });
    const ok = await provisionWorktreeForJob(deps as any, { jobId: 'job1', projectId: 'p1', canonicalTaskId: 'abc' });
    expect(ok).toBe(false);
    expect(deps.worktreeManager.create).not.toHaveBeenCalled();
  });

  it('returns false when projectId is missing', async () => {
    const deps = makeDeps();
    const ok = await provisionWorktreeForJob(deps as any, { jobId: 'job1', projectId: null, canonicalTaskId: 'abc' });
    expect(ok).toBe(false);
  });

  it('returns false (swallows error) when worktree creation throws', async () => {
    const deps = makeDeps({ worktreeManager: { create: vi.fn().mockRejectedValue(new Error('git boom')) } });
    const ok = await provisionWorktreeForJob(deps as any, { jobId: 'job1', projectId: 'p1', canonicalTaskId: 'abc' });
    expect(ok).toBe(false);
    expect(deps.jobService.setGitBranch).not.toHaveBeenCalled();
  });

  it('falls back to base branch main when no github default', async () => {
    const deps = makeDeps({ projectService: { get: vi.fn().mockReturnValue({ startingFolder: '/repo', github: null }) } });
    await provisionWorktreeForJob(deps as any, { jobId: 'job1', projectId: 'p1', canonicalTaskId: 'abc12345' });
    expect(deps.worktreeManager.create).toHaveBeenCalledWith('ticket-abc12345', '/repo', 'main');
  });

  it('mirrors the branch onto the durable task state (keyed by canonical task id)', async () => {
    const canonicalTaskExecutionStateService = { setGitBranchByCanonicalTaskId: vi.fn() };
    const deps = makeDeps({ canonicalTaskExecutionStateService });
    await provisionWorktreeForJob(deps as any, { jobId: 'job1', projectId: 'p1', canonicalTaskId: 'abc12345xyz' });
    expect(canonicalTaskExecutionStateService.setGitBranchByCanonicalTaskId).toHaveBeenCalledWith('abc12345xyz', 'ticket-abc12345');
  });

  it('skips the task mirror when there is no canonical task id', async () => {
    const canonicalTaskExecutionStateService = { setGitBranchByCanonicalTaskId: vi.fn() };
    const deps = makeDeps({ canonicalTaskExecutionStateService });
    await provisionWorktreeForJob(deps as any, { jobId: 'job1', projectId: 'p1', canonicalTaskId: null });
    expect(canonicalTaskExecutionStateService.setGitBranchByCanonicalTaskId).not.toHaveBeenCalled();
  });
});
