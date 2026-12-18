import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { initDb, getDb, closeDb, type DrizzleDb } from '../db/index.js';
import { chatChannels, operatorAgents } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import {
  OperatorAgentService,
  DEFAULT_OPERATOR_MODEL,
  DEFAULT_THINKING_BUDGET_TOKENS,
} from './OperatorAgentService.js';

/**
 * Seed a chat_channels row so operator_agents inserts (which FK-cascade-reference
 * chat_channels.id) can succeed. Mirrors the pattern used in
 * migrations.operator.test.ts: chatChannels.createdAt is a `mode: 'timestamp'`
 * column, so it accepts a Date; operatorAgents.createdAt is a plain integer
 * column, so it accepts ms-since-epoch.
 */
function seedChannel(db: DrizzleDb): { channelId: string; workflowId: string } {
  const channelId = ids.chatChannel();
  const workflowId = ids.workflow();
  const now = new Date();
  db.insert(chatChannels).values({
    id: channelId,
    serverId: 'srv_test',
    type: 'chat',
    name: 'Operator Service Test Channel',
    createdAt: now,
  }).run();
  return { channelId, workflowId };
}

describe('OperatorAgentService', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  it('ensureForChannel: creates row on first call, returns existing on second', () => {
    const db = getDb();
    const svc = new OperatorAgentService({ db, ids });
    const { channelId, workflowId } = seedChannel(db);

    const a = svc.ensureForChannel(channelId, workflowId);
    expect(a.channelId).toBe(channelId);
    expect(a.workflowId).toBe(workflowId);
    expect(a.model).toBe(DEFAULT_OPERATOR_MODEL);
    expect(a.systemPrompt).toBeNull();
    expect(a.thinkingBudget).toBe(DEFAULT_THINKING_BUDGET_TOKENS);

    const b = svc.ensureForChannel(channelId, workflowId);
    expect(b.id).toBe(a.id);
  });

  it('ensureForChannel: idempotent under repeated callers (no duplicate rows)', async () => {
    const db = getDb();
    const svc = new OperatorAgentService({ db, ids });
    const { channelId, workflowId } = seedChannel(db);

    const results = await Promise.all([
      Promise.resolve(svc.ensureForChannel(channelId, workflowId)),
      Promise.resolve(svc.ensureForChannel(channelId, workflowId)),
      Promise.resolve(svc.ensureForChannel(channelId, workflowId)),
    ]);

    expect(new Set(results.map((r) => r.id)).size).toBe(1);

    const rows = db
      .select()
      .from(operatorAgents)
      .where(eq(operatorAgents.channelId, channelId))
      .all();
    expect(rows).toHaveLength(1);
  });

  it('update: patches fields and bumps updatedAt', async () => {
    const db = getDb();
    const svc = new OperatorAgentService({ db, ids });
    const { channelId, workflowId } = seedChannel(db);

    const a = svc.ensureForChannel(channelId, workflowId);
    const before = a.updatedAt;
    await new Promise((r) => setTimeout(r, 5));

    const b = svc.update(a.id, {
      model: 'claude-sonnet-4-6',
      thinkingBudget: 8000,
      systemPrompt: 'You are…',
    });
    expect(b.model).toBe('claude-sonnet-4-6');
    expect(b.thinkingBudget).toBe(8000);
    expect(b.systemPrompt).toBe('You are…');
    expect(b.updatedAt).toBeGreaterThan(before);
  });

  it('update: throws when operatorId unknown', () => {
    const svc = new OperatorAgentService({ db: getDb(), ids });
    expect(() => svc.update('op_does_not_exist', { model: 'x' })).toThrow();
  });

  it('getByChannelId: returns null when no operator', () => {
    const db = getDb();
    const svc = new OperatorAgentService({ db, ids });
    const { channelId } = seedChannel(db);
    expect(svc.getByChannelId(channelId)).toBeNull();
  });

  it('deleteByChannelId: removes row', () => {
    const db = getDb();
    const svc = new OperatorAgentService({ db, ids });
    const { channelId, workflowId } = seedChannel(db);
    svc.ensureForChannel(channelId, workflowId);
    svc.deleteByChannelId(channelId);
    expect(svc.getByChannelId(channelId)).toBeNull();
  });
});
