import { describe, it, expect, beforeEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { workflowRuns, workflowRunSteps, workflowRunEvents } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import {
  sweepOldRuns,
  DEFAULT_RETENTION_DAYS,
  RUN_EVENT_RETENTION_DAYS,
} from './retentionSweep.js';
import { WorkflowRunEventsStore } from './runEventsStore.js';
import type { WorkflowEvent } from '@runhq/server-protocol';

const DAY_MS = 24 * 60 * 60 * 1000;

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
});

function makeStore(): WorkflowRunEventsStore {
  return new WorkflowRunEventsStore(getDb());
}

function insertRun(
  startedAt: number,
  opts: { status?: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'; endedAt?: number | null } = {},
): string {
  const db = getDb();
  const id = ids.workflowRun();
  const status = opts.status ?? 'completed';
  const endedAt = opts.endedAt === undefined ? startedAt + 1000 : opts.endedAt;
  db.insert(workflowRuns).values({
    id,
    jobId: 'j', agentId: 'a',
    definitionSnapshot: '{}',
    status,
    triggerNodeId: 't',
    triggerInput: null,
    ctx: '{}', resources: '[]',
    startedAt,
    endedAt,
  }).run();
  return id;
}

function insertStep(runId: string): string {
  const db = getDb();
  const id = ids.workflowRunStep();
  db.insert(workflowRunSteps).values({
    id, runId, nodeId: 'n', nodeType: 'terminal', status: 'completed',
    startedAt: Date.now(), endedAt: Date.now(),
  }).run();
  return id;
}

function appendEvent(
  store: WorkflowRunEventsStore,
  runId: string,
  occurredAt: number,
): void {
  const event: WorkflowEvent = {
    type: 'workflow.run.started',
    runId,
    jobId: 'j',
    channelId: 'ch',
    triggerNodeId: 't',
    occurredAt,
  };
  store.append(event);
}

describe('sweepOldRuns', () => {
  it('exposes DEFAULT_RETENTION_DAYS = 30', () => {
    expect(DEFAULT_RETENTION_DAYS).toBe(30);
  });

  it('exposes RUN_EVENT_RETENTION_DAYS = 30', () => {
    expect(RUN_EVENT_RETENTION_DAYS).toBe(30);
  });

  it('returns zero counts when no runs exist', () => {
    expect(sweepOldRuns(getDb(), makeStore())).toEqual({ deleted: 0, eventsDeleted: 0 });
  });

  it('deletes runs older than retention window', () => {
    const old = insertRun(Date.now() - 31 * DAY_MS);
    const recent = insertRun(Date.now() - 1 * DAY_MS);

    const r = sweepOldRuns(getDb(), makeStore(), 30);
    expect(r.deleted).toBe(1);

    const remaining = getDb().select().from(workflowRuns).all().map(r => r.id);
    expect(remaining).toEqual([recent]);
    expect(remaining).not.toContain(old);
  });

  it('cascades to workflow_run_steps via FK', () => {
    const old = insertRun(Date.now() - 31 * DAY_MS);
    insertStep(old);
    expect(getDb().select().from(workflowRunSteps).all()).toHaveLength(1);

    sweepOldRuns(getDb(), makeStore(), 30);

    expect(getDb().select().from(workflowRunSteps).all()).toHaveLength(0);
  });

  it('keeps recent runs when called with custom retentionDays', () => {
    insertRun(Date.now() - 5 * DAY_MS);
    insertRun(Date.now() - 8 * DAY_MS);

    const r = sweepOldRuns(getDb(), makeStore(), 7);
    expect(r.deleted).toBe(1);
    expect(getDb().select().from(workflowRuns).all()).toHaveLength(1);
  });

  it('rejects retentionDays <= 0', () => {
    expect(() => sweepOldRuns(getDb(), makeStore(), 0)).toThrow();
    expect(() => sweepOldRuns(getDb(), makeStore(), -1)).toThrow();
  });

  it('rejects runEventRetentionDays <= 0', () => {
    expect(() => sweepOldRuns(getDb(), makeStore(), 30, 0)).toThrow();
    expect(() => sweepOldRuns(getDb(), makeStore(), 30, -1)).toThrow();
  });

  it('deletes events of terminal-state runs older than RUN_EVENT_RETENTION_DAYS but keeps in-flight run events', () => {
    const now = Date.now();
    const store = makeStore();

    // Old completed run: started 32 days ago, ended 31 days ago. Events
    // belong to a terminal-state run beyond the event-retention window.
    // The parent run's `startedAt` is also outside the runs-retention window
    // (30 days), so the runs-pass would also delete it via cascade. To
    // isolate the events-only pass we use a SHORTER run retention so the run
    // row survives — that lets us assert the events sweep deleted events
    // without the runs sweep doing it for us.
    const oldRunId = insertRun(now - 32 * DAY_MS, {
      status: 'completed',
      endedAt: now - 31 * DAY_MS,
    });
    appendEvent(store, oldRunId, now - 31 * DAY_MS);
    appendEvent(store, oldRunId, now - 31 * DAY_MS + 1);

    // In-flight run: started 1 day ago, still running, never ended.
    const liveRunId = insertRun(now - 1 * DAY_MS, { status: 'running', endedAt: null });
    appendEvent(store, liveRunId, now - 1 * DAY_MS);

    // Sanity: 3 events in DB before sweep.
    expect(getDb().select().from(workflowRunEvents).all()).toHaveLength(3);

    // Sweep with run retention = 365 days (so the run row isn't deleted by
    // the runs-pass) but event retention = 30 days. Only the events for the
    // old terminal-state run should disappear.
    const r = sweepOldRuns(getDb(), store, 365, 30);

    expect(r.deleted).toBe(0);
    expect(r.eventsDeleted).toBe(2);

    // Old run's events: gone.
    expect(
      getDb().select().from(workflowRunEvents).where(eq(workflowRunEvents.runId, oldRunId)).all(),
    ).toHaveLength(0);

    // In-flight run's events: still there.
    expect(
      getDb().select().from(workflowRunEvents).where(eq(workflowRunEvents.runId, liveRunId)).all(),
    ).toHaveLength(1);

    // Both run rows still present (runs sweep didn't fire).
    expect(getDb().select().from(workflowRuns).all()).toHaveLength(2);
  });
});
