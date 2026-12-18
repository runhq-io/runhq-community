import { and, asc, desc, eq, gt, inArray, lt, sql } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import type { DrizzleDb } from '../db/index.js';
import { workflowRunEvents, workflowRuns, type WorkflowRunEventRow } from '../db/schema.js';
import type { WorkflowEvent } from '@runhq/server-protocol';

/** A persisted event row with its seq number assigned by the store. */
export interface PersistedRunEvent {
  seq: number;
  type: WorkflowEvent['type'];
  nodeId: string | null;
  payload: WorkflowEvent;
  occurredAt: number;
}

/**
 * Append-only persistence for WorkflowEvents.
 *
 * - `append(event)`: assigns the next seq for `event.runId` inside a transaction
 *   so concurrent publishers do not interleave. SQLite's better-sqlite3 binding
 *   provides synchronous transactions; this works for the per-job FIFO queue
 *   model where, by construction, only one engine step writes events for a
 *   given run at a time. The transaction guards against any future relaxation.
 * - `readAfterSeq(runId, afterSeq, limit)`: ordered tail used for replay /
 *   reconnect.
 * - `deleteEventsOfCompletedRunsOlderThan(cutoffMs)`: retention sweep helper.
 *   Only completed/failed/cancelled runs are eligible; in-flight runs are
 *   preserved regardless of age.
 *
 * The store does NOT perform additional secret-masking; payloads are
 * persisted as-given. Callers must mask secrets before publishing (the
 * field naming convention `*Redacted` documents that responsibility).
 */
export class WorkflowRunEventsStore {
  constructor(private db: DrizzleDb) {}

  append(event: WorkflowEvent): PersistedRunEvent {
    const runId = (event as { runId?: string }).runId;
    if (!runId) {
      throw new Error(`WorkflowRunEventsStore.append: event has no runId (type=${event.type})`);
    }

    const channelId = (event as { channelId?: string }).channelId ?? '';
    const jobId = (event as { jobId?: string }).jobId ?? '';

    return this.db.transaction((tx) => {
      const last = tx
        .select({ seq: workflowRunEvents.seq })
        .from(workflowRunEvents)
        .where(eq(workflowRunEvents.runId, runId))
        .orderBy(desc(workflowRunEvents.seq))
        .limit(1)
        .all();
      const seq = (last[0]?.seq ?? 0) + 1;

      const nodeId = (event as { nodeId?: string }).nodeId ?? null;
      const occurredAt = (event as { occurredAt?: number }).occurredAt ?? Date.now();

      let resolvedJobId = jobId;
      if (!resolvedJobId) {
        const r = tx.select({ jobId: workflowRuns.jobId })
          .from(workflowRuns)
          .where(eq(workflowRuns.id, runId))
          .limit(1)
          .all();
        if (!r[0]) throw new Error(`WorkflowRunEventsStore: unknown runId ${runId}`);
        resolvedJobId = r[0].jobId;
      }

      tx.insert(workflowRunEvents).values({
        id: ids.workflowRunEvent(),
        runId,
        jobId: resolvedJobId,
        channelId,
        seq,
        type: event.type,
        nodeId,
        payload: JSON.stringify(event),
        occurredAt,
      }).run();

      return { seq, type: event.type, nodeId, payload: event, occurredAt };
    });
  }

  /**
   * Whose a run is: the channel its events were stored under (every event of a run carries the one channel its job's
   * context gave it; the first row is authoritative) and the job it ran for (`workflow_runs.job_id`). Null for a run
   * this store has no record of.
   */
  runOwner(runId: string): { channelId: string; jobId: string } | null {
    const run = this.db.select({ jobId: workflowRuns.jobId }).from(workflowRuns).where(eq(workflowRuns.id, runId)).limit(1).all()[0];
    const first = this.db.select({ channelId: workflowRunEvents.channelId }).from(workflowRunEvents)
      .where(eq(workflowRunEvents.runId, runId)).orderBy(asc(workflowRunEvents.seq)).limit(1).all()[0];
    if (!run && !first) return null;
    return { channelId: first?.channelId ?? '', jobId: run?.jobId ?? '' };
  }

