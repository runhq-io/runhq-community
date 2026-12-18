import { describe, it, expect, beforeEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { initDb, closeDb, getDb } from '../db/index.js';
import { jobs, agentEntities, chatChannels } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { backfillWorkflowChannels, createWorkflowChannel, workflowChannelName } from './channelBackfill.js';

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
});

function seedJob(serverId = 'srv_test'): string {
  const db = getDb();
  const aId = ids.agentEntity();
  const jId = ids.job();
  const now = Date.now();
  db.insert(agentEntities).values({
    id: aId, serverId, name: 'test-agent', sortOrder: 0,
    createdAt: now, updatedAt: now,
  } as any).run();
  db.insert(jobs).values({
    id: jId, agentId: aId, serverId, projectId: 'proj_test',
    status: 'idle',
    createdAt: now, updatedAt: now,
    sortOrder: 0,
  } as any).run();
  return jId;
}

describe('workflowChannelName', () => {
  it('produces a stable name from a jobId', () => {
    expect(workflowChannelName('job_abc')).toBe('wf-job_abc');
  });
});

describe('createWorkflowChannel', () => {
  it('inserts a workflow channel and returns its id', () => {
    const db = getDb();
    const chId = createWorkflowChannel(db, 'job_test', 'srv_test');
    expect(chId).toMatch(/^ch_/);

    const row = db.select().from(chatChannels)
      .where(eq(chatChannels.id, chId)).get();
    expect(row).toBeDefined();
    expect(row!.type).toBe('workflow');
    expect(row!.name).toBe('wf-job_test');
    expect(row!.serverId).toBe('srv_test');
  });
});

describe('backfillWorkflowChannels', () => {
  it('returns 0 when no jobs exist', () => {
    expect(backfillWorkflowChannels(getDb())).toEqual({ added: 0 });
  });

  it('creates one workflow channel per job', () => {
    seedJob();
    seedJob();
    const result = backfillWorkflowChannels(getDb());
    expect(result.added).toBe(2);
    const wfChannels = getDb().select().from(chatChannels).all().filter(c => c.type === 'workflow');
    expect(wfChannels).toHaveLength(2);
  });

  it('is idempotent — running twice produces 0 on second call', () => {
    seedJob();
    expect(backfillWorkflowChannels(getDb()).added).toBe(1);
    expect(backfillWorkflowChannels(getDb()).added).toBe(0);
  });

  it('skips jobs that already have a workflow channel', () => {
    const jId = seedJob();
    const db = getDb();
    // Pre-create the workflow channel
    createWorkflowChannel(db, jId, 'srv_test');
    // Backfill should detect the existing channel and skip it
    expect(backfillWorkflowChannels(db).added).toBe(0);
    // Still only one channel total
    const wfChannels = db.select().from(chatChannels).all().filter(c => c.type === 'workflow');
    expect(wfChannels).toHaveLength(1);
  });

  it('handles multiple servers independently', () => {
    seedJob('srv_a');
    seedJob('srv_b');
    const result = backfillWorkflowChannels(getDb());
    expect(result.added).toBe(2);
    // Both channels should be independently created
    const wfChannels = getDb().select().from(chatChannels).all().filter(c => c.type === 'workflow');
    const serverIds = wfChannels.map(c => c.serverId).sort();
    expect(serverIds).toEqual(['srv_a', 'srv_b']);
  });
});
