import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, getDb, closeDb } from '../db/index.js';
import { agentEntities, jobs, workflowRuns, workflowRunEvents } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import { WorkflowRunEventsStore } from './runEventsStore.js';
import type { WorkflowEvent } from '@runhq/server-protocol';

function seedRun(runId: string, jobId: string, channelId: string) {
  const db = getDb();
  const now = Date.now();
  const agentId = ids.agentEntity();
  db.insert(agentEntities).values({ id: agentId, serverId: 'srv_t', name: 'A', createdAt: now, updatedAt: now }).run();
  db.insert(jobs).values({ id: jobId, serverId: 'srv_t', projectId: 'p', agentId, createdAt: now, updatedAt: now }).run();
  db.insert(workflowRuns).values({
    id: runId, jobId, agentId,
    definitionSnapshot: '{}', status: 'queued', triggerNodeId: 't', startedAt: now,
  }).run();
  return { agentId, channelId };
}

const baseEvent = (runId: string, jobId: string, channelId: string, occurredAt = 1): WorkflowEvent => ({
  type: 'workflow.run.started',
  runId,
  jobId,
  channelId,
  triggerNodeId: 't1',
  occurredAt,
});

describe('WorkflowRunEventsStore', () => {
  beforeEach(() => { closeDb(); initDb({ path: ':memory:' }); });
  afterEach(() => { closeDb(); });

  it('append assigns monotonic seq starting from 1 per run', () => {
    seedRun('wrun_a', 'j_a', 'ch_a');
    const store = new WorkflowRunEventsStore(getDb());
    store.append(baseEvent('wrun_a', 'j_a', 'ch_a', 10));
    store.append(baseEvent('wrun_a', 'j_a', 'ch_a', 20));
    store.append(baseEvent('wrun_a', 'j_a', 'ch_a', 30));
    const rows = getDb().select().from(workflowRunEvents).where(eq(workflowRunEvents.runId, 'wrun_a')).all();
    expect(rows.map(r => r.seq).sort((a, b) => a - b)).toEqual([1, 2, 3]);
  });

  it('append maintains separate seq counters per run', () => {
    seedRun('wrun_a', 'j_a', 'ch_a');
    seedRun('wrun_b', 'j_b', 'ch_b');
    const store = new WorkflowRunEventsStore(getDb());
    store.append(baseEvent('wrun_a', 'j_a', 'ch_a'));
    store.append(baseEvent('wrun_b', 'j_b', 'ch_b'));
    store.append(baseEvent('wrun_a', 'j_a', 'ch_a'));
    const a = getDb().select().from(workflowRunEvents).where(eq(workflowRunEvents.runId, 'wrun_a')).all();
    const b = getDb().select().from(workflowRunEvents).where(eq(workflowRunEvents.runId, 'wrun_b')).all();
    expect(a.map(r => r.seq).sort((x, y) => x - y)).toEqual([1, 2]);
    expect(b.map(r => r.seq)).toEqual([1]);
  });

  it('persists payload as JSON, masking is the caller responsibility', () => {
    seedRun('wrun_a', 'j_a', 'ch_a');
    const store = new WorkflowRunEventsStore(getDb());
    const event: WorkflowEvent = {
      type: 'workflow.step.input',
      runId: 'wrun_a', nodeId: 'n1',
      inputRedacted: { token: '[REDACTED]' },
      occurredAt: 1,
    };
    store.append(event);
    const row = getDb().select().from(workflowRunEvents).where(eq(workflowRunEvents.runId, 'wrun_a')).all()[0];
    expect(row.payload).toContain('inputRedacted');
    // Field name 'inputRedacted' documents the contract: caller masks before publish.
  });

  it('readAfterSeq returns events ordered by seq, gap-free, respecting limit', () => {
    seedRun('wrun_a', 'j_a', 'ch_a');
    const store = new WorkflowRunEventsStore(getDb());
    for (let i = 0; i < 5; i++) {
      store.append(baseEvent('wrun_a', 'j_a', 'ch_a', i + 100));
    }
    const tail = store.readAfterSeq('wrun_a', 2, 10);
    expect(tail.map(e => e.seq)).toEqual([3, 4, 5]);

    const limited = store.readAfterSeq('wrun_a', 0, 2);
    expect(limited.map(e => e.seq)).toEqual([1, 2]);
  });

  it('readAfterSeq returns empty array for unknown run', () => {
    const store = new WorkflowRunEventsStore(getDb());
    expect(store.readAfterSeq('wrun_does_not_exist', 0, 10)).toEqual([]);
  });

  it('readTail returns the most recent N events ordered by seq descending', () => {
    seedRun('wrun_t', 'j_t', 'ch_t');
    const store = new WorkflowRunEventsStore(getDb());
    for (let i = 0; i < 10; i++) {
      store.append({
        type: 'workflow.step.started',
        runId: 'wrun_t', nodeId: `n${i}`, nodeType: 'terminal',
        occurredAt: 100 + i,
      });
    }
    const tail = store.readTail('wrun_t', 3);
    expect(tail.map(e => e.seq)).toEqual([10, 9, 8]);
  });

  it('readTail returns empty for unknown runId', () => {
    const store = new WorkflowRunEventsStore(getDb());
    expect(store.readTail('wrun_unknown', 5)).toEqual([]);
  });

  it('list paginates events forward by seq with offset+limit', () => {
    seedRun('wrun_pg', 'j_pg', 'ch_pg');
    const store = new WorkflowRunEventsStore(getDb());
    for (let i = 0; i < 5; i++) {
      store.append(baseEvent('wrun_pg', 'j_pg', 'ch_pg', i + 100));
    }
    const page1 = store.list({ runId: 'wrun_pg', limit: 2, offset: 0 });
    const page2 = store.list({ runId: 'wrun_pg', limit: 2, offset: 2 });
    const page3 = store.list({ runId: 'wrun_pg', limit: 2, offset: 4 });
    expect(page1.map(e => e.seq)).toEqual([1, 2]);
    expect(page2.map(e => e.seq)).toEqual([3, 4]);
    expect(page3.map(e => e.seq)).toEqual([5]);
  });

  it('count returns the number of events for a run', () => {
    seedRun('wrun_c', 'j_c', 'ch_c');
    const store = new WorkflowRunEventsStore(getDb());
    expect(store.count('wrun_c')).toBe(0);
    store.append(baseEvent('wrun_c', 'j_c', 'ch_c'));
    store.append(baseEvent('wrun_c', 'j_c', 'ch_c'));
    expect(store.count('wrun_c')).toBe(2);
    expect(store.count('wrun_unknown')).toBe(0);
  });

  it('listByNode returns only events whose nodeId matches, ordered by seq ASC', () => {
    seedRun('wrun_nb', 'j_nb', 'ch_nb');
    const store = new WorkflowRunEventsStore(getDb());
    // Mix of node-scoped and run-level events
    store.append({ type: 'workflow.run.started', runId: 'wrun_nb', jobId: 'j_nb', channelId: 'ch_nb', triggerNodeId: 't', occurredAt: 1 } as unknown as WorkflowEvent);
    store.append({ type: 'workflow.step.started', runId: 'wrun_nb', nodeId: 'n_target', nodeType: 'terminal', occurredAt: 2 } as unknown as WorkflowEvent);
    store.append({ type: 'workflow.step.started', runId: 'wrun_nb', nodeId: 'n_other', nodeType: 'terminal', occurredAt: 3 } as unknown as WorkflowEvent);
    store.append({ type: 'workflow.step.completed', runId: 'wrun_nb', nodeId: 'n_target', occurredAt: 4 } as unknown as WorkflowEvent);
    const got = store.listByNode('wrun_nb', 'n_target');
    expect(got.map(e => e.type)).toEqual(['workflow.step.started', 'workflow.step.completed']);
    expect(got.map(e => e.nodeId)).toEqual(['n_target', 'n_target']);
    // Verify ASC by seq
    for (let i = 1; i < got.length; i++) {
      expect(got[i].seq).toBeGreaterThan(got[i - 1].seq);
    }
  });

  it('listByNode returns empty for unknown nodeId or unknown runId', () => {
    seedRun('wrun_e', 'j_e', 'ch_e');
    const store = new WorkflowRunEventsStore(getDb());
    store.append(baseEvent('wrun_e', 'j_e', 'ch_e'));
    expect(store.listByNode('wrun_e', 'nope')).toEqual([]);
    expect(store.listByNode('wrun_unknown', 'n')).toEqual([]);
  });

  it('deleteEventsOfCompletedRunsOlderThan removes events from terminal-state runs only', () => {
    const db = getDb();
    seedRun('wrun_old', 'j_o', 'ch_o');
    seedRun('wrun_new', 'j_n', 'ch_n');
    db.update(workflowRuns).set({ status: 'completed', endedAt: 0 }).where(eq(workflowRuns.id, 'wrun_old')).run();
    // wrun_new stays queued/in-flight

    const store = new WorkflowRunEventsStore(db);
    store.append(baseEvent('wrun_old', 'j_o', 'ch_o'));
    store.append(baseEvent('wrun_new', 'j_n', 'ch_n'));

    const deleted = store.deleteEventsOfCompletedRunsOlderThan(Date.now() + 1000); // future cutoff matches all
    expect(deleted).toBeGreaterThanOrEqual(1);
    expect(getDb().select().from(workflowRunEvents).where(eq(workflowRunEvents.runId, 'wrun_old')).all()).toHaveLength(0);
    expect(getDb().select().from(workflowRunEvents).where(eq(workflowRunEvents.runId, 'wrun_new')).all().length).toBeGreaterThan(0);
  });
});
