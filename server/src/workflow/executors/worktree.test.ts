import { describe, it, expect, vi } from 'vitest';
import { WorktreeNodeExecutor } from './worktree.js';
import type { ExecutionContext } from './base.js';
import type { WorkflowNode } from '@runhq/server-protocol';

type WorktreeNode = Extract<WorkflowNode, { type: 'worktree' }>;

function makeNode(data: Partial<WorktreeNode['data']> = {}): WorktreeNode {
  return { id: 'wt_1', type: 'worktree', position: { x: 0, y: 0 }, data };
}

function makeDeps(overrides: { project?: any } = {}) {
  const create = vi.fn(async (key: string, _folder: string, _base: string) => ({
    branch: `session/job_1/${key}`,
    worktreePath: `/data/sessions/job_1/${key}`,
    headCommit: 'deadbeef',
  }));
  const setGitBranch = vi.fn();
  const jobService = {
    get: vi.fn(() => ({ projectId: 'proj_1', todoId: 'todo_1' })),
    setGitBranch,
  };
  const projectService = {
    get: vi.fn(() => overrides.project ?? { startingFolder: '/repo', github: { defaultBranch: 'develop' } }),
  };
  return { worktreeManager: { create }, jobService, projectService };
}

function makeExec(ctxJob: Record<string, unknown> = {}): ExecutionContext {
  const emit = vi.fn();
  return {
    runId: 'run_1',
    jobId: 'job_1',
    agentId: 'ag_1',
    ctx: { $job: { jobId: 'job_1', agentName: 'a', ...ctxJob } },
    signal: new AbortController().signal,
    emit,
    getOutgoingEdges: () => [],
    secrets: {},
  } as unknown as ExecutionContext;
}

describe('WorktreeNodeExecutor', () => {
  it('creates a worktree off the project default branch with the ticket-keyed slug, and records it', async () => {
    const deps = makeDeps();
    const exec = makeExec({ canonicalTaskId: 'abcdef0123456789', allTaskDetails: 'do the thing' });
    const out = await new WorktreeNodeExecutor(deps as any).execute(makeNode(), exec);

    expect(deps.worktreeManager.create).toHaveBeenCalledWith('ticket-abcdef01', '/repo', 'develop');
    expect(deps.jobService.setGitBranch).toHaveBeenCalledWith('job_1', 'session/job_1/ticket-abcdef01', '/data/sessions/job_1/ticket-abcdef01');
    expect(out).toEqual({ branch: 'session/job_1/ticket-abcdef01', worktreePath: '/data/sessions/job_1/ticket-abcdef01', baseBranch: 'develop' });
  });

  it('mutates $job: sets gitBranch/gitWorktreePath — and nothing else', async () => {
    const deps = makeDeps();
    const exec = makeExec({ canonicalTaskId: 'abcdef0123456789', allTaskDetails: 'do the thing' });
    await new WorktreeNodeExecutor(deps as any).execute(makeNode(), exec);

    const job$ = (exec.ctx as any).$job;
    expect(job$.gitBranch).toBe('session/job_1/ticket-abcdef01');
    expect(job$.gitWorktreePath).toBe('/data/sessions/job_1/ticket-abcdef01');
    // The node is pure environment provisioning: it must NOT rewrite the
    // task details. The autonomous finish-up instructions are visible text
    // in the template's Terminal command, not a node side effect.
    expect(job$.allTaskDetails).toBe('do the thing');
  });

  it('honors explicit baseBranch and branchName config (with templating)', async () => {
    const deps = makeDeps();
    const exec = makeExec({ canonicalTaskId: 'abcdef0123456789', taskId: 'todo_1' });
    await new WorktreeNodeExecutor(deps as any).execute(
      makeNode({ baseBranch: 'release', branchName: 'feature/{{$job.taskId}}' }),
      exec,
    );
    expect(deps.worktreeManager.create).toHaveBeenCalledWith('feature/todo_1', '/repo', 'release');
  });

  it('falls back to main when the project has no GitHub default branch', async () => {
    const deps = makeDeps({ project: { startingFolder: '/repo', github: null } });
    const exec = makeExec({ canonicalTaskId: 'abcdef0123456789' });
    await new WorktreeNodeExecutor(deps as any).execute(makeNode(), exec);
    expect(deps.worktreeManager.create).toHaveBeenCalledWith('ticket-abcdef01', '/repo', 'main');
  });

  it('throws a clear error when the project has no working folder', async () => {
    const deps = makeDeps({ project: { startingFolder: null, github: null } });
    const exec = makeExec();
    await expect(new WorktreeNodeExecutor(deps as any).execute(makeNode(), exec)).rejects.toThrow(/working folder/);
  });
});
