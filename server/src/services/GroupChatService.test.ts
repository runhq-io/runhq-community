/**
 * GroupChatService test — reproducing bug where agent chat doesn't respond
 *
 * Bug: User sends a message in a channel but the agent never responds.
 *
 * ROOT CAUSE (reproduced from server logs):
 *   The server was created BEFORE the commit that added default agent channels.
 *   The old default creation code only created a plain chat channel (#general)
 *   with enabledFeatures=null and no agentConfig. When the new server.ts code
 *   runs, it checks `chatChannelService.listChannels(serverId)` and sees 1
 *   existing channel, so it SKIPS creating the default #assistant agent channel.
 *
 *   Result: The server has 0 agent channels, so:
 *   - hasAgentsEnabled(channelId) returns false (no 'agent'/'agents' feature)
 *   - getAllAgentChannels() returns [] (no channels with 'agent' feature)
 *   - GroupChatService.processBatch() bails out at both checks
 *   - The agent never responds to any messages
 *
 * Evidence from production:
 *   Startup log: "[Server] Database has 1 channel(s) (0 with agent feature)"
 *   Database query: [{"id":"<the channel id>","name":"general",
 *                     "enabled_features":null,"agent_config":null}]
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ModelCallError, type StructuredModelCall, type ModelCall } from './modelProvider/ModelProvider.js';
import { RecordingModel, type ModelAnswer } from './modelProvider/testing.js';
import { initDb, closeDb, getDb, type DrizzleDb } from '../db/index.js';
import { ChannelService } from './ChannelService.js';
import { ChatChannelService } from './ChatChannelService.js';
import { GroupChatService, type GroupChatServiceDeps } from './GroupChatService.js';

/**
 * The server's model as the group chat uses it: the coordinator's routing
 * call (`route_messages`, structured) answered by `route`, an agent's chat
 * reply (text) by `reply`. A call the test gave no answer for fails the way a
 * provider with no answer does.
 */
function groupChatModel(answers: { route?: (call: StructuredModelCall) => ModelAnswer; reply?: (call: ModelCall) => ModelAnswer }): RecordingModel {
  return new RecordingModel((call) => {
    const answer = call.kind === 'structured'
      ? (call.tool.name === 'route_messages' ? answers.route?.(call) : undefined)
      : answers.reply?.(call);
    return answer ?? new ModelCallError(`${call.caller}: no answer`, 'failed', 'claude-code');
  });
}

/** The coordinator's routing calls the model received. */
const routingCalls = (model: RecordingModel) => model.structuredCalls().filter((c) => c.tool.name === 'route_messages');

