import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, getDb, closeDb } from '../db/index.js';
import { agentEntities, jobs, workflowRuns, workflowRunEvents } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import { WorkflowEventBus } from './eventBus.js';
import { WorkflowRunEventsStore } from './runEventsStore.js';

function seedRun(runId: string, jobId: string) {
  const db = getDb();
  const now = Date.now();
  const agentId = ids.agentEntity();
  db.insert(agentEntities).values({ id: agentId, serverId: 'srv_t', name: 'A', createdAt: now, updatedAt: now }).run();
  db.insert(jobs).values({ id: jobId, serverId: 'srv_t', projectId: 'p', agentId, createdAt: now, updatedAt: now }).run();
  db.insert(workflowRuns).values({
    id: runId, jobId, agentId,
    definitionSnapshot: '{}', status: 'queued', triggerNodeId: 't', startedAt: now,
  }).run();
}

describe('events flow: bus -> store', () => {
  beforeEach(() => { closeDb(); initDb({ path: ':memory:' }); });
  afterEach(() => { closeDb(); });

  it('every published event is persisted with monotonic seq', () => {
    const bus = new WorkflowEventBus();
    const store = new WorkflowRunEventsStore(getDb());
    bus.subscribe(e => { store.append(e); });

    seedRun('wrun_x', 'j_x');

    bus.publish({
      type: 'workflow.run.started',
      runId: 'wrun_x', jobId: 'j_x', channelId: 'ch_x',
      triggerNodeId: 't1', occurredAt: 1,
    });
    bus.publish({
      type: 'workflow.step.started',
      runId: 'wrun_x', nodeId: 'n1', nodeType: 'terminal', occurredAt: 2,
    });

    const rows = getDb().select().from(workflowRunEvents)
      .where(eq(workflowRunEvents.runId, 'wrun_x'))
      .orderBy(workflowRunEvents.seq).all();

    expect(rows.map(r => r.type)).toEqual(['workflow.run.started', 'workflow.step.started']);
    expect(rows.map(r => r.seq)).toEqual([1, 2]);
  });

  it('preserves cross-run independence (separate seq counters)', () => {
    const bus = new WorkflowEventBus();
    const store = new WorkflowRunEventsStore(getDb());
    bus.subscribe(e => { store.append(e); });

    seedRun('wrun_a', 'j_a');
    seedRun('wrun_b', 'j_b');

    bus.publish({ type: 'workflow.run.started', runId: 'wrun_a', jobId: 'j_a', channelId: 'ch_a', triggerNodeId: 't', occurredAt: 1 });
    bus.publish({ type: 'workflow.run.started', runId: 'wrun_b', jobId: 'j_b', channelId: 'ch_b', triggerNodeId: 't', occurredAt: 1 });
    bus.publish({ type: 'workflow.step.started', runId: 'wrun_a', nodeId: 'n', nodeType: 'terminal', occurredAt: 2 });

    const a = getDb().select().from(workflowRunEvents).where(eq(workflowRunEvents.runId, 'wrun_a')).all();
    const b = getDb().select().from(workflowRunEvents).where(eq(workflowRunEvents.runId, 'wrun_b')).all();

    expect(a.map(r => r.seq).sort((x,y) => x-y)).toEqual([1, 2]);
    expect(b.map(r => r.seq)).toEqual([1]);
  });

  it('payload column round-trips full event JSON', () => {
    const bus = new WorkflowEventBus();
    const store = new WorkflowRunEventsStore(getDb());
    bus.subscribe(e => { store.append(e); });

    seedRun('wrun_p', 'j_p');

    bus.publish({
      type: 'workflow.step.input',
      runId: 'wrun_p', nodeId: 'n', inputRedacted: { token: '[REDACTED]', message: 'hi' },
      occurredAt: 5,
    });

    const row = getDb().select().from(workflowRunEvents).where(eq(workflowRunEvents.runId, 'wrun_p')).all()[0];
    const parsed = JSON.parse(row.payload);
    expect(parsed.type).toBe('workflow.step.input');
    expect(parsed.inputRedacted).toEqual({ token: '[REDACTED]', message: 'hi' });
  });
});
