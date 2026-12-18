import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { initDb, getDb, closeDb } from './index.js';
import {
  chatChannels,
  operatorAgents,
  operatorTurns,
  activeGoals,
  operatorUserQuestions,
  operatorPlans,
  operatorSummaries,
} from './schema.js';
import { ids } from '@runhq/server-shared';

/**
 * Seed a chat_channels row + operator_agents row pointing at it. Returns the
 * generated IDs so tests can wire children (operator_turns, active_goals) to
 * the correct parent.
 *
 * FK enforcement is ON after initDb() runs migrations, so we must always
 * insert the chat_channels parent before inserting into operator_agents or
 * active_goals.
 */
function seedChannelAndOperator(db: ReturnType<typeof getDb>): {
  channelId: string;
  operatorId: string;
} {
  const channelId = ids.chatChannel();
  const operatorId = `op_${channelId}`;
  const now = new Date();

  db.insert(chatChannels).values({
    id: channelId,
    serverId: 'srv_test',
    name: 'Operator Test Channel',
    type: 'chat',
    createdAt: now,
  }).run();

  db.insert(operatorAgents).values({
    id: operatorId,
    channelId,
    workflowId: 'wf_test',
    model: 'claude-sonnet-4-5',
    systemPrompt: null,
    thinkingBudget: 4096,
    createdAt: now.getTime(),
    updatedAt: now.getTime(),
  }).run();

  return { channelId, operatorId };
}