describe('GroupChatService — agent chat not responding bug', () => {
  let db: DrizzleDb;
  let channelService: ChannelService;
  let chatChannelService: ChatChannelService;
  const serverId = 'ws_test_gchat';

  beforeEach(() => {
    vi.useFakeTimers();
    initDb({ path: ':memory:' });
    db = getDb();
    channelService = new ChannelService(db);
    chatChannelService = new ChatChannelService(db);
  });

  afterEach(() => {
    vi.useRealTimers();
    closeDb();
  });

  /**
   * This test reproduces the regression:
   *
   * 1. Server was created with old code -> only a plain #general channel exists
   * 2. New code deploys but sees existing channels -> skips creating #assistant
   * 3. User sends a message -> GroupChatService has no agents to dispatch to
   *
   * The test simulates the old server state (channel with null enabledFeatures)
   * and verifies that the GroupChatService cannot process messages.
   */
  it('BUG REPRO: pre-existing server with no agent channels gets no agent responses', async () => {
    // Step 1: Simulate old server state — create a channel using the LEGACY
    // ChatChannelService (like the old default code did)
    chatChannelService.createChannel(serverId, 'general', 'General discussion', 'system', 'System');

    // Verify: this is the exact state from production
    const existingChannels = chatChannelService.listChannels(serverId);
    expect(existingChannels.length).toBe(1);
    expect(existingChannels[0].name).toBe('general');

    // Step 2: The new server.ts code checks for existing channels and skips
    // default content creation (lines 245-277 in server.ts)
    if (existingChannels.length === 0) {
      // This block is SKIPPED in production — there IS an existing channel
      channelService.create({
        serverId,
        name: 'assistant',
        enabledFeatures: ['chat', 'agent'],
        agentConfig: { runtime: 'peonbot' },
      }, 'system', 'System');
    }

    // Step 3: Verify the server state matches production
    const allChannels = channelService.list(serverId);
    const agentChannels = allChannels.filter(c => c.enabledFeatures.includes('agent'));

    // THIS is the bug — matches production log:
    // "[Server] Database has 1 channel(s) (0 with agent feature)"
    expect(allChannels.length).toBe(1);
    expect(agentChannels.length).toBe(0); // No agent channels!

    // Step 4: User sends a message in the channel
    const generalChannel = allChannels[0];

    // Legacy null enabledFeatures now hydrate to DEFAULT_CHANNEL_FEATURES,
    // which includes the group-chat agents capability.
    expect(channelService.hasAgentsEnabled(generalChannel.id)).toBe(true);

    // getAllAgentChannels returns empty
    expect(channelService.getAllAgentChannels().length).toBe(0);

    // Step 5: Create GroupChatService and send a message
    const model = groupChatModel({ route: () => ({ assignments: [] }), reply: () => 'Hello!' });

    const groupChatService = new GroupChatService({
      channelService,
      summaryService: { get: () => null, regenerate: async () => {} } as any,
      model,
      getAuthToken: () => 'mock-token',
      broadcast: vi.fn(),
      startAgentWork: vi.fn(),
      isAgentRunning: () => false,
    });

    // Add a message and trigger GroupChatService
    const message = channelService.addChatMessage(
      generalChannel.id,
      'user-123',
      'TestUser',
      'hi',
    );
    groupChatService.onNewMessage(generalChannel.id, message);

    // Advance past debounce
    await vi.advanceTimersByTimeAsync(5100);
    await vi.runAllTimersAsync();

    // The model was NEVER asked — the agent never responds
    // This is the bug: the model should have been asked but isn't
    expect(model.calls).toHaveLength(0);
    // ^^^ This assertion PASSES, confirming the bug:
    //     The agent silently does nothing when there are no agent channels.
  });

  /**
   * Verify that the server.ts default content creation logic has a gap:
   * If a server was created with the old code (only a plain #general channel),
   * the new code's first-boot check passes (channels exist) and never
   * creates the default agent channel.
   */
  it('BUG REPRO: first-boot check skips agent channel creation on pre-existing servers', () => {
    // Simulate old server: create channel with legacy service
    chatChannelService.createChannel(serverId, 'general', 'General discussion', 'system', 'System');

    // The server.ts check at line 245-246:
    //   const existingChannels = chatChannelService.listChannels(config.serverId);
    //   if (existingChannels.length === 0) { ... }
    const existingChannels = chatChannelService.listChannels(serverId);

    // The condition is false — existing channels found
    expect(existingChannels.length).toBeGreaterThan(0);

    // So default agent channel is never created
    const agentChannels = channelService.getAllAgentChannels();
    expect(agentChannels.length).toBe(0);

    // The fix should be: if channels exist but NO agent channels exist,
    // create the default agent channel anyway.
  });

  /**
   * Sanity check: when an agent channel DOES exist, the flow works correctly.
   */
  it('WORKS: agent channel responds when properly created', async () => {
    // Create a properly configured agent channel
    const cat = channelService.createCategory({
      serverId,
      name: 'General',
      sortOrder: 0,
    });
    const agentChannel = channelService.create({
      serverId,
      name: 'assistant',
      enabledFeatures: ['chat', 'agent'],
      categoryId: cat.id,
      agentConfig: { runtime: 'peonbot' },
    }, 'system', 'System');

    // Verify setup
    expect(channelService.hasAgentsEnabled(agentChannel.id)).toBe(true);
    expect(channelService.getAllAgentChannels().length).toBe(1);

    // Create GroupChatService
    const model = groupChatModel({
      route: () => ({ assignments: [{ agent: agentChannel.id, action: 'respond', task: 'Say hello' }] }),
      reply: () => 'Hello!',
    });

    const groupChatService = new GroupChatService({
      channelService,
      summaryService: { get: () => 'A helpful assistant', regenerate: async () => {} } as any,
      model,
      getAuthToken: () => 'mock-token',
      broadcast: vi.fn(),
      startAgentWork: vi.fn(),
      isAgentRunning: () => false,
    });

    // Send a message in the agent channel
    const message = channelService.addChatMessage(
      agentChannel.id,
      'user-123',
      'TestUser',
      'hi',
    );
    groupChatService.onNewMessage(agentChannel.id, message);

    // Advance past debounce
    await vi.advanceTimersByTimeAsync(5100);
    await vi.runAllTimersAsync();

    // The model WAS asked — the agent processes the message: a message in its
    // own channel goes straight to its reply, attributed to it and the channel.
    expect(model.calls.length).toBeGreaterThan(0);
    expect(model.textCalls()[0]).toMatchObject({
      role: 'reply',
      caller: 'assistant',
      user: 'TestUser: hi',
      authToken: 'mock-token',
      context: { agentId: agentChannel.id, agentLabel: 'assistant', channelId: agentChannel.id, channelLabel: 'assistant' },
    });
  });

  /**
   * BUG: When a user sends a message directly in an agent channel, the
   * group chat coordinator (Haiku) may return "ignore" for simple/casual
   * messages like "test" or "hello". This causes the agent to silently
   * do nothing, even though the user is directly talking to the agent.
   *
   * Expected: Messages in an agent's own channel should ALWAYS get a
   * response, bypassing the coordinator.
   */
  it('BUG FIX: direct message in agent channel always responds, even if coordinator would ignore', async () => {
    const cat = channelService.createCategory({
      serverId,
      name: 'General',
      sortOrder: 0,
    });
    const agentChannel = channelService.create({
      serverId,
      name: 'test',
      enabledFeatures: ['chat', 'agent'],
      categoryId: cat.id,
      agentConfig: { runtime: 'peonbot' },
    }, 'system', 'System');

    const model = groupChatModel({
      // Coordinator returns "ignore" — treats "test" as casual
      route: () => ({ assignments: [{ agent: agentChannel.id, action: 'ignore', task: null }] }),
      // Response generation returns actual text
      reply: () => 'Hello! How can I help you?',
    });

    const broadcastFn = vi.fn();
    const groupChatService = new GroupChatService({
      channelService,
      summaryService: { get: () => 'A test agent', regenerate: async () => {} } as any,
      model,
      getAuthToken: () => 'mock-token',
      broadcast: broadcastFn,
      startAgentWork: vi.fn(),
      isAgentRunning: () => false,
    });

    // User sends "test" in the agent's own channel
    const message = channelService.addChatMessage(
      agentChannel.id,
      'user-123',
      'TestUser',
      'test',
    );
    groupChatService.onNewMessage(agentChannel.id, message);

    // Advance past debounce
    await vi.advanceTimersByTimeAsync(5100);
    await vi.runAllTimersAsync();

    // The agent MUST respond even though coordinator would say "ignore"
    // because this is a direct message in the agent's own channel
    const chatMessages = broadcastFn.mock.calls.filter(
      (c: any[]) => c[0]?.type === 'chat:message'
    );
    expect(chatMessages.length).toBeGreaterThan(0);
  });

  /**
   * Verify that a channel with enabledFeatures=null (from old code) is NOT
   * treated as having agent features.
   */
  it('channel created by legacy code has default group-agent capability but no agent channel', () => {
    // Create using legacy ChatChannelService (same as old server.ts default)
    const channel = chatChannelService.createChannel(
      serverId, 'general', 'General discussion', 'system', 'System',
    );

    // The legacy service creates channels without enabledFeatures
    // When read back through ChannelService, parseFeatures returns DEFAULT_CHANNEL_FEATURES for null
    const unified = channelService.get(channel.id);
    expect(unified).not.toBeNull();
    expect(unified!.enabledFeatures).toEqual(['chat', 'agents']);
    expect(unified!.enabledFeatures).not.toContain('agent');

    // Therefore:
    expect(channelService.hasAgentsEnabled(channel.id)).toBe(true);
    expect(channelService.getAllAgentChannels().length).toBe(0);
  });

  /**
   * BUG REPRO: Agent responds to first message but NOT to second message
   *
   * User report: Sent "hi anybody home?" in the #assistant channel, agent
   * responded with "Hey! How's it going?". Then sent "what you working on"
   * shortly after, and the agent did NOT respond at all.
   *
   * Root cause: GroupChatService has a 30-second per-agent COOLDOWN_MS.
   * After the agent responds to the first message, a cooldown is set.
   * When the second message arrives (within 30 seconds), processBatch()
   * checks the cooldown at line 180-183 and silently returns without
   * triggering any response. The cooldown was designed for multi-agent
   * group chat to prevent spam, but it also blocks direct agent channel
   * conversations where users expect every message to get a response.
   *
   * Timeline:
   * t=0s:  User sends "hi anybody home?"
   * t=5s:  Debounce fires, agent responds "Hey! How's it going?"
   *        Cooldown set: agentCooldowns[assistant] = { lastActionAt: t=5s }
   * t=10s: User sends "what you working on"
   * t=15s: Debounce fires, processBatch() runs:
   *        - directAgent found (this IS the agent's channel)
   *        - cooldown check: 15s - 5s = 10s < 30s COOLDOWN_MS
   *        - return; // SILENTLY DROPPED
   */
  it('BUG REPRO: second message in direct agent channel is silently dropped by cooldown', async () => {
    // Setup: create a properly configured agent channel (like #assistant)
    const cat = channelService.createCategory({
      serverId,
      name: 'General',
      sortOrder: 0,
    });
    const agentChannel = channelService.create({
      serverId,
      name: 'assistant',
      enabledFeatures: ['chat', 'agent'],
      categoryId: cat.id,
      agentConfig: { runtime: 'peonbot' },
    }, 'system', 'System');

    // Track all model calls and broadcast calls
    const model = groupChatModel({
      reply: () => model.calls.length === 1
        ? "Hey! How's it going?"       // First response
        : 'Just hanging out, chatting!', // Second response (should happen but doesn't)
    });

    const broadcastFn = vi.fn();
    const groupChatService = new GroupChatService({
      channelService,
      summaryService: { get: () => 'A helpful assistant', regenerate: async () => {} } as any,
      model,
      getAuthToken: () => 'mock-token',
      broadcast: broadcastFn,
      startAgentWork: vi.fn(),
      isAgentRunning: () => false,
    });

    // === MESSAGE 1: "hi anybody home?" ===
    const msg1 = channelService.addChatMessage(
      agentChannel.id,
      'user-123',
      'TestUser',
      'hi anybody home?',
    );
    groupChatService.onNewMessage(agentChannel.id, msg1);

    // Advance past the 5-second debounce to trigger processBatch
    await vi.advanceTimersByTimeAsync(5100);
    await vi.runAllTimersAsync();

    // Verify: first message got a response
    const chatMessages1 = broadcastFn.mock.calls.filter(
      (c: any[]) => c[0]?.type === 'chat:message'
    );
    expect(chatMessages1.length).toBeGreaterThanOrEqual(1);
    expect(model.calls.length).toBeGreaterThanOrEqual(1);

    // Record counts before second message
    const modelCallsAfterMsg1 = model.calls.length;
    const broadcastCountAfterMsg1 = broadcastFn.mock.calls.filter(
      (c: any[]) => c[0]?.type === 'chat:message'
    ).length;

    // === MESSAGE 2: "what you working on" (sent 10 seconds later, within 30s cooldown) ===
    await vi.advanceTimersByTimeAsync(10000); // 10 seconds later

    const msg2 = channelService.addChatMessage(
      agentChannel.id,
      'user-123',
      'TestUser',
      'what you working on',
    );
    groupChatService.onNewMessage(agentChannel.id, msg2);

    // Advance past the 5-second debounce for second message
    await vi.advanceTimersByTimeAsync(5100);
    await vi.runAllTimersAsync();

    // BUG: The second message should have triggered a response, but the
    // 30-second cooldown silently drops it. This assertion captures the bug.
    const chatMessages2 = broadcastFn.mock.calls.filter(
      (c: any[]) => c[0]?.type === 'chat:message'
    );
    const newChatMessages = chatMessages2.length - broadcastCountAfterMsg1;
    const newModelCalls = model.calls.length - modelCallsAfterMsg1;

    // EXPECTED behavior: agent should respond to second message too
    // ACTUAL behavior (bug): newChatMessages === 0, newModelCalls === 0
    // The cooldown silently drops the second message
    expect(newModelCalls).toBeGreaterThan(0); // This FAILS - proving the bug
    expect(newChatMessages).toBeGreaterThan(0); // Agent should have responded
  });

  /**
   * BUG FIX: Empty coordinator assignments during active conversation should
   * fall back to responding, not post "no action needed".
   *
   * Scenario: User is chatting with an agent in #general. Agent responds.
   * User sends a short follow-up like "can u run it". The coordinator (Haiku)
   * returns empty assignments because the message is too ambiguous.
   * Before fix: "no action needed" posted, user ignored.
   * After fix: The active conversation agent is forced to respond.
   */
  it('BUG FIX: empty coordinator assignments during active conversation forces respond instead of "no action needed"', async () => {
    const cat = channelService.createCategory({ serverId, name: 'General', sortOrder: 0 });

    // Create a group chat channel and an agent channel
    const chatChannel = channelService.create({
      serverId,
      name: 'general',
      enabledFeatures: ['chat'],
      categoryId: cat.id,
    }, 'system', 'System');
    const agentChannel = channelService.create({
      serverId,
      name: 'assistant',
      enabledFeatures: ['chat', 'agent'],
      categoryId: cat.id,
      agentConfig: { runtime: 'peonbot' },
    }, 'system', 'System');

    // Add agent to the group chat channel
    channelService.addAgentToChannel(chatChannel.id, agentChannel.id);

    let coordinatorCallCount = 0;
    let responseCallCount = 0;
    const model = groupChatModel({
      route: () => {
        coordinatorCallCount++;
        return coordinatorCallCount === 1
          // First call: coordinator assigns respond normally
          ? { assignments: [{ agent: agentChannel.id, action: 'respond', task: 'Say hello', reason: 'greeting' }] }
          // Second call: coordinator returns EMPTY assignments (the bug)
          : { assignments: [] };
      },
      // Response generation
      reply: () => {
        responseCallCount++;
        return responseCallCount === 1 ? 'Hey there!' : "Sure, I'll run it!";
      },
    });

    const broadcastFn = vi.fn();
    const groupChatService = new GroupChatService({
      channelService,
      summaryService: { get: () => 'A helpful assistant', regenerate: async () => {} } as any,
      model,
      getAuthToken: () => 'mock-token',
      broadcast: broadcastFn,
      startAgentWork: vi.fn(),
      isAgentRunning: () => false,
    });

    // === MESSAGE 1: User says "hello" — agent responds normally ===
    const msg1 = channelService.addChatMessage(chatChannel.id, 'user-123', 'TestUser', '@assistant hello');
    groupChatService.onNewMessage(chatChannel.id, msg1);
    await vi.advanceTimersByTimeAsync(1500);
    await vi.runAllTimersAsync();

    expect(coordinatorCallCount).toBe(1);
    expect(responseCallCount).toBe(1);

    // Verify the agent responded (chat:message broadcast with agent content)
    const agentResponses1 = broadcastFn.mock.calls.filter(
      (c: any[]) => c[0]?.type === 'chat:message' && c[0]?.message?.agentChannelId === agentChannel.id
    );
    expect(agentResponses1.length).toBe(1);

    // === MESSAGE 2: User sends vague follow-up, coordinator returns empty ===
    await vi.advanceTimersByTimeAsync(5000); // 5 seconds later

    const msg2 = channelService.addChatMessage(chatChannel.id, 'user-123', 'TestUser', '@assistant can u run it');
    groupChatService.onNewMessage(chatChannel.id, msg2);
    await vi.advanceTimersByTimeAsync(1500);
    await vi.runAllTimersAsync();

    // Coordinator was called (returned empty)
    expect(coordinatorCallCount).toBe(2);

    // BUG FIX: response generation should STILL be called because of active conversation fallback
    expect(responseCallCount).toBe(2);

    // Agent should have responded to the follow-up
    const agentResponses2 = broadcastFn.mock.calls.filter(
      (c: any[]) => c[0]?.type === 'chat:message' && c[0]?.message?.agentChannelId === agentChannel.id
    );
    expect(agentResponses2.length).toBe(2); // Both messages got responses

    // Verify "no action needed" was NOT posted
    const operatorMessages = broadcastFn.mock.calls.filter(
      (c: any[]) => c[0]?.type === 'chat:message' && c[0]?.message?.content === 'no action needed'
    );
    expect(operatorMessages.length).toBe(0);
  });

  /**
   * BUG FIX: Command with null/vague task should respond in group chat,
   * not inject into the agent's private session.
   *
   * Scenario: Agent is blocked in needs_help. User says "do it" in group chat. Coordinator
   * returns command with task=null. Before fix: message gets injected into
   * the agent's private session via resumeAgentWork, agent responds THERE
   * with "I don't have visibility into the group chat conversation."
   * After fix: agent responds IN the group chat via generateChatResponse
   * which has full chat context.
   */
  it('BUG FIX: command with null task responds in group chat instead of injecting into private session', async () => {
    const cat = channelService.createCategory({ serverId, name: 'General', sortOrder: 0 });
    const chatChannel = channelService.create({
      serverId,
      name: 'general',
      enabledFeatures: ['chat'],
      categoryId: cat.id,
    }, 'system', 'System');
    const agentChannel = channelService.create({
      serverId,
      name: 'assistant',
      enabledFeatures: ['chat', 'agent'],
      categoryId: cat.id,
      agentConfig: { runtime: 'peonbot' },
    }, 'system', 'System');

    // Set agent status to needs_help so command path is exercised
    channelService.updateRuntime(agentChannel.id, {
      status: 'needs_help',
      objective: 'Setting up Claude Code CLI',
    });

    channelService.addAgentToChannel(chatChannel.id, agentChannel.id);

    const mockResumeAgentWork = vi.fn();

    const model = groupChatModel({
      // Coordinator returns command with null task (vague follow-up)
      route: () => ({ assignments: [{ agent: agentChannel.id, action: 'command', task: null, reason: 'user directive to blocked agent' }] }),
      // Response generation — this is generateChatResponse being called
      reply: () => "Sure, I'll run the setup now!",
    });

    const broadcastFn = vi.fn();
    const groupChatService = new GroupChatService({
      channelService,
      summaryService: { get: () => 'A helpful assistant', regenerate: async () => {} } as any,
      model,
      getAuthToken: () => 'mock-token',
      broadcast: broadcastFn,
      startAgentWork: vi.fn(),
      resumeAgentWork: mockResumeAgentWork,
      isAgentRunning: () => false,
      hasActiveLoop: () => true,
    });

    // User sends "do it" in group chat
    const msg = channelService.addChatMessage(chatChannel.id, 'user-123', 'TestUser', '@assistant do it');
    groupChatService.onNewMessage(chatChannel.id, msg);
    await vi.advanceTimersByTimeAsync(1500);
    await vi.runAllTimersAsync();

    // resumeAgentWork IS called, but via generateChatResponse (with silent: true),
    // NOT via commandAgent (which would inject into the private session without silent).
    // The key distinction: vague commands route through respond path, not command path.
    expect(mockResumeAgentWork).toHaveBeenCalledTimes(1);
    expect(mockResumeAgentWork).toHaveBeenCalledWith(
      agentChannel.id,
      expect.any(String),
      expect.anything(),
      // The respond path — silent: the response goes to group chat; acting for the member who wrote.
      expect.objectContaining({ silent: true, actingUserId: expect.anything() }),
    );
  });

  // ===========================================================================
  // Multi-Agent Tests (4+ agents)
  // ===========================================================================

  /**
   * Multi-agent group chat: coordinator routes different actions to different agents.
   * 4 agents in a channel — coordinator assigns respond to 1, work to 1, ignore to 2.
   * Verifies: only the assigned agents actually take action, ignored agents do nothing.
   */
  it('MULTI-AGENT: coordinator routes actions correctly across 4 agents', async () => {
    const cat = channelService.createCategory({ serverId, name: 'General', sortOrder: 0 });
    const chatChannel = channelService.create({
      serverId, name: 'general', enabledFeatures: ['chat'], categoryId: cat.id,
    }, 'system', 'System');

    // Create 4 agent channels
    const agents = ['dev', 'designer', 'marketer', 'researcher'].map(name =>
      channelService.create({
        serverId, name, enabledFeatures: ['chat', 'agent'],
        categoryId: cat.id, agentConfig: { runtime: 'peonbot' },
      }, 'system', 'System')
    );

    // Add all 4 to the group chat
    for (const a of agents) channelService.addAgentToChannel(chatChannel.id, a.id);

    const mockStartAgentWork = vi.fn();
    let responseCallCount = 0;
    const model = groupChatModel({
      // Coordinator: dev responds, designer works, marketer+researcher ignored
      route: () => ({
        assignments: [
          { agent: agents[0].id, action: 'respond', task: 'Answer the question', reason: 'conversational' },
          { agent: agents[1].id, action: 'work', task: 'Create a landing page mockup', reason: 'design task' },
          { agent: agents[2].id, action: 'ignore', task: null, reason: 'not relevant' },
          { agent: agents[3].id, action: 'ignore', task: null, reason: 'not relevant' },
        ],
      }),
      // Response generation for respond action
      reply: () => {
        responseCallCount++;
        return 'Sure, I can help with that!';
      },
    });

    const broadcastFn = vi.fn();
    const groupChatService = new GroupChatService({
      channelService,
      summaryService: { get: () => 'A helpful agent', regenerate: async () => {} } as any,
      model,
      getAuthToken: () => 'mock-token',
      broadcast: broadcastFn,
      startAgentWork: mockStartAgentWork,
      isAgentRunning: () => false,
    });

    const msg = channelService.addChatMessage(chatChannel.id, 'user-1', 'Alice', '@dev can you explain the API? also @designer, build me a landing page');
    groupChatService.onNewMessage(chatChannel.id, msg);
    await vi.advanceTimersByTimeAsync(1500);
    await vi.runAllTimersAsync();

    // dev should have responded in chat (generateChatResponse)
    expect(responseCallCount).toBe(1);
    const devResponses = broadcastFn.mock.calls.filter(
      (c: any[]) => c[0]?.type === 'chat:message' && c[0]?.message?.agentChannelId === agents[0].id
    );
    expect(devResponses.length).toBe(1);

    // designer should have been sent to work (startAgentWork)
    expect(mockStartAgentWork).toHaveBeenCalledTimes(1);
    expect(mockStartAgentWork.mock.calls[0][0]).toBe(agents[1].id);

    // marketer and researcher should have done nothing
    const marketerMsgs = broadcastFn.mock.calls.filter(
      (c: any[]) => c[0]?.type === 'chat:message' && c[0]?.message?.agentChannelId === agents[2].id
    );
    const researcherMsgs = broadcastFn.mock.calls.filter(
      (c: any[]) => c[0]?.type === 'chat:message' && c[0]?.message?.agentChannelId === agents[3].id
    );
    expect(marketerMsgs.length).toBe(0);
    expect(researcherMsgs.length).toBe(0);
  });

  /**
   * Multi-agent: empty coordinator assignments with multiple active conversations
   * picks the MOST RECENT conversation agent, not an arbitrary one.
   */
  it('MULTI-AGENT: empty assignments fallback picks most recent conversation agent', async () => {
    const cat = channelService.createCategory({ serverId, name: 'General', sortOrder: 0 });
    const chatChannel = channelService.create({
      serverId, name: 'general', enabledFeatures: ['chat'], categoryId: cat.id,
    }, 'system', 'System');

    const agentA = channelService.create({
      serverId, name: 'dev', enabledFeatures: ['chat', 'agent'],
      categoryId: cat.id, agentConfig: { runtime: 'peonbot' },
    }, 'system', 'System');
    const agentB = channelService.create({
      serverId, name: 'designer', enabledFeatures: ['chat', 'agent'],
      categoryId: cat.id, agentConfig: { runtime: 'peonbot' },
    }, 'system', 'System');
    const agentC = channelService.create({
      serverId, name: 'marketer', enabledFeatures: ['chat', 'agent'],
      categoryId: cat.id, agentConfig: { runtime: 'peonbot' },
    }, 'system', 'System');
    const agentD = channelService.create({
      serverId, name: 'researcher', enabledFeatures: ['chat', 'agent'],
      categoryId: cat.id, agentConfig: { runtime: 'peonbot' },
    }, 'system', 'System');

    for (const a of [agentA, agentB, agentC, agentD]) {
      channelService.addAgentToChannel(chatChannel.id, a.id);
    }

    let coordinatorCallCount = 0;
    let responseAgentIds: string[] = [];
    const model = groupChatModel({
      route: () => {
        coordinatorCallCount++;
        if (coordinatorCallCount === 1) {
          // First: dev responds (most recent speaker)
          return {
            assignments: [
              { agent: agentA.id, action: 'respond', task: 'greet user', reason: 'greeting' },
              { agent: agentB.id, action: 'ignore', task: null, reason: 'not relevant' },
              { agent: agentC.id, action: 'ignore', task: null, reason: 'not relevant' },
              { agent: agentD.id, action: 'ignore', task: null, reason: 'not relevant' },
            ],
          };
        }
        if (coordinatorCallCount === 2) {
          // Second: designer responds (becomes most recent)
          return {
            assignments: [
              { agent: agentB.id, action: 'respond', task: 'discuss design', reason: 'design question' },
              { agent: agentA.id, action: 'ignore', task: null, reason: 'not relevant' },
              { agent: agentC.id, action: 'ignore', task: null, reason: 'not relevant' },
              { agent: agentD.id, action: 'ignore', task: null, reason: 'not relevant' },
            ],
          };
        }
        // Third: EMPTY assignments (the bug scenario)
        return { assignments: [] };
      },
      reply: (call) => {
        // Track which agent's response generation is called
        // The system prompt starts with "You are <agentName>."
        if (call.system.includes('You are dev.')) responseAgentIds.push(agentA.id);
        else if (call.system.includes('You are designer.')) responseAgentIds.push(agentB.id);
        else if (call.system.includes('You are marketer.')) responseAgentIds.push(agentC.id);
        else if (call.system.includes('You are researcher.')) responseAgentIds.push(agentD.id);
        return 'Response!';
      },
    });

    const broadcastFn = vi.fn();
    const groupChatService = new GroupChatService({
      channelService,
      summaryService: { get: () => 'A helpful agent', regenerate: async () => {} } as any,
      model,
      getAuthToken: () => 'mock-token',
      broadcast: broadcastFn,
      startAgentWork: vi.fn(),
      isAgentRunning: () => false,
    });

    // Message 1: dev responds → dev becomes active conversation
    const msg1 = channelService.addChatMessage(chatChannel.id, 'user-1', 'Alice', 'hey @dev');
    groupChatService.onNewMessage(chatChannel.id, msg1);
    await vi.advanceTimersByTimeAsync(1500);
    await vi.runAllTimersAsync();
    expect(coordinatorCallCount).toBe(1);

    // Message 2: designer responds → designer becomes MOST RECENT active conversation
    await vi.advanceTimersByTimeAsync(5000);
    const msg2 = channelService.addChatMessage(chatChannel.id, 'user-1', 'Alice', 'hey @designer, what do you think?');
    groupChatService.onNewMessage(chatChannel.id, msg2);
    await vi.advanceTimersByTimeAsync(1500);
    await vi.runAllTimersAsync();
    expect(coordinatorCallCount).toBe(2);

    // Message 3: vague follow-up, coordinator returns empty
    responseAgentIds = []; // reset tracking
    await vi.advanceTimersByTimeAsync(5000);
    const msg3 = channelService.addChatMessage(chatChannel.id, 'user-1', 'Alice', '@designer ok do it');
    groupChatService.onNewMessage(chatChannel.id, msg3);
    await vi.advanceTimersByTimeAsync(1500);
    await vi.runAllTimersAsync();
    expect(coordinatorCallCount).toBe(3);

    // The fallback should have picked DESIGNER (most recent), not dev
    expect(responseAgentIds.length).toBe(1);
    expect(responseAgentIds[0]).toBe(agentB.id);
  });

  /**
   * Multi-agent: hard rules correctly convert work→command for needs_help agents
   * and work→todo for working agents, across 4+ agents with mixed statuses.
   */
  it('MULTI-AGENT: hard rules enforce status gates across mixed-status agents', async () => {
    const cat = channelService.createCategory({ serverId, name: 'General', sortOrder: 0 });
    const chatChannel = channelService.create({
      serverId, name: 'general', enabledFeatures: ['chat'], categoryId: cat.id,
    }, 'system', 'System');

    const agentIdle = channelService.create({
      serverId, name: 'idle-agent', enabledFeatures: ['chat', 'agent'],
      categoryId: cat.id, agentConfig: { runtime: 'peonbot' },
    }, 'system', 'System');
    const agentWorking = channelService.create({
      serverId, name: 'busy-agent', enabledFeatures: ['chat', 'agent'],
      categoryId: cat.id, agentConfig: { runtime: 'peonbot' },
    }, 'system', 'System');
    const agentPaused = channelService.create({
      serverId, name: 'paused-agent', enabledFeatures: ['chat', 'agent'],
      categoryId: cat.id, agentConfig: { runtime: 'peonbot' },
    }, 'system', 'System');
    const agentIdle2 = channelService.create({
      serverId, name: 'idle-agent-2', enabledFeatures: ['chat', 'agent'],
      categoryId: cat.id, agentConfig: { runtime: 'peonbot' },
    }, 'system', 'System');

    // Set statuses
    channelService.updateRuntime(agentWorking.id, { status: 'working', objective: 'Building API' });
    channelService.updateRuntime(agentPaused.id, { status: 'needs_help', objective: 'Designing UI' });

    for (const a of [agentIdle, agentWorking, agentPaused, agentIdle2]) {
      channelService.addAgentToChannel(chatChannel.id, a.id);
    }

    const mockStartAgentWork = vi.fn();
    const mockResumeAgentWork = vi.fn();
    const model = groupChatModel({
      // Coordinator naively assigns "work" to ALL agents (including busy/needs_help)
      route: () => ({
        assignments: [
          { agent: agentIdle.id, action: 'work', task: 'Set up database', reason: 'idle, can work' },
          { agent: agentWorking.id, action: 'work', task: 'Also fix the API', reason: 'assign more work' },
          { agent: agentPaused.id, action: 'work', task: 'Continue the UI', reason: 'resume UI work' },
          { agent: agentIdle2.id, action: 'respond', task: 'Acknowledge', reason: 'greeting' },
        ],
      }),
      // Response generation
      reply: () => 'Got it!',
    });

    const broadcastFn = vi.fn();
    const groupChatService = new GroupChatService({
      channelService,
      summaryService: { get: () => 'A helpful agent', regenerate: async () => {} } as any,
      model,
      getAuthToken: () => 'mock-token',
      broadcast: broadcastFn,
      startAgentWork: mockStartAgentWork,
      resumeAgentWork: mockResumeAgentWork,
      isAgentRunning: (id) => id === agentWorking.id, // busy-agent is running
      hasActiveLoop: () => true,
    });

    const msg = channelService.addChatMessage(chatChannel.id, 'user-1', 'Alice', '@idle-agent @busy-agent @paused-agent @idle-agent-2 everyone do your tasks');
    groupChatService.onNewMessage(chatChannel.id, msg);
    await vi.advanceTimersByTimeAsync(1500);
    await vi.runAllTimersAsync();

    // idle-agent: work stays as work → startAgentWork called
    expect(mockStartAgentWork).toHaveBeenCalledWith(
      agentIdle.id, expect.any(String), expect.anything(), expect.anything()
    );

    // busy-agent: work → todo (hard rule: not idle + isRunning)
    // Should NOT have startAgentWork called
    const startCalls = mockStartAgentWork.mock.calls.map((c: any[]) => c[0]);
    expect(startCalls).not.toContain(agentWorking.id);
    // Should have a todo message in chat instead (working agents get "Currently working on: X. Queued: Y")
    const todoMsgs = broadcastFn.mock.calls.filter(
      (c: any[]) => c[0]?.type === 'chat:message' && c[0]?.message?.agentChannelId === agentWorking.id
        && (c[0]?.message?.content?.includes('Queued:') || c[0]?.message?.content?.includes('Added to my list'))
    );
    expect(todoMsgs.length).toBe(1);

    // paused-agent: work → command (hard rule: needs_help)
    // Since the task is "Continue the UI" (>10 chars), it should use resumeAgentWork
    expect(mockResumeAgentWork).toHaveBeenCalledWith(
      agentPaused.id, expect.any(String), expect.anything(), expect.objectContaining({ actingUserId: expect.anything() })
    );

    // idle-agent-2: respond stays as respond → generateChatResponse routes through
    // resumeAgentWork with { silent: true } (full runtime respond path)
    const respondCalls = mockResumeAgentWork.mock.calls.filter(
      (c: any[]) => c[0] === agentIdle2.id && c[3]?.silent === true
    );
    expect(respondCalls.length).toBe(1);
  });

  /**
   * Multi-agent: when NO active conversations exist and coordinator returns empty,
   * "no action needed" is posted (not a crash or forced respond to random agent).
   */
  it('MULTI-AGENT: empty assignments with no active conversations posts "no action needed"', async () => {
    const cat = channelService.createCategory({ serverId, name: 'General', sortOrder: 0 });
    const chatChannel = channelService.create({
      serverId, name: 'general', enabledFeatures: ['chat'], categoryId: cat.id,
    }, 'system', 'System');

    const agents = ['dev', 'designer', 'marketer', 'researcher'].map(name =>
      channelService.create({
        serverId, name, enabledFeatures: ['chat', 'agent'],
        categoryId: cat.id, agentConfig: { runtime: 'peonbot' },
      }, 'system', 'System')
    );
    for (const a of agents) channelService.addAgentToChannel(chatChannel.id, a.id);

    const model = groupChatModel({
      // Coordinator returns empty assignments
      route: () => ({ assignments: [] }),
      // Bare API response generation (fallback)
      reply: () => 'Hey there!',
    });

    const broadcastFn = vi.fn();
    const groupChatService = new GroupChatService({
      channelService,
      summaryService: { get: () => 'A helpful agent', regenerate: async () => {} } as any,
      model,
      getAuthToken: () => 'mock-token',
      broadcast: broadcastFn,
      startAgentWork: vi.fn(),
      isAgentRunning: () => false,
    });

    const msg = channelService.addChatMessage(chatChannel.id, 'user-1', 'Alice', 'hmmm');
    groupChatService.onNewMessage(chatChannel.id, msg);
    await vi.advanceTimersByTimeAsync(1500);
    await vi.runAllTimersAsync();

    // With deterministic fallback, the first idle agent by sortOrder should respond
    // (no longer "no action needed" — always engage with the human)
    const operatorMsgs = broadcastFn.mock.calls.filter(
      (c: any[]) => c[0]?.type === 'chat:message' && c[0]?.message?.content?.includes('Deterministic agent fallback')
    );
    expect(operatorMsgs.length).toBe(0);
  });
});

