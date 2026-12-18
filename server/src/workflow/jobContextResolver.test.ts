import { describe, it, expect, vi } from 'vitest';
import { makeJobContextResolver } from './jobContextResolver.js';
import { coderWorkingDir } from './executors/terminal.js';
import { LIVE_CHAT_INSTRUCTIONS } from './templates.js';
import type { Job, Todo } from '@runhq/server-protocol';
import type { JobService } from '../services/JobService.js';
import type { AgentEntityService } from '../services/AgentEntityService.js';
import type { TaskExecutionContextService } from '../services/TaskExecutionContextService.js';

function makeJob(over: Partial<Job> = {}): Job {
  return {
    id: 'job_1',
    serverId: 'srv_test',
    projectId: 'proj_test',
    agentId: 'ae_1',
    todoId: null,
    name: null,
    status: 'idle',
    statusSummary: null,
    objective: null,
    result: null,
    error: null,
    currentNode: null,
    currentNodeType: null,
    activeModality: null,
    executionType: null,
    gitBranch: null,
    gitWorktreePath: null,
    previewUrl: null,
    previewPort: null,
    lastSeen: null,
    openclawPort: null,
    openclawPid: null,
    nextCheckAt: null,
    summary: null,
    configSnapshot: null,
    channelId: 'chan_1',
    createdAt: 0,
    updatedAt: 0,
    closedAt: null,
    sortOrder: 0,
    archivedAt: null,
    ...over,
  } as Job;
}

function makeDeps(job: Job, opts: { todo?: Todo | null; allDetails?: string } = {}) {
  const jobService = { get: vi.fn(() => job) } as unknown as JobService;
  const agentEntityService = { get: vi.fn(() => ({ id: job.agentId, name: 'Agent 1' })) } as unknown as AgentEntityService;
  const taskReader = opts.todo !== undefined ? { get: vi.fn(async () => opts.todo ?? null) } : undefined;
  const taskExecutionContext = opts.allDetails
    ? ({ buildTaskDetailsBlock: vi.fn(async () => opts.allDetails!) } as unknown as TaskExecutionContextService)
    : undefined;
  return { jobService, agentEntityService, taskReader, taskExecutionContext };
}

describe('makeJobContextResolver — untrusted flag (fail-closed secrets)', () => {
  it('surfaces ctx.untrusted=true for an untrusted (widget-origin) job', async () => {
    const job = makeJob({ untrusted: true } as Partial<Job>);
    const ctx = await makeJobContextResolver(makeDeps(job)).resolve(job.id);
    expect(ctx?.untrusted).toBe(true);
  });

  it('leaves untrusted unset for a trusted/native job', async () => {
    const job = makeJob({ untrusted: false } as Partial<Job>);
    const ctx = await makeJobContextResolver(makeDeps(job)).resolve(job.id);
    expect(ctx?.untrusted).toBeUndefined();
  });
});

describe('makeJobContextResolver — todoless objective fallback', () => {
  it("falls back to job.objective for allTaskDetails when there's no todo", async () => {
    const job = makeJob({ objective: 'make blog posts every day' });
    const resolver = makeJobContextResolver(makeDeps(job));

    const ctx = await resolver.resolve(job.id);

    expect(ctx).toBeDefined();
    expect(ctx!.allTaskDetails).toBe('make blog posts every day');
    expect(ctx!.taskTitle).toBe('make blog posts every day');
  });

  it('omits allTaskDetails when neither todo nor objective is available', async () => {
    const job = makeJob({ objective: null });
    const resolver = makeJobContextResolver(makeDeps(job));

    const ctx = await resolver.resolve(job.id);

    expect(ctx).toBeDefined();
    expect(ctx!.allTaskDetails).toBeUndefined();
    expect(ctx!.taskTitle).toBeUndefined();
  });

  it('falls back to job.id for taskId when there is no todoId, so {{$job.taskId}} always resolves', async () => {
    const job = makeJob({ todoId: null, objective: 'do a thing' });
    const resolver = makeJobContextResolver(makeDeps(job));

    const ctx = await resolver.resolve(job.id);

    expect(ctx).toBeDefined();
    expect(ctx!.taskId).toBe(job.id);
  });

  it('prefers todo-derived allTaskDetails over job.objective when both exist', async () => {
    const job = makeJob({
      todoId: 'todo_1',
      objective: 'fallback objective should not be used',
    });
    const todo: Todo = {
      id: 'todo_1',
      title: 'Real Todo Title',
      description: null,
      status: 'todo',
    } as unknown as Todo;

    const resolver = makeJobContextResolver(
      makeDeps(job, { todo, allDetails: '# Task: Real Todo Title\n\nFull details from todo' }),
    );

    const ctx = await resolver.resolve(job.id);

    expect(ctx!.allTaskDetails).toBe('# Task: Real Todo Title\n\nFull details from todo');
    expect(ctx!.taskTitle).toBe('Real Todo Title');
  });

  it('uses job.objective when todo exists but taskExecutionContext.buildTaskDetailsBlock fails', async () => {
    const job = makeJob({
      todoId: 'todo_1',
      objective: 'objective fallback for broken todo build',
    });
    const todo: Todo = { id: 'todo_1', title: 'T', description: null, status: 'todo' } as unknown as Todo;

    const deps = makeDeps(job, { todo });
    deps.taskExecutionContext = {
      buildTaskDetailsBlock: vi.fn(async () => {
        throw new Error('boom');
      }),
    } as unknown as TaskExecutionContextService;

    const resolver = makeJobContextResolver(deps);
    const ctx = await resolver.resolve(job.id);

    // Resolver swallowed the buildTaskDetailsBlock failure; objective filled the gap.
    expect(ctx!.allTaskDetails).toBe('objective fallback for broken todo build');
  });
});

