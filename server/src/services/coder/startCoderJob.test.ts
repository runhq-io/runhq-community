/**
 * startCoderJob — `POST /api/jobs` without the HTTP, behind the
 * unattended `create_job` action. Pins what a job
 * started here gets from its task and its actor: untrusted from the task's
 * source, linked to its task, its own `ticket-<8hex>` worktree, the coder
 * template's graph, and — for the system actor — no user attributed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Todo } from '@runhq/server-protocol';

vi.mock('../../workflow/channelBackfill.js', () => ({ createWorkflowChannel: vi.fn() }));
vi.mock('../../workflow/jobKickoff.js', () => ({ routeJobKickoff: vi.fn(async () => ({ routedToDesign: false })) }));
vi.mock('../TaskExecutionContextService.js', () => ({
  TaskExecutionContextService: vi.fn().mockImplementation(function () { return {
    buildTaskExecutionPrompt: vi.fn(async (todo: Todo) => `# Task: ${todo.title}`),
  }; }),
}));

import { routeJobKickoff } from '../../workflow/jobKickoff.js';
import { startCoderJob, type StartCoderJobDeps } from './startCoderJob.js';

const flush = () => new Promise((r) => setTimeout(r, 0));

/** The coder template's graph: a job-started trigger wired to the terminal that launches the coder. */
const CODER_GRAPH = {
  nodes: [
    { id: 'trigger_1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
    { id: 'terminal_1', type: 'terminal', position: { x: 1, y: 0 }, data: { terminalId: 'terminal_1', command: 'claude' } },
  ],
  edges: [{ id: 'e1', source: 'trigger_1', target: 'terminal_1' }],
};

const TASK = {
  id: 'todo_1', canonicalTaskId: 'e0000004-1111-2222-3333-444455556666', projectId: 'proj_1', title: 'Open the hero headline',
  description: 'The hero headline is cut off on mobile', sourceType: 'widget', updatedAt: 10,
} as Todo;

function setup() {
  const jobs = new Map<string, Record<string, unknown>>();
  const jobService = {
    create: vi.fn((input: Record<string, unknown>, _serverId: string, actor: string | null) => {
      const job = { id: 'job_1', status: 'idle', projectId: input.projectId, todoId: input.todoId ?? null, name: input.name ?? null, untrusted: !!input.untrusted, ownerUserId: actor, channelId: null };
      jobs.set(job.id, job);
      return job;
    }),
    get: vi.fn((id: string) => jobs.get(id) ?? null),
    updateStatus: vi.fn((id: string, status: string, fields?: Record<string, unknown>) => {
      const job = jobs.get(id);
      if (job) Object.assign(job, { status }, fields);
      return job ?? null;
    }),
    setChannelId: vi.fn((id: string, channelId: string) => { const j = jobs.get(id); if (j) j.channelId = channelId; }),
    setGitBranch: vi.fn((id: string, gitBranch: string, gitWorktreePath?: string) => { const j = jobs.get(id); if (j) Object.assign(j, { gitBranch, gitWorktreePath }); }),
    delete: vi.fn(),
  };
  const deps = {
    config: { serverId: 'srv_1', dataDir: '/data' },
    db: {},
    jobService,
    channelService: {
      createFromAgentInput: vi.fn(() => ({ id: 'ch_1' })),
      getChatChannel: vi.fn(() => null),
    },
    projectService: { get: vi.fn(() => ({ name: 'Shop', startingFolder: '/repo', baseBranch: 'main', github: { defaultBranch: 'main' } })) },
    agentEntityService: { get: vi.fn(() => null) },
    worktreeManager: { create: vi.fn(async (key: string) => ({ branch: key, worktreePath: `/wt/${key}` })) },
    todoService: {
      assignCanonicalTask: vi.fn(() => ({ assignedAgentId: null, jobId: 'job_1', updatedAt: 20 })),
      setGitBranchByCanonicalTaskId: vi.fn(),
    },
    eventBus: { emit: vi.fn() },
    workflowSubsystem: {
      workflowSvc: { forkForJob: vi.fn(), getJobWorkflow: vi.fn(() => ({ definition: CODER_GRAPH })) },
      triggerRouter: { fireJobStarted: vi.fn(async () => 'run_1') },
    },
  } as unknown as StartCoderJobDeps;
  (deps.channelService as unknown as { addConversationMessage: unknown }).addConversationMessage = vi.fn();
  return { deps, jobService, jobs };
}

describe('startCoderJob', () => {
  beforeEach(() => { vi.mocked(routeJobKickoff).mockClear(); });

  it('starts a widget task’s job untrusted, unattributed, on a fresh inline coder of the chosen kind', async () => {
    const t = setup();
    const { job } = await startCoderJob(t.deps, { actor: { userId: null, userName: 'Automation' }, projectId: 'proj_1', task: TASK, coder: 'codex' });
    expect(job.id).toBe('job_1');
    expect(t.jobService.create).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: 'proj_1', todoId: 'todo_1', untrusted: true, agentConfig: expect.objectContaining({ name: 'Codex Coder', template: 'codex' }) }),
      'srv_1',
      null,
    );
    expect(t.deps.workflowSubsystem!.workflowSvc.forkForJob).toHaveBeenCalledWith('job_1', null, 'codex');
  });

  it('links the task to its job, as POST /jobs does', async () => {
    const t = setup();
    await startCoderJob(t.deps, { actor: { userId: null, userName: 'Automation' }, projectId: 'proj_1', task: TASK, coder: 'claude' });
    expect(t.deps.todoService.assignCanonicalTask).toHaveBeenCalledWith('todo_1', null, 'job_1');
    expect(t.deps.eventBus.emit).toHaveBeenCalledWith('todo:change', expect.objectContaining({ id: 'todo_1', jobId: 'job_1' }), 'updated');
  });

  it('puts a task’s job on its own ticket branch, then kicks the coder off as the system', async () => {
    const t = setup();
    await startCoderJob(t.deps, { actor: { userId: null, userName: 'Automation' }, projectId: 'proj_1', task: TASK, coder: 'claude' });
    await flush();
    expect(t.deps.worktreeManager.create).toHaveBeenCalledWith('ticket-e0000004', '/repo', 'main');
    expect(t.jobs.get('job_1')).toMatchObject({ gitBranch: 'ticket-e0000004' });
    expect(routeJobKickoff).toHaveBeenCalledWith(expect.objectContaining({
      jobId: 'job_1', agentEntityId: null, channelId: 'ch_1', objective: '# Task: Open the hero headline', userId: 'system', userName: 'Automation',
    }));
  });

  it('runs a job in the checkout its caller made for it, recorded before the coder starts', async () => {
    const t = setup();
    let atKickoff: unknown = null;
    vi.mocked(routeJobKickoff).mockImplementationOnce(async () => { atKickoff = { ...t.jobs.get('job_1') }; return { routedToDesign: false } as never; });
    const { job } = await startCoderJob(t.deps, {
      actor: { userId: null, userName: 'Deploy audit' }, projectId: 'proj_1', task: null, prompt: 'Audit the whole project', coder: 'claude',
      origin: 'deploy', worktree: { branch: 'audit-1a2b3c4d', worktreePath: '/wt/audit-1a2b3c4d' },
    });
    expect(job).toMatchObject({ gitBranch: 'audit-1a2b3c4d', gitWorktreePath: '/wt/audit-1a2b3c4d' });
    await flush();
    expect(atKickoff).toMatchObject({ gitBranch: 'audit-1a2b3c4d', gitWorktreePath: '/wt/audit-1a2b3c4d' });
    expect(t.deps.worktreeManager.create).not.toHaveBeenCalled();
    expect(routeJobKickoff).toHaveBeenCalledWith(expect.objectContaining({ objective: 'Audit the whole project' }));
  });

  // A task-less coder is launched from the job's stored objective ($job.allTaskDetails falls back to
  // it): a deploy audit recorded a one-line objective and its coder never saw its brief.
  it('records a task-less job’s prompt as its objective — what its coder is launched from — under the name its caller gives', async () => {
    const t = setup();
    await startCoderJob(t.deps, {
      actor: { userId: null, userName: 'Deploy audit' }, projectId: 'proj_1', task: null, coder: 'claude',
      prompt: 'Review the WHOLE project.\n\nWrite answer.json, then run runhq audit report.', name: 'Security audit · production',
    });
    expect(t.jobs.get('job_1')).toMatchObject({ objective: 'Review the WHOLE project.\n\nWrite answer.json, then run runhq audit report.' });
    expect(t.jobService.create).toHaveBeenCalledWith(expect.objectContaining({ name: 'Security audit · production' }), 'srv_1', null);
  });

  it('refuses a separate objective for a task-less job: it would replace what the coder is told', async () => {
    const t = setup();
    await expect(startCoderJob(t.deps, {
      actor: { userId: null, userName: 'Deploy audit' }, projectId: 'proj_1', task: null, prompt: 'The full brief', objective: 'A one-liner', coder: 'claude',
    })).rejects.toThrow('A task-less job is launched from its prompt');
    expect(t.jobService.create).not.toHaveBeenCalled();
  });

  it('attributes a person’s job to them', async () => {
    const t = setup();
    await startCoderJob(t.deps, { actor: { userId: 'u_1', userName: 'Ada' }, projectId: 'proj_1', task: { ...TASK, sourceType: 'native' } as Todo, coder: 'claude' });
    await flush();
    expect(t.jobService.create).toHaveBeenCalledWith(expect.objectContaining({ untrusted: false }), 'srv_1', 'u_1');
    expect(routeJobKickoff).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u_1', userName: 'Ada' }));
  });

  it('removes the job again when its chat cannot be set up', async () => {
    const t = setup();
    (t.deps.channelService.createFromAgentInput as ReturnType<typeof vi.fn>).mockImplementation(() => { throw new Error('disk full'); });
    await expect(startCoderJob(t.deps, { actor: { userId: null, userName: 'Automation' }, projectId: 'proj_1', task: TASK, coder: 'claude' }))
      .rejects.toThrow("Could not set up the job's chat: disk full");
    expect(t.jobService.delete).toHaveBeenCalledWith('job_1');
  });

  it('refuses a project this server does not have', async () => {
    const t = setup();
    (t.deps.projectService.get as ReturnType<typeof vi.fn>).mockReturnValue(null);
    await expect(startCoderJob(t.deps, { actor: { userId: null, userName: 'Automation' }, projectId: 'nope', task: TASK, coder: 'claude' }))
      .rejects.toThrow('No project with id nope on this server');
    expect(t.jobService.create).not.toHaveBeenCalled();
  });

  it('records the objective its caller names — the prompt stays the objective when it is the one named', async () => {
    const t = setup();
    await startCoderJob(t.deps, {
      actor: { userId: 'u_1', userName: 'Ada' }, projectId: 'proj_1', task: { ...TASK, sourceType: 'native' } as Todo,
      prompt: 'Only touch the hero', objective: 'Only touch the hero', coder: 'claude',
    });
    expect(t.jobs.get('job_1')).toMatchObject({ objective: 'Only touch the hero' });
    // …and the task is still linked to its job.
    expect(t.deps.todoService.assignCanonicalTask).toHaveBeenCalledWith('todo_1', null, 'job_1');
  });

  it('leaves the objective unset when its caller names none', async () => {
    const t = setup();
    await startCoderJob(t.deps, { actor: { userId: 'u_1', userName: 'Ada' }, projectId: 'proj_1', task: { ...TASK, sourceType: 'native' } as Todo, coder: 'claude' });
    expect(t.jobs.get('job_1')?.objective).toBeUndefined();
  });

  it('records the task’s title for a task-backed job that names it, as POST /jobs does', async () => {
    const t = setup();
    await startCoderJob(t.deps, { actor: { userId: null, userName: 'Automation' }, projectId: 'proj_1', task: TASK, objective: TASK.title, coder: 'claude' });
    expect(t.jobs.get('job_1')).toMatchObject({ objective: 'Open the hero headline' });
  });

  // The reported job (ticket e0100014): a system start made the job, its branch and its graph, and the
  // coder never launched — the router answers "not a design job" for a built graph and leaves the
  // job-started trigger to its caller, which POST /jobs fires and this never did.
  it('launches the coder: fires the job-started trigger of the coder graph, with the task as the first message', async () => {
    const t = setup();
    await startCoderJob(t.deps, { actor: { userId: null, userName: 'Automation' }, projectId: 'proj_1', task: TASK, coder: 'claude' });
    await flush();
    const router = t.deps.workflowSubsystem!.triggerRouter as unknown as { fireJobStarted: ReturnType<typeof vi.fn> };
    expect(router.fireJobStarted).toHaveBeenCalledWith({ jobId: 'job_1', agentId: null, actingUserId: null });
    expect((t.deps.channelService as unknown as { addConversationMessage: ReturnType<typeof vi.fn> }).addConversationMessage)
      .toHaveBeenCalledWith('ch_1', 'user', '# Task: Open the hero headline', { senderId: 'system', senderName: 'Automation' });
    expect(t.jobs.get('job_1')).toMatchObject({ status: 'working' });
  });

  it('leaves the start to the design loop when the router took it', async () => {
    const t = setup();
    vi.mocked(routeJobKickoff).mockResolvedValueOnce({ routedToDesign: true });
    await startCoderJob(t.deps, { actor: { userId: null, userName: 'Automation' }, projectId: 'proj_1', task: TASK, coder: 'claude' });
    await flush();
    const router = t.deps.workflowSubsystem!.triggerRouter as unknown as { fireJobStarted: ReturnType<typeof vi.fn> };
    expect(router.fireJobStarted).not.toHaveBeenCalled();
  });
});