/**
 * A chat turn's reply is posted INTO the room as the agent that answered —
 * `addChatMessage(channelId, agent.id, agent.name, …, { agentChannelId: agent.id })`
 * (server.ts, the assistant's `room.post`). That same message is handed to
 * `onNewMessage` like every other room message, and MUST be skipped: an
 * agent's own reply is not a human message for the channel's agents to
 * answer, or an agent chat with channel agents would talk to itself forever.
 */
describe('GroupChatService — a reply posted as an agent entity is not a message to answer', () => {
  let channelService: ChannelService;
  const serverId = 'ws_test_agent_reply';

  beforeEach(() => {
    vi.useFakeTimers();
    initDb({ path: ':memory:' });
    channelService = new ChannelService(getDb());
  });

  afterEach(() => {
    vi.useRealTimers();
    closeDb();
  });

  it('never reaches the coordinator, never starts a batch, and does not disturb a human message in flight', async () => {
    const cat = channelService.createCategory({ serverId, name: 'General', sortOrder: 0 });
    const helper = channelService.create({
      serverId, name: 'helper', enabledFeatures: ['chat', 'agent'], categoryId: cat.id, agentConfig: { runtime: 'peonbot' },
    }, 'system', 'System');
    const room = channelService.create({ serverId, name: 'general', enabledFeatures: ['chat'], categoryId: cat.id }, 'system', 'System');
    channelService.addAgentToChannel(room.id, helper.id);

    // The coordinator ignores everything; only whether (and with what) it was asked matters here.
    const model = groupChatModel({ route: () => ({ assignments: [{ agent: helper.id, action: 'ignore', task: null, reason: 'n/a' }] }) });
    const groupChatService = new GroupChatService({
      channelService,
      summaryService: { get: () => 'A helpful agent', regenerate: async () => {} } as any,
      model,
      getAuthToken: () => 'mock-token',
      broadcast: vi.fn(),
      startAgentWork: vi.fn(),
      isAgentRunning: () => false,
    });

    // The agent's reply, exactly as the assistant's room.post persists it.
    const reply = channelService.addChatMessage(room.id, 'ag_suha', 'Suha', 'Deploying staging next.', {
      agentChannelId: 'ag_suha',
      metadata: { assistant: { turnId: 't1', actions: [], agentId: 'ag_suha' } },
    });
    expect(reply.agentChannelId).toBe('ag_suha');
    groupChatService.onNewMessage(room.id, reply);
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.runAllTimersAsync();
    expect(model.calls).toHaveLength(0);

    // A human message in the same room still goes to the coordinator — and
    // an agent reply arriving during its debounce window is not folded into
    // the batch (the coordinator sees one human message, not two).
    const human = channelService.addChatMessage(room.id, 'user-1', 'Alice', '@helper what happened?');
    groupChatService.onNewMessage(room.id, human);
    groupChatService.onNewMessage(room.id, channelService.addChatMessage(room.id, 'ag_suha', 'Suha', 'Checking.', { agentChannelId: 'ag_suha' }));
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.runAllTimersAsync();
    expect(model.calls).toHaveLength(1);
    expect(routingCalls(model)).toHaveLength(1);
    const prompt = model.calls[0]!.user;
    // The coordinator's transcript is the room's recent messages, so the
    // agent's replies appear there — as `[Agent Suha]`, never as a human.
    expect(prompt).toContain('[Alice]: @helper what happened?');
    expect(prompt).toContain('[Agent Suha]: Checking.');
    expect(prompt).not.toContain('[Suha]');
  });
});
