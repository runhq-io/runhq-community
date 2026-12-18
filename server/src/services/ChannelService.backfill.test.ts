import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ChannelService } from './ChannelService.js';
import { channelAgents, chatChannels } from '../db/schema.js';
import { eq } from 'drizzle-orm';

/**
 * Bug reproduction: agents not showing up in group chat after deploy.
 *
 * Production evidence:
 * - Machine 0e000000000007:
 *   - general channel has features ["chat"] (no "agents" plural)
 *   - assistant channel has features ["chat", "agent"]
 *   - channel_agents table is EMPTY despite backfill running on startup
 *   - Result: "AGENTS -- 0" in right sidebar
 *
 * - Machine 0e000000000006:
 *   - general channel has features ["chat", "agents"]
 *   - assistant and test channels have features ["chat", "agent"]
 *   - channel_agents table has only 1 of 2 expected entries
 *   - Result: test agent missing from general channel
 *
 * Expected: backfillAgentLinks() should link ALL agent channels to ALL chat channels.
 */
describe('ChannelService - Agent backfill bug reproduction', () => {
  let service: ChannelService;
  const serverId = 'ws_test_backfill';

  beforeEach(() => {
    initDb({ path: ':memory:' });
    service = new ChannelService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  it('should backfill agent links when chat channel has ["chat"] features (no "agents" plural)', () => {
    // The regression scenario:
    // - general channel with features ["chat"] only
    // - assistant channel with features ["chat", "agent"]

    // Create chat channel (like production #general with features ["chat"])
    const general = service.create({
      name: 'general',
      serverId,
      enabledFeatures: ['chat'],
    });

    // Create agent channel (like production #assistant with features ["chat", "agent"])
    const assistant = service.create({
      name: 'assistant',
      serverId,
      enabledFeatures: ['chat', 'agent'],
      agentConfig: { runtime: 'peonbot' },
    });

    // Simulate an older server state where channel-agent links were missing.
    const db = getDb();
    db.delete(channelAgents).run();

    // Verify it's empty
    expect(service.getAgentsInChannel(general.id)).toHaveLength(0);

    // Run backfill (this is what server.ts calls on startup)
    const backfillCount = service.backfillAgentLinks();

    // BUG: backfill returns 0 and channel_agents stays empty
    // Expected: backfill should return 1 and link assistant to general
    expect(backfillCount).toBe(1);
    expect(service.getAgentsInChannel(general.id)).toHaveLength(1);
    expect(service.getAgentsInChannel(general.id)[0].id).toBe(assistant.id);
  });

  it('should backfill agent links when chat channel has ["chat", "agents"] features', () => {
    // The regression scenario:
    // - general channel with features ["chat", "agents"]
    // - assistant and test channels with features ["chat", "agent"]

    const general = service.create({
      name: 'general',
      serverId,
      enabledFeatures: ['chat', 'agents'],
    });

    const assistant = service.create({
      name: 'assistant',
      serverId,
      enabledFeatures: ['chat', 'agent'],
      agentConfig: { runtime: 'peonbot' },
    });

    const test = service.create({
      name: 'test',
      serverId,
      enabledFeatures: ['chat', 'agent'],
      agentConfig: { runtime: 'peonbot' },
    });

    // Clear channel_agents to simulate fresh start
    const db = getDb();
    db.delete(channelAgents).run();

    // Run backfill
    const backfillCount = service.backfillAgentLinks();

    // Should link both agent channels to general
    expect(backfillCount).toBe(2);
    const agentsInGeneral = service.getAgentsInChannel(general.id);
    expect(agentsInGeneral).toHaveLength(2);
    const agentIds = agentsInGeneral.map(a => a.id).sort();
    expect(agentIds).toEqual([assistant.id, test.id].sort());
  });

  it('should auto-link agent to chat channel on create', () => {
    const general = service.create({
      name: 'general',
      serverId,
      enabledFeatures: ['chat'],
    });

    service.create({
      name: 'assistant',
      serverId,
      enabledFeatures: ['chat', 'agent'],
      agentConfig: { runtime: 'peonbot' },
    });

    const agents = service.getAgentsInChannel(general.id);
    expect(agents).toHaveLength(1);
    expect(agents[0].name).toBe('assistant');
  });

  it('should backfill when general channel has NULL enabled_features (regression)', () => {
    // The regression scenario:
    // - general channel has enabled_features: NULL
    // - assistant channel has enabled_features: ["chat", "agent"]
    // - channel_agents is empty

    // Create channels using normal API
    const general = service.create({
      name: 'general',
      serverId,
      enabledFeatures: ['chat'],
    });

    const assistant = service.create({
      name: 'assistant',
      serverId,
      enabledFeatures: ['chat', 'agent'],
      agentConfig: { runtime: 'peonbot' },
    });

    // Clear channel_agents to simulate empty state
    const db = getDb();
    db.delete(channelAgents).run();

    // Set general's enabled_features to NULL to match production
    // This simulates a channel created before the enabledFeatures column was added
    db.update(chatChannels).set({ enabledFeatures: null }).where(eq(chatChannels.id, general.id)).run();

    // Verify the channel now has null features
    const rawRow = db.select().from(chatChannels).where(eq(chatChannels.id, general.id)).get() as any;
    expect(rawRow!.enabledFeatures).toBeNull();

    // Run backfill
    const backfillCount = service.backfillAgentLinks();

    // parseFeatures(null) returns ['chat'], so general should still be recognized as a chat channel
    // and assistant should be linked to it
    expect(backfillCount).toBe(1);
    expect(service.getAgentsInChannel(general.id)).toHaveLength(1);
    expect(service.getAgentsInChannel(general.id)[0].id).toBe(assistant.id);
  });

  it('should backfill on server with existing agents table (production pre-migration state)', () => {
    // Simulate pre-migration state where agents table still exists
    // This is the exact production state: agents table exists, channel_agents is empty

    const db = getDb();

    // Create channels
    const general = service.create({
      name: 'general',
      serverId,
      enabledFeatures: ['chat'],
    });

    const assistant = service.create({
      name: 'assistant',
      serverId,
      enabledFeatures: ['chat', 'agent'],
      agentConfig: { runtime: 'peonbot' },
    });

    // Clear channel_agents
    db.delete(channelAgents).run();
    expect(service.getAgentsInChannel(general.id)).toHaveLength(0);

    // Verify backfill works
    const count = service.backfillAgentLinks();
    expect(count).toBe(1);

    const agents = service.getAgentsInChannel(general.id);
    expect(agents).toHaveLength(1);
    expect(agents[0].name).toBe('assistant');
  });
});

describe('ChannelService - auto-link cost', () => {
  let service: ChannelService;
  beforeEach(() => { initDb({ path: ':memory:' }); service = new ChannelService(getDb()); });
  afterEach(() => { closeDb(); });

  it('links a new channel into every counterpart in one statement, not one round trip per pair', () => {
    for (let i = 0; i < 60; i++) service.create({ serverId: 'srv', name: `agent-${i}`, enabledFeatures: ['agent'] });
    for (let i = 0; i < 40; i++) service.create({ serverId: 'srv', name: `chat-${i}`, enabledFeatures: ['chat'] });
    const raw = (getDb() as unknown as { $client: { prepare: (sql: string) => unknown } }).$client;
    const orig = raw.prepare.bind(raw);
    let statements = 0;
    raw.prepare = ((sql: string) => { statements++; return orig(sql); }) as typeof raw.prepare;
    try {
      const agent = service.create({ serverId: 'srv', name: 'agent-new', enabledFeatures: ['agent'] });
      expect(service.getChannelsForAgent(agent.id)).toHaveLength(40);
      const afterAgent = statements;
      statements = 0;
      const chat = service.create({ serverId: 'srv', name: 'chat-new', enabledFeatures: ['chat'] });
      expect(service.getAgentsInChannel(chat.id)).toHaveLength(61);
      // Creating the channel itself is a handful of statements; linking must not add one per pair.
      expect(afterAgent).toBeLessThan(15);
      expect(statements).toBeLessThan(15);
    } finally {
      raw.prepare = orig;
    }
    // …and re-running the link is still idempotent (the backfill relies on that).
    expect(service.backfillAgentLinks()).toBe(0);
  });
});
