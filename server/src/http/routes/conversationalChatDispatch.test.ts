import { describe, it, expect, vi } from 'vitest';
import { tryConversationalChatDispatch } from './conversationalChatDispatch.js';

function deps(overrides?: Record<string, any>) {
  const sendChatMessage = vi.fn().mockResolvedValue({ channelId: 'agentChan', messageId: 'm' });
  const create = vi.fn().mockReturnValue({ id: 'job_new', status: 'idle' });
  const setChannelId = vi.fn();
  const updateStatus = vi.fn().mockReturnValue({ objective: 'hi' });
  const fireManual = vi.fn().mockResolvedValue('run_1');
  const emit = vi.fn();
  const jobService = {
    listByChannel: vi.fn(() => [{ id: 'jobHist', agentId: 'agentEntity_1', projectId: 'proj_1' }]),
    create, setChannelId, updateStatus,
  };
  const workflowSubsystem = {
    workflowSvc: { getForAgent: vi.fn(() => ({})) },
    triggerRouter: { fireManual },
  };
  return {
    bag: {
      jobService,
      workflowSubsystem,
      agentConversationService: { sendChatMessage },
      eventBus: { emit },
      config: { serverId: 'srv' },
      ...overrides,
    } as any,
    sendChatMessage, create, setChannelId, updateStatus, fireManual, emit,
  };
}

