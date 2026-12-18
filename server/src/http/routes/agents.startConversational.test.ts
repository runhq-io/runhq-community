import { describe, it, expect, vi } from 'vitest';
import { createAgentRoutes } from './agents.js';
import type { RouteDeps } from './deps.js';

function setup(overrides?: Partial<Record<string, any>>) {
  const sendChatMessage = vi.fn().mockResolvedValue({ channelId: 'agentChan', messageId: 'm' });
  const create = vi.fn().mockReturnValue({ id: 'job_new', status: 'idle' });
  const setChannelId = vi.fn();
  const updateStatus = vi.fn().mockReturnValue({ objective: 'hi' });
  const fireManual = vi.fn().mockResolvedValue('run_1');
  const emit = vi.fn();
  const runnerRun = vi.fn().mockResolvedValue(undefined);

  const agentService = {
    get: vi.fn(() => ({ id: 'agentChan', name: 'A', status: 'idle', categoryId: null })),
    addMessage: vi.fn(() => ({ id: 'savedMsg', role: 'user', content: 'x' })),
    start: vi.fn(() => ({ id: 'agentChan', status: 'working' })),
  };
  const channelService = { get: vi.fn(() => null), addConversationMessage: vi.fn(() => ({ id: 'cm' })) };
  const workflowSvc = { getForAgent: vi.fn(() => ({})) };
  const jobService = {
    listByChannel: vi.fn(() => [{ id: 'jobHist', agentId: 'agentEntity_1', projectId: 'proj_1' }]),
    create, setChannelId, updateStatus,
  };
  const workflowSubsystem = { workflowSvc, triggerRouter: { fireManual }, engine: { appendToActiveLoop: vi.fn(() => false) } };

  const deps = {
    config: { authMode: 'none', serverId: 'srv', dataDir: '/tmp', databasePath: '/tmp/db' },
    agentService,
    channelService,
    roleService: {},
    jobService,
    workflowSubsystem,
    agentRunner: { run: runnerRun, queueMessage: vi.fn(() => false) },
    eventBus: { emit },
    agentConversationService: { sendChatMessage },
    operatorService: undefined,
    ...overrides,
  } as unknown as RouteDeps;

  return { app: createAgentRoutes(deps), sendChatMessage, create, fireManual, runnerRun };
}

describe('POST /agents/:id/start — pipeline-backed idle agent → conversational run-capable surface', () => {
  it('routes to sendChatMessage (not legacy runner); runCloser creates job + fires', async () => {
    const { app, sendChatMessage, create, fireManual, runnerRun } = setup();

    const res = await app.request('/agents/agentChan/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'please run now' }),
    });

    expect(res.status).toBe(200);
    expect(sendChatMessage).toHaveBeenCalledWith(
      expect.objectContaining({ agentEntityId: 'agentEntity_1', channelId: 'agentChan', message: 'please run now' }),
    );
    expect(runnerRun).not.toHaveBeenCalled();

    const runCloser = sendChatMessage.mock.calls[0][0].runCloser;
    const runId = await runCloser();
    expect(create).toHaveBeenCalled();
    expect(fireManual).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'job_new', agentId: 'agentEntity_1' }));
    expect(runId).toBe('run_1');
  });

  it('falls back to the legacy runner when no workflow-backed agent_entity is resolvable', async () => {
    const { app, sendChatMessage, runnerRun } = setup({
      jobService: { listByChannel: vi.fn(() => []), create: vi.fn(), setChannelId: vi.fn(), updateStatus: vi.fn() },
    });

    const res = await app.request('/agents/agentChan/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'do a thing' }),
    });

    expect(res.status).toBe(200);
    expect(sendChatMessage).not.toHaveBeenCalled();
    expect(runnerRun).toHaveBeenCalled();
  });

  it('does NOT use the conversational helper when Operator handles the channel', async () => {
    const startTurn = vi.fn().mockResolvedValue(undefined);
    const { app, sendChatMessage } = setup({ operatorService: { startTurn } });

    const res = await app.request('/agents/agentChan/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'please run now' }),
    });

    expect(res.status).toBe(200);
    expect(sendChatMessage).not.toHaveBeenCalled();
    expect(startTurn).toHaveBeenCalled();
  });
});
