/**
 * Keeps the execution-state deploy anchor (`canonical_task_execution_states.
 * deployed_at`) consistent with the canonical task's status:
 *
 *   deployedAt != null  ⟺  the task is currently at a deployed status
 *
 * The anchor is what the auto-close-deployed-jobs reaper ages a shipped task's
 * job against, and it is stamped set-once (earliest deploy wins, so a
 * staging→production re-promotion does not reset the clock). The deploy
 * pipeline maintains it for the transitions it performs itself, but a task can
 * leave `deployed` through other doors: its follow-up PR merges and the BE
 * moves it back to `merged`, a resumed session reopens it to `in_progress`, a
 * member drags it back on the board. None of those run through the deploy
 * pipeline, and if the anchor survived them the NEXT deploy — set-once — would
 * keep the OLD timestamp, and the reaper would close the job the moment that
 * deploy landed instead of after the configured grace period.
 *
 * So the anchor is reconciled wherever the workspace observes a task status
 * (`todo:change`), the one seam every status path already crosses. Both writes
 * are conditional, so an already-consistent row is not touched.
 */
import { isDeployedStatus } from '@runhq/server-protocol';
import type { Todo } from '@runhq/server-protocol';
import type { ServerEventBus } from '../events/ServerEventBus.js';

/** The slice of CanonicalTaskExecutionStateService this needs. */
export interface DeployedAnchorStore {
  markDeployed(todoId: string, at: number): void;
  clearDeployed(todoId: string): void;
}

/** Bring the task's deploy anchor in line with its current status. */
export function syncDeployedAnchor(store: DeployedAnchorStore, todo: Pick<Todo, 'id' | 'status'>, now: () => number = Date.now): void {
  if (isDeployedStatus(todo.status)) store.markDeployed(todo.id, now());
  else store.clearDeployed(todo.id);
}

/** Subscribe the reconciliation to every task-status observation. */
export function wireDeployedAnchorSync(eventBus: ServerEventBus, store: DeployedAnchorStore, now: () => number = Date.now): void {
  eventBus.on('todo:change', (todo, action) => {
    if (action === 'deleted') return;
    try {
      syncDeployedAnchor(store, todo, now);
    } catch (error) {
      console.warn(`[deployedAnchorSync] Failed to reconcile deploy anchor for todo ${todo.id}:`, error);
    }
  });
}
