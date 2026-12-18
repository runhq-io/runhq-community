import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AgentRunner } from './AgentRunner.js';
import { AgentService } from './AgentService.js';
import { ChannelService } from './ChannelService.js';
import { initDb, closeDb, getDb } from '../db/index.js';

/**
 * Bug reproduction test: "API URL not configured" error when CLOUD_API_URL is set
 *
 * User report: Agents show "error" status and don't respond to messages.
 * Server logs show: [AgentRunner] agent_ExampleAgent0002: API URL not configured
 *
 * The .env has:
 *   SERVER_TOKEN=<the server token>
 *   CLOUD_API_URL=http://localhost:8080
 *
 * Root cause: The compiled dist/index.js does not include the cloudApiUrl fallback.
 * Line 32 in dist/index.js shows: new AgentRunner(config.apiUrl, ...)
 * But src/index.ts line 72-73 has: config.apiUrl || config.cloudApiUrl
 *
 * The dist/ is stale and needs to be rebuilt.
 */

describe('AgentRunner', () => {
  let agentService: AgentService;
  const serverId = 'ws_test';

  const mockCallbacks = {
    onChunk: vi.fn(),
    onMessage: vi.fn(),
    onDone: vi.fn(),
    onError: vi.fn(),
  };

  beforeEach(() => {
    initDb({ path: ':memory:' });
    const channelService = new ChannelService(getDb());
    agentService = new AgentService(getDb(), channelService);
    vi.clearAllMocks();
  });

  afterEach(() => {
    closeDb();
  });

  describe('isConfigured', () => {
    it('should return true when apiUrl is set', () => {
      const runner = new AgentRunner('http://localhost:8080', agentService, mockCallbacks);
      expect(runner.isConfigured()).toBe(true);
    });

    it('should return false when apiUrl is null', () => {
      const runner = new AgentRunner(null, agentService, mockCallbacks);
      expect(runner.isConfigured()).toBe(false);
    });

    it('should return false when apiUrl is empty string', () => {
      const runner = new AgentRunner('', agentService, mockCallbacks);
      expect(runner.isConfigured()).toBe(false);
    });
  });

  describe('run - BUG REPRODUCTION: API URL not configured error', () => {
    /**
     * This test reproduces the exact bug symptom from the user report:
     * - Agent status becomes 'error'
     * - Error message is "API not configured"
     * - onError callback is called with "API URL not configured"
     */
    it('should call onError with "API URL not configured" when apiUrl is null', async () => {
      // Create an agent
      const agent = agentService.create({ name: 'Test Agent', serverId });
      expect(agent.status).toBe('idle');

      // AgentRunner with null apiUrl (simulating what happens when cloudApiUrl fallback is missing)
      const runner = new AgentRunner(null, agentService, mockCallbacks);

      // Try to run a prompt
      await runner.run(agent.id, 'Hello');

      // EXACT ERROR from server logs: "API URL not configured"
      expect(mockCallbacks.onError).toHaveBeenCalledWith(agent.id, 'API URL not configured');

      // AgentRunner records the error; status is derived by ActivityMonitor.
      const updatedAgent = agentService.get(agent.id);
      expect(updatedAgent!.status).toBe('idle');
      expect(updatedAgent!.error).toBe('API not configured');
    });

    /**
     * This test verifies the FIX: when cloudApiUrl is provided as fallback,
     * the runner should be configured and attempt to make the API call.
     *
     * The fix is in server/src/index.ts line 72-73:
     *   const apiEndpoint = config.apiUrl || config.cloudApiUrl;
     *   const agentRunner = new AgentRunner(apiEndpoint, ...);
     *
     * But this fix needs to be compiled to dist/ for it to take effect.
     */
    it('should be configured when cloudApiUrl is passed as fallback', async () => {
      // This is what SHOULD happen after the fix is compiled:
      // When API_URL is not set but CLOUD_API_URL is, cloudApiUrl should be used
      const cloudApiUrl = 'http://localhost:8080';
      const runner = new AgentRunner(cloudApiUrl, agentService, mockCallbacks);

      // Runner should be configured
      expect(runner.isConfigured()).toBe(true);

      // Create an agent
      const agent = agentService.create({ name: 'Test Agent', serverId });

      // Run should attempt to call the API (will fail because no server, but that's expected)
      // The important thing is it should NOT immediately error with "API URL not configured"
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        headers: { get: () => null },
        text: () => Promise.resolve(JSON.stringify({ error: 'mock API failure' })),
      }));
      await runner.run(agent.id, 'Hello');

      // Should NOT get "API URL not configured" error
      const errorCalls = mockCallbacks.onError.mock.calls;
      const hasApiNotConfiguredError = errorCalls.some(
        call => call[1] === 'API URL not configured'
      );
      expect(hasApiNotConfiguredError).toBe(false);
      vi.unstubAllGlobals();
    });
  });

  describe('run - BUG REPRODUCTION: "Server configuration error" from cloud API', () => {
    /**
     * Bug reproduction: Agent shows "error" status with message "Server configuration error"
     *
     * User report: Created an agent channel called "assistant", sent message "test",
     * but agent shows "error" status and never responds.
     *
     * Console logs show:
     * - [AgentStore] Agent message: <the channel id> - agent IS receiving messages
     * - [AgentStore] Agent updated: <the channel id> - status changes to "error"
     *
     * Reproduction evidence: curl to http://localhost:8080/api/claude/tools returns:
     *   HTTP 500 {"error":"Server configuration error"}
     *
     * Root cause: The cloud API (be) at localhost:8080 has no ANTHROPIC_API_KEY configured
     * in its settings database. The key is in .env but the backend process either:
     * 1. Didn't load the env var properly
     * 2. Has an empty 'claude_api_key' row in systemSettings DB overriding the env default
     *
     * The agent runner calls the cloud API, gets HTTP 500 with "Server configuration error",
     * and transitions the agent to error state with that message.
     */
    it('should set agent to error state when API returns "Server configuration error"', async () => {
      // Create an agent
      const agent = agentService.create({ name: 'assistant', serverId });
      expect(agent.status).toBe('idle');

      // AgentRunner with a valid apiUrl (the cloud API IS reachable, it just returns an error)
      const runner = new AgentRunner('http://localhost:8080', agentService, mockCallbacks);

      // Mock fetch to return the EXACT response we observed from the cloud API
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        headers: { get: () => null },
        text: () => Promise.resolve(JSON.stringify({ error: 'Server configuration error' })),
      });
      vi.stubGlobal('fetch', mockFetch);

      // Run the agent with the same prompt the user sent
      await runner.run(agent.id, 'test');

      // Verify fetch was called to the correct endpoint
      expect(mockFetch).toHaveBeenCalledWith(
        'http://localhost:8080/api/claude/tools',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'Content-Type': 'application/json' }),
        })
      );

      // Error is recorded on the agent; status is derived by ActivityMonitor.
      const updatedAgent = agentService.get(agent.id);
      expect(updatedAgent!.status).toBe('idle');

      // EXACT error message from the API response
      expect(updatedAgent!.error).toBe('Server configuration error');

      // onError callback should be called with the exact error
      expect(mockCallbacks.onError).toHaveBeenCalledWith(agent.id, 'Server configuration error');

      // Cleanup
      vi.unstubAllGlobals();
    });

    it('should leave status management to ActivityMonitor while recording failures', async () => {
      const agent = agentService.create({ name: 'assistant', serverId });

      const runner = new AgentRunner('http://localhost:8080', agentService, mockCallbacks);

      // Track status changes
      const statusChanges: string[] = [];
      const originalUpdate = agentService.update.bind(agentService);
      vi.spyOn(agentService, 'update').mockImplementation((id, data) => {
        if (data.status) statusChanges.push(data.status);
        return originalUpdate(id, data);
      });

      // Mock the API to return the same error
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        headers: { get: () => null },
        text: () => Promise.resolve(JSON.stringify({ error: 'Server configuration error' })),
      }));

      await runner.run(agent.id, 'test');

      expect(statusChanges).toEqual([]);
      expect(agentService.get(agent.id)!.error).toBe('Server configuration error');

      vi.unstubAllGlobals();
    });
  });

  describe('message broadcasting', () => {
    /**
     * Verifies that user messages are broadcast via onMessage callback.
     * This is critical for multi-client scenarios where other clients need to see
     * user messages sent by other users.
     *
     * The client-side fix (not calling addMessage before send) relies on this behavior.
     */
    it('should broadcast user message via onMessage when run is called', async () => {
      const agent = agentService.create({ name: 'Test Agent', serverId });
      const runner = new AgentRunner('http://localhost:8080', agentService, mockCallbacks);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        headers: { get: () => null },
        text: () => Promise.resolve(JSON.stringify({ error: 'mock API failure' })),
      }));

      // Run with a message (will fail on fetch but that's ok - we're testing the broadcast)
      await runner.run(agent.id, 'hello');

      // Should have called onMessage with the user message
      expect(mockCallbacks.onMessage).toHaveBeenCalledWith(agent.id, {
        role: 'user',
        content: 'hello',
      });
      vi.unstubAllGlobals();
    });

    it('should broadcast user message before making API call', async () => {
      const agent = agentService.create({ name: 'Test Agent', serverId });
      const runner = new AgentRunner('http://localhost:8080', agentService, mockCallbacks);
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        headers: { get: () => null },
        text: () => Promise.resolve(JSON.stringify({ error: 'mock API failure' })),
      }));

      await runner.run(agent.id, 'test message');

      // onMessage should be called at least once (for user message)
      // Even if API fails, user message should still be broadcast
      const userMessageCalls = mockCallbacks.onMessage.mock.calls.filter(
        call => call[1].role === 'user'
      );
      expect(userMessageCalls.length).toBe(1);
      expect(userMessageCalls[0][1].content).toBe('test message');
      vi.unstubAllGlobals();
    });
  });
});
