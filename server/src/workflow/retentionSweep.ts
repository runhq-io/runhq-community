import { lt } from 'drizzle-orm';
import type { DrizzleDb } from '../db/index.js';
import { workflowRuns } from '../db/schema.js';
import type { WorkflowRunEventsStore } from './runEventsStore.js';

export const DEFAULT_RETENTION_DAYS = 30;

/**
 * Retention window for `workflow_run_events` rows belonging to terminal-state
 * runs (completed | failed | cancelled). Events for in-flight runs (queued |
 * running) are NEVER swept regardless of age — they belong to a live run that
 * may still be replaying or streaming. Defaults to 30 days, matching the run
 * sweep window.
 */
export const RUN_EVENT_RETENTION_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface SweepResult {
  /** Number of `workflow_runs` rows deleted (cascades to steps + events). */
  deleted: number;
  /**
   * Number of `workflow_run_events` rows deleted by the events-only pass —
   * events of terminal-state runs older than RUN_EVENT_RETENTION_DAYS whose
   * parent run was NOT itself old enough to be deleted by the runs sweep.
   */
  eventsDeleted: number;
}

/**
 * Daily retention sweep.
 *
 * Two independent passes:
 *
 * 1. **Events-of-completed-runs pass** — runs first. Deletes
 *    `workflow_run_events` for terminal-state runs (completed | failed |
 *    cancelled) whose `endedAt` is older than `RUN_EVENT_RETENTION_DAYS`. The
 *    parent run row stays put — only the (potentially large) event timeline
 *    is reclaimed. This lets us keep run summaries longer than per-event
 *    detail if the two windows are ever decoupled.
 *
 * 2. **Old-runs pass** — deletes `workflow_runs` whose `startedAt` is older
 *    than `retentionDays`. FK `ON DELETE CASCADE` removes the matching
 *    `workflow_run_steps` and any remaining `workflow_run_events`.
 *
 * Order matters only for the returned counts: the events pass is reported
 * separately so callers can log "freed N events without touching runs"
 * distinctly from "deleted M old runs".
 */
export function sweepOldRuns(
  db: DrizzleDb,
  runEventsStore: WorkflowRunEventsStore,
  retentionDays: number = DEFAULT_RETENTION_DAYS,
  runEventRetentionDays: number = RUN_EVENT_RETENTION_DAYS,
): SweepResult {
  if (retentionDays <= 0) throw new Error('retentionDays must be positive');
  if (runEventRetentionDays <= 0) throw new Error('runEventRetentionDays must be positive');

  const now = Date.now();

  // Pass 1: per-event sweep for terminal-state runs.
  const eventCutoff = now - runEventRetentionDays * DAY_MS;
  const eventsDeleted = runEventsStore.deleteEventsOfCompletedRunsOlderThan(eventCutoff);

  // Pass 2: bulk run deletion (cascades to steps + any remaining events).
  const runCutoff = now - retentionDays * DAY_MS;
  const result = db.delete(workflowRuns).where(lt(workflowRuns.startedAt, runCutoff)).run();
  // SQLite drizzle's `.changes` is on the raw run-result; better-sqlite3 exposes `.changes`.
  const deleted = (result as { changes?: number }).changes ?? 0;

  return { deleted, eventsDeleted };
}