  readAfterSeq(runId: string, afterSeq: number, limit: number): PersistedRunEvent[] {
    const rows = this.db
      .select()
      .from(workflowRunEvents)
      .where(and(eq(workflowRunEvents.runId, runId), gt(workflowRunEvents.seq, afterSeq)))
      .orderBy(asc(workflowRunEvents.seq))
      .limit(limit)
      .all();
    return rows.map(rowToPersistedEvent);
  }

  /**
   * Forward-paginated read of all events for a run, ASC by seq.
   * Used by the `run_inspect` Operator tool for windowed inspection; for
   * gap-free incremental tailing prefer `readAfterSeq`.
   */
  list(args: { runId: string; limit: number; offset: number }): PersistedRunEvent[] {
    const rows = this.db
      .select()
      .from(workflowRunEvents)
      .where(eq(workflowRunEvents.runId, args.runId))
      .orderBy(asc(workflowRunEvents.seq))
      .limit(args.limit)
      .offset(args.offset)
      .all();
    return rows.map(rowToPersistedEvent);
  }

  /** Total event count for a run; pairs with `list()` for `hasMore` paging. */
  count(runId: string): number {
    const rows = this.db
      .select({ c: sql<number>`COUNT(*)` })
      .from(workflowRunEvents)
      .where(eq(workflowRunEvents.runId, runId))
      .all();
    return rows[0]?.c ?? 0;
  }

  /**
   * All events scoped to a single graph node, ASC by seq. Returned un-paged
   * because the per-node event stream is bounded by the executor (start /
   * input / output / completed / failed) plus any tool-specific events.
   */
  listByNode(runId: string, nodeId: string): PersistedRunEvent[] {
    const rows = this.db
      .select()
      .from(workflowRunEvents)
      .where(and(
        eq(workflowRunEvents.runId, runId),
        eq(workflowRunEvents.nodeId, nodeId),
      ))
      .orderBy(asc(workflowRunEvents.seq))
      .all();
    return rows.map(rowToPersistedEvent);
  }

  /**
   * Read the most recent `n` events for a run, ordered by seq descending.
   * Used by the WS canvas fan-out to discover the seq number assigned to
   * an event that just arrived from the bus (the bus carries the event
   * payload but not the persisted seq).
   */
  readTail(runId: string, n: number): PersistedRunEvent[] {
    const rows = this.db
      .select()
      .from(workflowRunEvents)
      .where(eq(workflowRunEvents.runId, runId))
      .orderBy(desc(workflowRunEvents.seq))
      .limit(n)
      .all();
    return rows.map(rowToPersistedEvent);
  }

  deleteEventsOfCompletedRunsOlderThan(cutoffMs: number): number {
    const eligible = this.db
      .select({ id: workflowRuns.id })
      .from(workflowRuns)
      .where(and(
        lt(workflowRuns.endedAt, cutoffMs),
        inArray(workflowRuns.status, ['completed', 'failed', 'cancelled']),
      ))
      .all();

    if (eligible.length === 0) return 0;

    let totalDeleted = 0;
    for (const { id } of eligible) {
      const result = this.db
        .delete(workflowRunEvents)
        .where(eq(workflowRunEvents.runId, id))
        .run() as unknown as { changes?: number };
      totalDeleted += result.changes ?? 0;
    }
    return totalDeleted;
  }
}

function rowToPersistedEvent(row: WorkflowRunEventRow): PersistedRunEvent {
  return {
    seq: row.seq,
    type: row.type as WorkflowEvent['type'],
    nodeId: row.nodeId,
    payload: JSON.parse(row.payload) as WorkflowEvent,
    occurredAt: row.occurredAt,
  };
}
