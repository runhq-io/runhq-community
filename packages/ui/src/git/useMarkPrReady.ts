import { useCallback, useState } from 'react';
import type { Todo } from '@runhq/server-protocol';
import { DRAFT_PR_MERGE_DISABLED_REASON, canMarkDraftPrReady, draftPrMergeDisabledReason } from './mergeMethods';
import { useTodoStore } from '../stores/todoStore';

/**
 * The "Mark ready" action beside a draft-locked Merge button, shared by every
 * surface that renders that button for a task it has in hand (job header, task
 * panel). One implementation so the surfaces can't drift on WHEN it is offered
 * or WHAT it does.
 *
 * What it does: re-assert `status: 'done'` on the task — the same write the
 * status dropdown sends. The BE decides the pull-request action from the status
 * on the wire, and a plain `done` promotes an existing draft PR to ready. On a
 * task that is ALREADY done the write is idempotent on the task row, but it is
 * still the promotion signal — which is the whole point: a task that reached
 * `done` before its branch was pushed has a PR that was born a draft and was
 * never promoted, and this is its way out. The BE awaits the promotion, so by
 * the time the write resolves the `pr:linked` push has already flipped
 * `isDraft` off and the Merge button has enabled.
 *
 * When it is offered: only while the PR is a draft and `canMarkDraftPrReady`
 * says the task's status admits it (at or below done, never cancelled). A host
 * with no task (a job started without one) has nothing to re-assert, so the
 * action is never offered there.
 */
export function useMarkPrReady(
  todo: Pick<Todo, 'id' | 'status'> | undefined,
  prIsDraft: boolean,
): {
  /** Wire to `MergeButton.onMarkReady`; undefined hides the action. */
  onMarkReady: (() => void) | undefined;
  /** True while THIS task's mark-ready write is in flight. */
  busy: boolean;
  /** Draft explanation for the locked Merge tooltip, honest about the task's state. */
  disabledReason: string;
} {
  // Keyed by task, not a bare boolean: the hosting view is reused across task
  // switches, and a flag left `true` for one task must not spin for the next.
  const [busyForTodoId, setBusyForTodoId] = useState<string | null>(null);

  const markReady = useCallback(async (todoId: string) => {
    setBusyForTodoId(todoId);
    try {
      await useTodoStore.getState().updateTodo(todoId, { status: 'done' });
    } finally {
      setBusyForTodoId((current) => (current === todoId ? null : current));
    }
  }, []);

  if (!todo) {
    return { onMarkReady: undefined, busy: false, disabledReason: DRAFT_PR_MERGE_DISABLED_REASON };
  }
  const offered = prIsDraft && canMarkDraftPrReady(todo.status);
  const todoId = todo.id;
  return {
    onMarkReady: offered ? () => void markReady(todoId) : undefined,
    busy: busyForTodoId === todoId,
    disabledReason: draftPrMergeDisabledReason(todo.status),
  };
}