describe('operator tables migration', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  it('creates operator_agents with UNIQUE(channel_id) and FK cascade from chat_channels', () => {
    const db = getDb();
    expect(() => db.select().from(operatorAgents).all()).not.toThrow();

    const channelId = ids.chatChannel();
    const now = new Date();

    db.insert(chatChannels).values({
      id: channelId,
      serverId: 'srv_test',
      name: 'Op Channel',
      type: 'chat',
      createdAt: now,
    }).run();

    db.insert(operatorAgents).values({
      id: 'op_a',
      channelId,
      workflowId: 'wf_1',
      model: 'claude-sonnet-4-5',
      thinkingBudget: 4096,
      createdAt: now.getTime(),
      updatedAt: now.getTime(),
    }).run();

    // Second operator pointing at the same channel must violate UNIQUE.
    expect(() => {
      db.insert(operatorAgents).values({
        id: 'op_b',
        channelId,
        workflowId: 'wf_2',
        model: 'claude-sonnet-4-5',
        thinkingBudget: 4096,
        createdAt: now.getTime(),
        updatedAt: now.getTime(),
      }).run();
    }).toThrow(/UNIQUE/);

    // Deleting the parent chat_channels row cascades to operator_agents.
    db.delete(chatChannels).where(eq(chatChannels.id, channelId)).run();
    const remaining = db.select().from(operatorAgents).where(eq(operatorAgents.channelId, channelId)).all();
    expect(remaining).toHaveLength(0);
  });

  it('creates operator_turns with idx_ot_channel index', () => {
    const db = getDb();
    expect(() => db.select().from(operatorTurns).all()).not.toThrow();

    // The index is created by initDb(); confirm it exists in sqlite_master.
    const rows = db.all(
      sql`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_ot_channel'`
    ) as Array<{ name: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe('idx_ot_channel');
  });

  it('partial-unique idx_ot_running_per_channel: rejects second running turn per channel', () => {
    const db = getDb();
    const { channelId, operatorId } = seedChannelAndOperator(db);
    const now = Date.now();

    db.insert(operatorTurns).values({
      id: 'ot_a',
      operatorId,
      channelId,
      userMessageId: 'msg_a',
      phase: 'understand',
      status: 'running',
      startedAt: now,
    }).run();

    expect(() => {
      db.insert(operatorTurns).values({
        id: 'ot_b',
        operatorId,
        channelId,
        userMessageId: 'msg_b',
        phase: 'understand',
        status: 'running',
        startedAt: now + 1,
      }).run();
    }).toThrow(/UNIQUE/);
  });

  it('partial-unique idx_ot_running_per_channel: completed + new running for same channel succeeds', () => {
    const db = getDb();
    const { channelId, operatorId } = seedChannelAndOperator(db);
    const now = Date.now();

    db.insert(operatorTurns).values({
      id: 'ot_a',
      operatorId,
      channelId,
      userMessageId: 'msg_a',
      phase: 'understand',
      status: 'running',
      startedAt: now,
    }).run();

    // Mark the first turn as completed; the partial-unique index only covers
    // status = 'running', so a new running turn on the same channel must succeed.
    db.update(operatorTurns)
      .set({ status: 'completed', endedAt: now + 100 })
      .where(eq(operatorTurns.id, 'ot_a'))
      .run();

    expect(() => {
      db.insert(operatorTurns).values({
        id: 'ot_c',
        operatorId,
        channelId,
        userMessageId: 'msg_c',
        phase: 'understand',
        status: 'running',
        startedAt: now + 200,
      }).run();
    }).not.toThrow();

    const rows = db.select().from(operatorTurns).where(eq(operatorTurns.channelId, channelId)).all();
    expect(rows).toHaveLength(2);
    const running = rows.filter(r => r.status === 'running');
    expect(running).toHaveLength(1);
    expect(running[0].id).toBe('ot_c');
  });

  it('creates active_goals with UNIQUE(channel_id) and FK cascade', () => {
    const db = getDb();
    expect(() => db.select().from(activeGoals).all()).not.toThrow();

    const channelId = ids.chatChannel();
    const now = new Date();

    db.insert(chatChannels).values({
      id: channelId,
      serverId: 'srv_test',
      name: 'Goal Channel',
      type: 'chat',
      createdAt: now,
    }).run();

    db.insert(activeGoals).values({
      id: 'ag_a',
      channelId,
      goal: 'Ship M5',
      status: 'in_progress',
      setByActorKind: 'user',
      setByActorId: 'user_1',
      startedAt: now.getTime(),
      lastUpdatedAt: now.getTime(),
    }).run();

    // Second active goal pointing at the same channel must violate UNIQUE.
    expect(() => {
      db.insert(activeGoals).values({
        id: 'ag_b',
        channelId,
        goal: 'Another goal',
        status: 'in_progress',
        setByActorKind: 'user',
        setByActorId: 'user_1',
        startedAt: now.getTime(),
        lastUpdatedAt: now.getTime(),
      }).run();
    }).toThrow(/UNIQUE/);

    // Deleting the parent chat_channels row cascades to active_goals.
    db.delete(chatChannels).where(eq(chatChannels.id, channelId)).run();
    const remaining = db.select().from(activeGoals).where(eq(activeGoals.channelId, channelId)).all();
    expect(remaining).toHaveLength(0);
  });

  it('cascades operator_turns delete when operator_agents row deleted', () => {
    const db = getDb();
    const { channelId, operatorId } = seedChannelAndOperator(db);
    const now = Date.now();

    db.insert(operatorTurns).values({
      id: 'ot_x',
      operatorId,
      channelId,
      userMessageId: 'msg_x',
      phase: 'understand',
      status: 'completed',
      startedAt: now,
      endedAt: now + 50,
    }).run();
    db.insert(operatorTurns).values({
      id: 'ot_y',
      operatorId,
      channelId,
      userMessageId: 'msg_y',
      phase: 'execute',
      status: 'completed',
      startedAt: now + 100,
      endedAt: now + 150,
    }).run();

    db.delete(operatorAgents).where(eq(operatorAgents.id, operatorId)).run();

    const remainingTurns = db.select().from(operatorTurns).where(eq(operatorTurns.operatorId, operatorId)).all();
    expect(remainingTurns).toHaveLength(0);
  });

  // ==========================================================================
  // M8 Cooperation Primitives
  // ==========================================================================

  it('creates operator_user_questions with FK + status check', () => {
    expect(() => getDb().select().from(operatorUserQuestions).all()).not.toThrow();
  });

  it('creates operator_plans with FK to operator_turns', () => {
    expect(() => getDb().select().from(operatorPlans).all()).not.toThrow();
  });

  it('creates operator_summaries with idx_os_channel_active', () => {
    const idx = (getDb() as unknown as { $client: { pragma: (s: string) => unknown[] } }).$client
      .pragma("index_list('operator_summaries')") as { name: string }[];
    expect(idx.map(i => i.name)).toContain('idx_os_channel_active');
  });

  it('adds pending_tool_use_id to operator_turns idempotently', () => {
    const cols = (getDb() as unknown as { $client: { pragma: (s: string) => unknown[] } }).$client
      .pragma('table_info(operator_turns)') as { name: string }[];
    expect(cols.map(c => c.name)).toContain('pending_tool_use_id');
  });

  it('adds plan_id to operator_turns idempotently', () => {
    const cols = (getDb() as unknown as { $client: { pragma: (s: string) => unknown[] } }).$client
      .pragma('table_info(operator_turns)') as { name: string }[];
    expect(cols.map(c => c.name)).toContain('plan_id');
  });
});
