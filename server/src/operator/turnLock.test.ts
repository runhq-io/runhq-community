import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { initDb, getDb, closeDb } from '../db/index.js';
import { chatChannels, operatorAgents, operatorTurns } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { claimTurnLock, releaseTurnLock, TurnLockBusyError } from './turnLock.js';

/**
 * Seed two chat_channels + one operator_agents row each. Mirrors the pattern in
 * OperatorAgentService.test.ts: chatChannels.createdAt is a `mode: 'timestamp'`
 * column (Date), while operatorAgents.createdAt is plain ms-since-epoch.
 */
function seed(): {
  channelId: string;
  channelB: string;
  operatorId: string;
  operatorB: string;
} {
  const db = getDb();
  const now = new Date();
  const channelA = ids.chatChannel();
  const channelB = ids.chatChannel();
  const operatorA = ids.operatorAgent();
  const operatorB = ids.operatorAgent();
  for (const channelId of [channelA, channelB]) {
    db.insert(chatChannels).values({
      id: channelId,
      serverId: 'srv_test',
      type: 'chat',
      name: 'Turn Lock Test Channel',
      createdAt: now,
    }).run();
  }
  const ts = Date.now();
  db.insert(operatorAgents).values([
    {
      id: operatorA,
      channelId: channelA,
      workflowId: ids.workflow(),
      model: 'claude-opus-4-7',
      thinkingBudget: 4096,
      createdAt: ts,
      updatedAt: ts,
    },
    {
      id: operatorB,
      channelId: channelB,
      workflowId: ids.workflow(),
      model: 'claude-opus-4-7',
      thinkingBudget: 4096,
      createdAt: ts,
      updatedAt: ts,
    },
  ]).run();
  return { channelId: channelA, channelB, operatorId: operatorA, operatorB };
}

describe('turnLock', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  it('claimTurnLock succeeds when no running turn on channel', () => {
    const { channelId, operatorId } = seed();
    const turnId = ids.operatorTurn();
    const row = claimTurnLock({
      db: getDb(),
      operatorId,
      channelId,
      userMessageId: ids.msg(),
      turnId,
      startedAt: Date.now(),
    });
    expect(row.id).toBe(turnId);
    expect(row.status).toBe('running');
    expect(row.phase).toBe('understand');
    expect(row.channelId).toBe(channelId);
    expect(row.operatorId).toBe(operatorId);
  });

  it('claimTurnLock throws TurnLockBusyError when another running turn exists', () => {
    const { channelId, operatorId } = seed();
    claimTurnLock({
      db: getDb(),
      operatorId,
      channelId,
      userMessageId: ids.msg(),
      turnId: ids.operatorTurn(),
      startedAt: Date.now(),
    });
    try {
      claimTurnLock({
        db: getDb(),
        operatorId,
        channelId,
        userMessageId: ids.msg(),
        turnId: ids.operatorTurn(),
        startedAt: Date.now(),
      });
      throw new Error('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(TurnLockBusyError);
      expect((err as TurnLockBusyError).channelId).toBe(channelId);
    }
  });

  it('claimTurnLock succeeds after the previous turn is released as completed', () => {
    const { channelId, operatorId } = seed();
    const first = claimTurnLock({
      db: getDb(),
      operatorId,
      channelId,
      userMessageId: ids.msg(),
      turnId: ids.operatorTurn(),
      startedAt: Date.now(),
    });
    releaseTurnLock(getDb(), first.id, 'completed', { endedAt: Date.now() + 1 });
    const second = claimTurnLock({
      db: getDb(),
      operatorId,
      channelId,
      userMessageId: ids.msg(),
      turnId: ids.operatorTurn(),
      startedAt: Date.now() + 2,
    });
    expect(second.status).toBe('running');
  });

  it('releaseTurnLock transitions to completed and persists token/timing patch', () => {
    const { channelId, operatorId } = seed();
    const turn = claimTurnLock({
      db: getDb(),
      operatorId,
      channelId,
      userMessageId: ids.msg(),
      turnId: ids.operatorTurn(),
      startedAt: Date.now(),
    });
    releaseTurnLock(getDb(), turn.id, 'completed', {
      endedAt: Date.now() + 100,
      tokensIn: 50,
      tokensOut: 100,
    });
    const row = getDb()
      .select()
      .from(operatorTurns)
      .where(eq(operatorTurns.id, turn.id))
      .all()[0];
    expect(row.status).toBe('completed');
    expect(row.endedAt).not.toBeNull();
    expect(row.endedAt!).toBeGreaterThan(row.startedAt);
    expect(row.tokensIn).toBe(50);
    expect(row.tokensOut).toBe(100);
  });

  it('claimTurnLock succeeds on a different channel even when first channel busy', () => {
    const { channelId, channelB, operatorId, operatorB } = seed();
    claimTurnLock({
      db: getDb(),
      operatorId,
      channelId,
      userMessageId: ids.msg(),
      turnId: ids.operatorTurn(),
      startedAt: Date.now(),
    });
    const second = claimTurnLock({
      db: getDb(),
      operatorId: operatorB,
      channelId: channelB,
      userMessageId: ids.msg(),
      turnId: ids.operatorTurn(),
      startedAt: Date.now(),
    });
    expect(second.status).toBe('running');
    expect(second.channelId).toBe(channelB);
  });
});