describe('tryConversationalChatDispatch', () => {
  it('resolves a workflow-backed agent_entity and dispatches to sendChatMessage; returns true', async () => {
    const { bag, sendChatMessage, create, fireManual } = deps();

    const handled = await tryConversationalChatDispatch(bag, {
      channelId: 'agentChan',
      message: 'please run now',
      userId: 'u1',
      userName: 'p2',
    });

    expect(handled).toBe(true);
    expect(sendChatMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        agentEntityId: 'agentEntity_1',
        channelId: 'agentChan',
        message: 'please run now',
        userId: 'u1',
        userName: 'p2',
      }),
    );
    const runCloser = sendChatMessage.mock.calls[0][0].runCloser;
    expect(typeof runCloser).toBe('function');
    const runId = await runCloser();
    expect(create).toHaveBeenCalled();
    expect(fireManual).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job_new', agentId: 'agentEntity_1' }),
    );
    expect(runId).toBe('run_1');
  });

  it('inherits untrusted:true on the spawned job when the channel\'s backing job is untrusted (widget-origin) — never unconfined', async () => {
    const create = vi.fn().mockReturnValue({ id: 'job_new', status: 'idle' });
    const fireManual = vi.fn().mockResolvedValue('run_1');
    const sendChatMessage = vi.fn().mockResolvedValue({ channelId: 'agentChan', messageId: 'm' });
    const bag: any = {
      jobService: {
        listByChannel: vi.fn(() => [
          { id: 'jobHist', agentId: 'agentEntity_1', projectId: 'proj_1', untrusted: true },
        ]),
        create,
        setChannelId: vi.fn(),
        updateStatus: vi.fn().mockReturnValue({ objective: 'hi' }),
      },
      workflowSubsystem: {
        workflowSvc: { getForAgent: vi.fn(() => ({})) },
        triggerRouter: { fireManual },
      },
      agentConversationService: { sendChatMessage },
      eventBus: { emit: vi.fn() },
      config: { serverId: 'srv' },
    };

    const handled = await tryConversationalChatDispatch(bag, {
      channelId: 'agentChan', message: 'continue the untrusted ticket', userId: 'u1', userName: 'p2',
    });
    expect(handled).toBe(true);

    const runCloser = sendChatMessage.mock.calls[0][0].runCloser;
    await runCloser();

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ untrusted: true }),
      expect.anything(),
      expect.anything(),
    );
  });

  it('returns false (no dispatch) when no workflow-backed agent_entity is resolvable', async () => {
    const { bag, sendChatMessage } = deps({
      jobService: { listByChannel: vi.fn(() => []), create: vi.fn(), setChannelId: vi.fn(), updateStatus: vi.fn() },
    });
    const handled = await tryConversationalChatDispatch(bag, {
      channelId: 'agentChan', message: 'hi', userId: 'u1', userName: 'p2',
    });
    expect(handled).toBe(false);
    expect(sendChatMessage).not.toHaveBeenCalled();
  });

  it('returns false when agentConversationService is unavailable', async () => {
    const { bag, sendChatMessage } = deps({ agentConversationService: undefined });
    const handled = await tryConversationalChatDispatch(bag, {
      channelId: 'agentChan', message: 'hi', userId: 'u1', userName: 'p2',
    });
    expect(handled).toBe(false);
    expect(sendChatMessage).not.toHaveBeenCalled();
  });

  it('Branch B: agent-less QuickTask job with a job-scoped workflow → sendJobDesignMessage; runCloser fires THAT job (agentId null)', async () => {
    const sendChatMessage = vi.fn();
    const sendJobDesignMessage = vi.fn().mockResolvedValue({ channelId: 'jobChan', messageId: 'm' });
    const fireManual = vi.fn().mockResolvedValue('run_job_1');
    const getJobWorkflow = vi.fn((jid: string) => (jid === 'job_qt' ? { jobId: jid, definition: {} } : null));

    const { bag } = deps({
      jobService: {
        // agent-less QuickTask job whose channel IS its own backing channel
        listByChannel: vi.fn(() => [{ id: 'job_qt', agentId: null, projectId: 'tank_1' }]),
        create: vi.fn(), setChannelId: vi.fn(), updateStatus: vi.fn(),
      },
      workflowSubsystem: {
        workflowSvc: { getForAgent: vi.fn(() => null), getJobWorkflow },
        triggerRouter: { fireManual },
      },
      agentConversationService: { sendChatMessage, sendJobDesignMessage },
    });

    const handled = await tryConversationalChatDispatch(bag, {
      channelId: 'agentChan', message: 'please run the graph now', userId: 'u1', userName: 'p2',
    });

    expect(handled).toBe(true);
    // Agent-entity path NOT taken; job-scoped path taken.
    expect(sendChatMessage).not.toHaveBeenCalled();
    expect(sendJobDesignMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'job_qt',
        agentEntityId: null,
        channelId: 'agentChan',
        message: 'please run the graph now',
      }),
    );
    const runCloser = sendJobDesignMessage.mock.calls[0][0].runCloser;
    expect(typeof runCloser).toBe('function');
    const runId = await runCloser();
    expect(fireManual).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job_qt', agentId: null }),
    );
    expect(runId).toBe('run_job_1');
  });

  it('reuses the channel active task-linked job (no new job) — runCloser fires THAT job', async () => {
    const create = vi.fn();
    const fireManual = vi.fn().mockResolvedValue('run_1');
    const sendChatMessage = vi.fn().mockResolvedValue({ channelId: 'agentChan', messageId: 'm' });
    const bag: any = {
      jobService: {
        listByChannel: vi.fn(() => [
          { id: 'job_task', agentId: 'agentEntity_1', projectId: 'proj_1', todoId: 'todo_1', status: 'idle' },
        ]),
        create,
        setChannelId: vi.fn(),
        updateStatus: vi.fn(),
      },
      workflowSubsystem: {
        workflowSvc: { getForAgent: vi.fn(() => ({})) },
        triggerRouter: { fireManual },
      },
      agentConversationService: { sendChatMessage },
      eventBus: { emit: vi.fn() },
      config: { serverId: 'srv' },
    };

    const handled = await tryConversationalChatDispatch(bag, {
      channelId: 'agentChan', message: 'continue the session', userId: 'u1', userName: 'p2',
    });

    expect(handled).toBe(true);
    const runCloser = sendChatMessage.mock.calls[0][0].runCloser;
    const runId = await runCloser();

    // Reuses the existing task job; does NOT spawn a new one.
    expect(create).not.toHaveBeenCalled();
    expect(fireManual).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job_task', agentId: 'agentEntity_1' }),
    );
    expect(runId).toBe('run_1');
  });

  it('gives a chat-spawned job its OWN fresh backing channel (not the chat channel) so distinct jobs are not identical', async () => {
    // Regression: chat-driven spawns used to `setChannelId(newJob, chatChannelId)`,
    // welding every spawned job onto the originating chat channel. Because a job's
    // agent-chat transcript AND terminal sessions are keyed on job.channelId, all
    // jobs spawned from one chat then rendered identical chat + terminal. Each
    // spawned job must instead get its own fresh channel.
    const create = vi.fn().mockReturnValue({ id: 'job_new', status: 'idle' });
    const setChannelId = vi.fn();
    const fireManual = vi.fn().mockResolvedValue('run_1');
    const sendChatMessage = vi.fn().mockResolvedValue({ channelId: 'agentChan', messageId: 'm' });
    const createFromAgentInput = vi.fn().mockReturnValue({ id: 'ch_fresh_1', agentConfig: {} });
    const getChatChannel = vi.fn().mockReturnValue({ id: 'chat_fresh_1' });
    const forkForJob = vi.fn();
    const bag: any = {
      jobService: {
        listByChannel: vi.fn(() => [{ id: 'jobHist', agentId: 'agentEntity_1', projectId: 'proj_1' }]),
        create,
        setChannelId,
        updateStatus: vi.fn().mockReturnValue({ objective: 'resume' }),
      },
      channelService: { createFromAgentInput, getChatChannel },
      agentEntityService: { get: vi.fn(() => ({ name: 'Suha', enabledTools: ['terminal'] })) },
      projectService: { get: vi.fn(() => ({ startingFolder: '/proj' })) },
      db: {},
      workflowSubsystem: {
        workflowSvc: { getForAgent: vi.fn(() => ({})), forkForJob },
        triggerRouter: { fireManual },
      },
      agentConversationService: { sendChatMessage },
      eventBus: { emit: vi.fn() },
      config: { serverId: 'srv' },
    };

    const handled = await tryConversationalChatDispatch(bag, {
      channelId: 'agentChan', message: 'resume', userId: 'u1', userName: 'p2',
    });
    expect(handled).toBe(true);

    const runCloser = sendChatMessage.mock.calls[0][0].runCloser;
    const runId = await runCloser();

    // A fresh backing channel was created and the job was linked to IT…
    expect(createFromAgentInput).toHaveBeenCalled();
    expect(setChannelId).toHaveBeenCalledWith('job_new', 'ch_fresh_1');
    // …and NEVER welded onto the originating chat channel.
    expect(setChannelId).not.toHaveBeenCalledWith('job_new', 'agentChan');
    // The workflow still fires against the new job.
    expect(fireManual).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job_new', agentId: 'agentEntity_1' }),
    );
    expect(runId).toBe('run_1');
  });

  it('spawns a new job when the only task-linked job is terminal (completed)', async () => {
    const create = vi.fn().mockReturnValue({ id: 'job_new', status: 'idle' });
    const fireManual = vi.fn().mockResolvedValue('run_1');
    const sendChatMessage = vi.fn().mockResolvedValue({ channelId: 'agentChan', messageId: 'm' });
    const bag: any = {
      jobService: {
        listByChannel: vi.fn(() => [
          { id: 'job_done', agentId: 'agentEntity_1', projectId: 'proj_1', todoId: 'todo_1', status: 'completed' },
        ]),
        create,
        setChannelId: vi.fn(),
        updateStatus: vi.fn().mockReturnValue({ objective: 'hi' }),
      },
      workflowSubsystem: {
        workflowSvc: { getForAgent: vi.fn(() => ({})) },
        triggerRouter: { fireManual },
      },
      agentConversationService: { sendChatMessage },
      eventBus: { emit: vi.fn() },
      config: { serverId: 'srv' },
    };

    const handled = await tryConversationalChatDispatch(bag, {
      channelId: 'agentChan', message: 'do a new thing', userId: 'u1', userName: 'p2',
    });

    expect(handled).toBe(true);
    const runCloser = sendChatMessage.mock.calls[0][0].runCloser;
    await runCloser();
    expect(create).toHaveBeenCalled();
    expect(fireManual).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job_new', agentId: 'agentEntity_1' }),
    );
  });

  it('passes persona=runtime to sendChatMessage when an active task-linked job exists', async () => {
    const { bag, sendChatMessage } = deps({
      jobService: {
        listByChannel: vi.fn(() => [
          { id: 'job_task', agentId: 'agentEntity_1', projectId: 'proj_1', todoId: 'todo_1', status: 'idle' },
        ]),
        create: vi.fn(), setChannelId: vi.fn(), updateStatus: vi.fn(),
      },
    });
    await tryConversationalChatDispatch(bag, {
      channelId: 'agentChan', message: 'resume the session', userId: 'u1', userName: 'p2',
    });
    expect(sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({ persona: 'runtime' }));
  });

  it('passes persona=design to sendChatMessage when there is no active task-linked job', async () => {
    const { bag, sendChatMessage } = deps(); // default mock: jobHist has no todoId
    await tryConversationalChatDispatch(bag, {
      channelId: 'agentChan', message: 'build me a thing', userId: 'u1', userName: 'p2',
    });
    expect(sendChatMessage).toHaveBeenCalledWith(expect.objectContaining({ persona: 'design' }));
  });

  it('returns false when neither an agent_entity master NOR a job-scoped workflow resolves', async () => {
    const sendChatMessage = vi.fn();
    const sendJobDesignMessage = vi.fn();
    const { bag } = deps({
      jobService: {
        listByChannel: vi.fn(() => [{ id: 'job_x', agentId: null, projectId: 'p' }]),
        create: vi.fn(), setChannelId: vi.fn(), updateStatus: vi.fn(),
      },
      workflowSubsystem: {
        workflowSvc: { getForAgent: vi.fn(() => null), getJobWorkflow: vi.fn(() => null) },
        triggerRouter: { fireManual: vi.fn() },
      },
      agentConversationService: { sendChatMessage, sendJobDesignMessage },
    });

    const handled = await tryConversationalChatDispatch(bag, {
      channelId: 'agentChan', message: 'hi', userId: 'u1', userName: 'p2',
    });

    expect(handled).toBe(false);
    expect(sendChatMessage).not.toHaveBeenCalled();
    expect(sendJobDesignMessage).not.toHaveBeenCalled();
  });

  it('bypasses conversational inference and fires chat-message when the job has a chat-message trigger', async () => {
    const sendChatMessage = vi.fn();
    const sendJobDesignMessage = vi.fn();
    const fireChatMessage = vi.fn().mockResolvedValue('run_cm');
    const { bag } = deps({
      jobService: {
        listByChannel: vi.fn(() => [{ id: 'job_coder', agentId: 'ae1', projectId: 'p' }]),
        create: vi.fn(), setChannelId: vi.fn(), updateStatus: vi.fn(),
      },
      workflowSubsystem: {
        workflowSvc: {
          getForAgent: vi.fn(() => ({})),
          getJobWorkflow: vi.fn(() => null),
          forkForJob: vi.fn(() => ({ definition: { nodes: [{ type: 'trigger', data: { kind: 'chat-message' } }] } })),
        },
        triggerRouter: { fireManual: vi.fn(), fireChatMessage },
      },
      agentConversationService: { sendChatMessage, sendJobDesignMessage },
    });

    const handled = await tryConversationalChatDispatch(bag, {
      channelId: 'agentChan', message: 'add dark mode', userId: 'u1', userName: 'Dev',
    });

    expect(handled).toBe(true);
    expect(fireChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      jobId: 'job_coder', agentId: 'ae1', message: 'add dark mode', actor: { externalUserId: 'u1', name: 'Dev' },
    }));
    expect(sendChatMessage).not.toHaveBeenCalled();
    expect(sendJobDesignMessage).not.toHaveBeenCalled();
  });
});
