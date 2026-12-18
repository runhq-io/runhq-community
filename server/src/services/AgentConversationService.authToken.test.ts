/**
 * REAL-PATH test for the editor-turn auth-token regression.
 *
 * Regression (seen in the UI as "Run terminated: Missing or invalid
 * Authorization header"): the editor-chat path never forwarded the user's
 * bearer token, so `runTurn` called `startAgentRun` with no `authToken`,
 * `agentLoopFactory` built `ClaudeApiService(apiUrl, undefined)`, and the BE
 * Claude proxy 401'd the unauthenticated call.
 *
 * This drives the REAL `AgentConversationService.sendMessage` (nothing about
 * the service is mocked). The ONLY mock is the external agent-engine boundary
 * `startAgentRun` — which already forwards `opts.authToken` into
 * `ClaudeApiService` (AgentRun.ts -> agentLoopFactory.ts, the exact path the
 * working legacy agent surface uses). Asserting `startAgentRun` receives the
 * token proves the fix end-to-end up to that already-correct seam. The
 * negative case (no token -> `authToken` absent) proves the test exercises
 * the real gap.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { startAgentRun } = vi.hoisted(() => ({ startAgentRun: vi.fn() }));
vi.mock('../agent/AgentRun.js', () => ({ startAgentRun }));

import { AgentConversationService } from './AgentConversationService.js';
import type { AgentConversationServiceDeps } from './AgentConversationService.js';

function makeService(opts?: {
  workflowsServiceAuthToken?: string | null;
  getLatestUserAuthToken?: () => string | undefined;
}) {
  const emit = vi.fn();
  const deps = {
    apiUrl: 'https://proxy.example',
    config: { workflowsServiceAuthToken: opts?.workflowsServiceAuthToken ?? null },
    agentEntityService: {
      get: (id: string) => ({ id, serverId: 'srv_1', name: 'tmpl' }),
    },
    workflowService: {
      getForAgent: () => ({ definition: { nodes: [], edges: [] } }),
      ensureDefaultForAgent: () => ({ version: 1, definition: { nodes: [], edges: [] } }),
    },
    chatChannelService: {
      getOrCreateAgentEditChannel: (id: string) => ({ id: `chan_${id}` }),
      addMessage: () => ({ id: 'msg_1', channelId: 'chan_x', userId: 'u', userName: 'U', content: 'hi', createdAt: new Date().toISOString() }),
      // Prior-history read companion (added by the history-threading fix). The
      // auth-token path doesn't exercise the slice; an empty array is enough.
      getMessages: () => [],
    },
    // The editor channel is ['chat'] in production — `deliver` routes it to
    // the chat-channel store (the stubbed addMessage above), unchanged.
    // These tests assert authToken propagation, not message persistence.
    channelService: {
      get: (id: string) => ({ id, name: 'tmpl', enabledFeatures: ['chat'] }),
    },
    eventBus: { emit },
    ...(opts?.getLatestUserAuthToken ? { getLatestUserAuthToken: opts.getLatestUserAuthToken } : {}),
  } as unknown as AgentConversationServiceDeps;

  return new AgentConversationService(deps);
}

beforeEach(() => {
  startAgentRun.mockReset();
  startAgentRun.mockResolvedValue({ result: Promise.resolve(), abort: () => {} });
});

describe('AgentConversationService.sendMessage — bearer token reaches the agent run', () => {
  it('forwards authToken into startAgentRun opts (real sendMessage -> runTurn path)', async () => {
    const svc = makeService();

    await svc.sendMessage({
      agentEntityId: 'ae_1',
      message: 'make it bold',
      userId: 'user_1',
      userName: 'Ada',
      canvasDirty: false,
      authToken: 'user-jwt-xyz',
    });

    expect(startAgentRun).toHaveBeenCalledTimes(1);
    const opts = startAgentRun.mock.calls[0][0];
    expect(opts.surface).toBe('template-editor');
    expect(opts.authToken).toBe('user-jwt-xyz');
  });

  it('falls back to the cached latest-user token when the request carries none (THE FIX — editor-chat request lacks a Claude bearer under cloud auth)', async () => {
    const svc = makeService({ getLatestUserAuthToken: () => 'cached-loop-token' });

    await svc.sendMessage({
      agentEntityId: 'ae_1',
      message: 'hi',
      userId: 'user_1',
      userName: 'Ada',
      canvasDirty: false,
      // no authToken — mirrors the real editor-chat request
    });

    const opts = startAgentRun.mock.calls[0][0];
    expect(opts.authToken).toBe('cached-loop-token');
  });

  it('request token takes precedence over the cached fallback', async () => {
    const svc = makeService({ getLatestUserAuthToken: () => 'cached-loop-token' });

    await svc.sendMessage({
      agentEntityId: 'ae_1',
      message: 'hi',
      userId: 'user_1',
      userName: 'Ada',
      canvasDirty: false,
      authToken: 'request-jwt',
    });

    expect(startAgentRun.mock.calls[0][0].authToken).toBe('request-jwt');
  });

  it('workflows-service token takes precedence over the cached fallback', async () => {
    const svc = makeService({
      workflowsServiceAuthToken: 'workflows-svc-token',
      getLatestUserAuthToken: () => 'cached-loop-token',
    });

    await svc.sendMessage({
      agentEntityId: 'ae_1',
      message: 'hi',
      userId: 'user_1',
      userName: 'Ada',
      canvasDirty: false,
    });

    expect(startAgentRun.mock.calls[0][0].authToken).toBe('workflows-svc-token');
  });

  it('omits authToken only when NO source is available', async () => {
    const svc = makeService();

    await svc.sendMessage({
      agentEntityId: 'ae_1',
      message: 'hi',
      userId: 'user_1',
      userName: 'Ada',
      canvasDirty: false,
    });

    const opts = startAgentRun.mock.calls[0][0];
    expect('authToken' in opts).toBe(false);
  });
});
