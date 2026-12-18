// server/src/services/JobCreator.onJobCreated.test.ts
//
// Guards the invariant the widget chat-agent fallback relies on:
// JobCreator.createAndStart invokes `onJobCreated` SYNCHRONOUSLY — before its
// first `await` and before the returned promise settles — so a non-awaiting
// caller (the widget assign route, whose BE caller has a short fetch timeout)
// can capture the jobId without blocking on the agent kickoff turn.
//
// If someone introduces an `await` above the onJobCreated call site, this test
// fails: `capturedJobId` would still be null right after the (un-awaited) call.
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Isolate createAndStart's orchestration — stub the heavy collaborators so the
// method runs end-to-end without a real DB / BE / workflow engine.
vi.mock('../workflow/channelBackfill.js', () => ({ createWorkflowChannel: vi.fn() }));
vi.mock('../workflow/jobKickoff.js', () => ({ routeJobKickoff: vi.fn(async () => ({ routedToDesign: false })) }));
vi.mock('./WorkspaceTaskReadService.js', () => ({
  WorkspaceTaskReadService: class { async get() { return null; } },
}));
vi.mock('./TaskExecutionContextService.js', () => ({
  TaskExecutionContextService: class { async buildTaskDetailsBlock() { return '# Task: T\n\n**Task ID:** todo_1'; } },
}));
// shouldWorkflowTakeOver is toggled per-test via this mock fn.
const mockShouldTakeOver = vi.fn(() => false);
vi.mock('../workflow/modifyWorkflow.js', () => ({ shouldWorkflowTakeOver: () => mockShouldTakeOver() }));

import { JobCreator } from './JobCreator.js';

const TODO = {
  id: 'todo_1',
  canonicalTaskId: 'ct_1',
  title: 'Fix the thing',
  description: 'details',
  assignedAgentId: 'ae_1',
  projectId: 'proj_1',
} as never;

function makeDeps() {
  const job = { id: 'job_new', status: 'idle', channelId: undefined as string | undefined, projectId: 'proj_1' };
  const jobService = {
    create: vi.fn(() => ({ ...job })),
    setChannelId: vi.fn((_id: string, chId: string) => { job.channelId = chId; }),
    updateStatus: vi.fn(() => ({ ...job })),
    get: vi.fn(() => ({ ...job })),
    delete: vi.fn(),
  };
  const channelService = {
    createFromAgentInput: vi.fn(() => ({ id: 'ch_new', agentConfig: { startupTools: ['terminal'] } })),
    getChatChannel: vi.fn(() => null),
    addConversationMessage: vi.fn(() => ({ id: 'msg_1', role: 'user', content: '' })),
  };
  const agentEntityService = { get: vi.fn(() => ({ id: 'ae_1', name: 'Coder', runtime: 'peonbot', enabledTools: ['terminal'] })) };
  const todoService = { assignCanonicalTask: vi.fn() };
  const eventBus = { emit: vi.fn() };
  const deps = {
    jobService, todoService, agentEntityService, channelService, eventBus,
    // terminalManager intentionally omitted — the terminal block is skipped, so
    // the test does not depend on a PTY. The onJobCreated invariant is about
    // ordering relative to the first await, not the terminal.
    serverId: 'srv_1', dataDir: '/tmp', db: {} as never, config: {} as never,
  } as never;
  return { deps, jobService, channelService, eventBus };
}

describe('JobCreator.createAndStart onJobCreated handoff', () => {
  beforeEach(() => { vi.clearAllMocks(); mockShouldTakeOver.mockReturnValue(false); });

  it('fires onJobCreated synchronously (before the returned promise settles) with the created job', async () => {
    const { deps } = makeDeps();
    const creator = new JobCreator(deps);

    let capturedJobId: string | null = null;
    let calledSynchronously = false;

    const promise = creator.createAndStart(TODO, {
      onJobCreated: (j) => { capturedJobId = j.id; },
    });

    // Right after the (un-awaited) call returns, the synchronous prefix —
    // including onJobCreated — must already have run.
    calledSynchronously = capturedJobId === 'job_new';

    expect(calledSynchronously).toBe(true);
    expect(capturedJobId).toBe('job_new');

    await promise.catch(() => { /* kickoff path is irrelevant to this invariant */ });
  });

  it('does not require the caller to await — the job exists even if the kickoff runs later', async () => {
    const { deps, jobService } = makeDeps();
    const creator = new JobCreator(deps);

    let captured: string | null = null;
    void creator
      .createAndStart(TODO, { onJobCreated: (j) => { captured = j.id; } })
      .catch(() => {});

    expect(captured).toBe('job_new');
    expect(jobService.create).toHaveBeenCalledTimes(1);
  });
});

describe('JobCreator.createAndStart workflow-takeover chat seed', () => {
  beforeEach(() => { vi.clearAllMocks(); mockShouldTakeOver.mockReturnValue(false); });

  it('seeds the task into the chat when a job-started workflow takes over (matches POST /jobs)', async () => {
    const { deps, channelService, eventBus } = makeDeps();
    // Wire a workflow that takes over the job start.
    mockShouldTakeOver.mockReturnValue(true);
    (deps as any).workflowSvc = {
      getJobWorkflow: vi.fn(() => ({ definition: { nodes: [], edges: [] } })),
      forkForJob: vi.fn(),
    };
    (deps as any).triggerRouter = { fireJobStarted: vi.fn(async () => 'run_1') };

    const creator = new JobCreator(deps);
    await creator.createAndStart(TODO).catch(() => {});

    // The "# Task" card is persisted to the job's backing channel BEFORE the
    // workflow's own system summary — so the chat pane is not empty.
    expect(channelService.addConversationMessage).toHaveBeenCalledWith(
      'ch_new', 'user', expect.stringContaining('# Task'), expect.anything(),
    );
    expect(eventBus.emit).toHaveBeenCalledWith(
      'agent:message', 'ch_new', expect.objectContaining({ role: 'user', content: expect.stringContaining('# Task') }),
    );
  });

  it('does NOT seed via channelService when no workflow takes over (legacy path seeds via agentRunner)', async () => {
    const { deps, channelService } = makeDeps();
    mockShouldTakeOver.mockReturnValue(false);
    (deps as any).workflowSvc = {
      getJobWorkflow: vi.fn(() => ({ definition: { nodes: [], edges: [] } })),
      forkForJob: vi.fn(),
    };
    (deps as any).triggerRouter = { fireJobStarted: vi.fn(async () => null) };

    const creator = new JobCreator(deps);
    await creator.createAndStart(TODO).catch(() => {});

    expect(channelService.addConversationMessage).not.toHaveBeenCalled();
  });
});