describe('makeJobContextResolver — allTaskDetails is task content only', () => {
  const todo = { id: 'todo_1', title: 'Add CSV export', description: 'desc' } as unknown as Todo;

  it('does NOT inject finish-up instructions for a worktree-backed job (they are template content)', async () => {
    // The autonomous commit → push → ready-for-review instructions are
    // VISIBLE text in the autonomous templates' Terminal command
    // (AUTONOMOUS_FINISH_INSTRUCTIONS in templates.ts) — the resolver must
    // never rewrite the task details behind the graph's back.
    const job = makeJob({ todoId: 'todo_1', gitWorktreePath: '/sessions/job_1', gitBranch: 'ticket-abc' });
    const resolver = makeJobContextResolver(makeDeps(job, { todo, allDetails: 'Task: Add CSV export' }));
    const ctx = await resolver.resolve(job.id);
    expect(ctx!.allTaskDetails).toBe('Task: Add CSV export');
    expect(ctx!.allTaskDetails).not.toContain('git push');
  });

  it('does NOT inject them for a non-worktree (ordinary workspace-assign) job either', async () => {
    const job = makeJob({ todoId: 'todo_1', gitWorktreePath: null });
    const resolver = makeJobContextResolver(makeDeps(job, { todo, allDetails: 'Task: Add CSV export' }));
    const ctx = await resolver.resolve(job.id);
    expect(ctx!.allTaskDetails).toBe('Task: Add CSV export');
    expect(ctx!.allTaskDetails).not.toContain('git push');
  });
});

describe('makeJobContextResolver — liveChatInstructions (who reads the job)', () => {
  const resolveFor = async (job: Job, todo?: Todo | null) =>
    (await makeJobContextResolver(makeDeps(job, { todo })).resolve(job.id))!.liveChatInstructions;
  const todo = (over: Partial<Todo>) => ({ id: 'todo_1', title: 'T', description: null, ...over }) as unknown as Todo;

  it("a member's own ticket gets the team policy: no say, no milestone, nothing screened", async () => {
    const job = makeJob({ todoId: 'todo_1' });
    expect(await resolveFor(job, todo({ createdByType: 'member', sourceType: 'native' }))).toBe(LIVE_CHAT_INSTRUCTIONS.team);
  });

  it('a ticket reported from the widget gets the customer policy', async () => {
    const job = makeJob({ todoId: 'todo_1', untrusted: true } as Partial<Job>);
    expect(await resolveFor(job, todo({ createdByType: 'external', sourceType: 'widget' }))).toBe(LIVE_CHAT_INSTRUCTIONS.customer);
  });

  it('an errors ticket has no reporter outside the team: team policy', async () => {
    const job = makeJob({ todoId: 'todo_1', untrusted: true } as Partial<Job>);
    expect(await resolveFor(job, todo({ createdByType: 'system', sourceType: 'errors' }))).toBe(LIVE_CHAT_INSTRUCTIONS.team);
  });

  it('an untrusted job whose ticket cannot be read assumes the customer', async () => {
    const job = makeJob({ todoId: 'todo_1', untrusted: true } as Partial<Job>);
    expect(await resolveFor(job, null)).toBe(LIVE_CHAT_INSTRUCTIONS.customer);
  });

  it('a todoless job is always set, to the team policy', async () => {
    const job = makeJob({ objective: 'Do a thing' });
    expect(await resolveFor(job)).toBe(LIVE_CHAT_INSTRUCTIONS.team);
  });
});

/**
 * Regression (ticket e0100012): a merged job's worktree directory was gone
 * while the job still recorded it, and Resume launched its coder there — a
 * spawn that fails with nothing on screen. The resolver puts the tree back
 * before the run; when it cannot, the coder launch refuses with the reason.
 */
describe('makeJobContextResolver — a recorded worktree that is gone', () => {
  const job = makeJob({ gitBranch: 'ticket-e0000016', gitWorktreePath: '/home/user/worktrees/ticket-e0000016' });

  it('restores it before the run and runs there', async () => {
    const restoreWorktree = vi.fn(async () => undefined);
    const ctx = await makeJobContextResolver({ ...makeDeps(job), restoreWorktree }).resolve(job.id);
    expect(restoreWorktree).toHaveBeenCalledWith(expect.objectContaining({
      id: job.id, gitBranch: 'ticket-e0000016', gitWorktreePath: '/home/user/worktrees/ticket-e0000016',
    }));
    expect(ctx?.gitWorktreePath).toBe('/home/user/worktrees/ticket-e0000016');
    expect(ctx?.gitWorktreeUnavailable).toBeUndefined();
    expect(coderWorkingDir(undefined, ctx)).toBe('/home/user/worktrees/ticket-e0000016');
  });

  it('when it cannot be restored, the coder launch fails with why', async () => {
    const restoreWorktree = vi.fn(async () => { throw new Error('branch ticket-e0000016 no longer exists locally or on origin'); });
    const ctx = await makeJobContextResolver({ ...makeDeps(job), restoreWorktree }).resolve(job.id);
    const why = "This job's worktree /home/user/worktrees/ticket-e0000016 no longer exists and could not be restored (branch ticket-e0000016 no longer exists locally or on origin)";
    expect(ctx?.gitWorktreeUnavailable).toBe(why);
    expect(() => coderWorkingDir(undefined, ctx)).toThrow(why);
    // A node that names its own directory is not running in the worktree.
    expect(coderWorkingDir('/elsewhere', ctx)).toBe('/elsewhere');
  });
});
