import { describe, it, expect, vi } from 'vitest';
import { createAgentRoutes } from './agents.js';
import type { RouteDeps } from './deps.js';

/**
 * Path-3 of POST /agents/:id/queue-message: idle agent, no live legacy loop
 * (path 1), no suspended workflow loop (path 2). The message must be handed
 * to the unified conversational loop on the USER's channel via
 * `agentConversationService.sendChatMessage`, and the injected `runCloser`
 * — when invoked — must create the job and fire it through the trigger
 * router (the service-side "run it" capability).
 */
function setup(overrides?: Partial<Record<string, any>>) {
  const sendChatMessage = vi.fn().mockResolvedValue({ channelId: 'agentChan', messageId: 'm' });
  const create = vi.fn().mockReturnValue({ id: 'job_new', status: 'idle' });
  const setChannelId = vi.fn();
  const updateStatus = vi.fn().mockReturnValue({ objective: 'hi' });
  const fireManual = vi.fn().mockResolvedValue('run_1');
  const emit = vi.fn();

  const agentService = {
    get: vi.fn(() => ({ id: 'agentChan', name: 'A', status: 'idle', categoryId: null })),
    addMessage: vi.fn(() => ({ id: 'savedMsg', role: 'user', content: 'x' })),
  };

  const channelService = { get: vi.fn(() => null) };

  const workflowSvc = { getForAgent: vi.fn(() => ({})) };

  const jobService = {
    listByChannel: vi.fn(() => [
      { id: 'jobHist', agentId: 'agentEntity_1', projectId: 'proj_1' },
    ]),
    create,
    setChannelId,
    updateStatus,
  };

  const workflowSubsystem = {
    workflowSvc,
    triggerRouter: { fireManual },
    engine: { appendToActiveLoop: vi.fn(() => false) },
  };

  const deps = {
    config: { authMode: 'none', serverId: 'srv', dataDir: '/tmp', databasePath: '/tmp/db' },
    agentService,
    channelService,
    roleService: {},
    jobService,
    workflowSubsystem,
    agentRunner: { queueMessage: vi.fn(() => false) },
    eventBus: { emit },
    agentConversationService: { sendChatMessage },
    ...overrides,
  } as unknown as RouteDeps;

  const app = createAgentRoutes(deps);
  return { app, sendChatMessage, create, setChannelId, updateStatus, fireManual, emit, jobService };
}

describe('POST /agents/:id/queue-message — path 3 (idle agent → conversation loop)', () => {
  it('idle agent + no live loop → conversation loop on USER channel; runCloser creates job + fires', async () => {
    const { app, sendChatMessage, create, fireManual } = setup();

    const res = await app.request('/agents/agentChan/queue-message', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'build me a blog poster' }),
    });

    expect(res.status).toBe(201);
    expect(sendChatMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        agentEntityId: 'agentEntity_1',
        channelId: 'agentChan',
        message: 'build me a blog poster',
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

  it('threads the pre-persisted row id so the conversation loop does not re-persist the user turn', async () => {
    // Regression: queue-message persists the row synchronously (to return it
    // in the HTTP response) and the design loop's deliver() persisted a
    // SECOND copy — every user turn appeared twice in the conversation store
    // and in the model transcript.
    const { app, sendChatMessage } = setup();

    const res = await app.request('/agents/agentChan/queue-message', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'build me a blog poster' }),
    });

    expect(res.status).toBe(201);
    expect(sendChatMessage).toHaveBeenCalledWith(
      expect.objectContaining({ prePersistedUserMessageId: 'savedMsg' }),
    );
  });

  it('does not deliver via path 3 when path 1 (legacy loop) handles it', async () => {
    const { app, sendChatMessage } = setup({
      agentRunner: { queueMessage: vi.fn(() => true) },
    });

    const res = await app.request('/agents/agentChan/queue-message', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    });

    expect(res.status).toBe(201);
    expect(sendChatMessage).not.toHaveBeenCalled();
  });
});
