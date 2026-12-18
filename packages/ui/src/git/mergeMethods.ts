/**
 * Merge vocabulary shared by every surface that can merge a pull request —
 * the web Git tab / job header / task panel, and the mobile Git pane.
 *
 * Split out of the web `MergeButton` component so the native surfaces can
 * reuse the methods, the draft explanation and the conflict test without
 * dragging a react-dom component along with them.
 */
import { todoStatusRank } from '@runhq/server-protocol';

export const MERGE_METHODS = [
  { method: 'merge', label: 'Create a merge commit' },
  { method: 'squash', label: 'Squash and merge' },
  { method: 'rebase', label: 'Rebase and merge' },
] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number]['method'];

/**
 * Why a draft PR can't be merged — the honest, non-actionable half of the story.
 * RunHQ opens the PR as a draft while its coding task is still in progress and
 * un-drafts it automatically the moment the coder finishes (the task hits
 * `done`). So this copy does NOT tell the user to go flip a status field by hand
 * — that read as a dead-end riddle ("change task status to Done" with no button
 * attached, and it looked like nothing happened). The *action* is the separate
 * "Mark ready" button a caller can wire next to the locked control; this string
 * is just the explanation. Shared so every Merge button reads the same.
 */
export const DRAFT_PR_MERGE_DISABLED_REASON =
  'This PR is a draft because its coding task isn’t marked done yet. RunHQ un-drafts it automatically when the coder finishes the task — then you can merge.';

/**
 * The same explanation for a draft PR whose task is ALREADY done. That state is
 * reachable: when the task reaches `done` before its branch is pushed, the push
 * opens the pull request as a draft and nothing promotes it. Telling that user
 * "…isn’t marked done yet" beside a header that says Done is a contradiction,
 * and "un-drafts automatically" is a promise that has already failed to
 * happen. So this copy names what happened and points at the action.
 */
export const DRAFT_PR_MERGE_DISABLED_REASON_TASK_DONE =
  'This PR is still a draft: its task was marked done before the branch was pushed, so the pull request opened as a draft. Use “Mark ready” to un-draft it — then you can merge.';

/**
 * Pick the draft explanation for a Merge button that knows its task's status.
 * Surfaces without a task in hand (PR lists) keep the plain constant.
 */
export function draftPrMergeDisabledReason(taskStatus: string): string {
  return isTaskAtOrPastDone(taskStatus) ? DRAFT_PR_MERGE_DISABLED_REASON_TASK_DONE : DRAFT_PR_MERGE_DISABLED_REASON;
}

/**
 * Whether the "Mark ready" action beside a draft-locked Merge button applies to
 * a task in `status`. The action re-asserts `done` on the task (the BE promotes
 * an existing draft PR on that signal), so it is offered:
 *  - below `done`: the ordinary case, the task simply hasn't finished;
 *  - AT `done`: the stuck case above — the task is done but the PR is a draft;
 * and NOT:
 *  - past `done` (reviewed / merged / deployed): re-sending `done` would regress
 *    the task, and the BE only promotes on exactly `done`;
 *  - `cancelled`: it ranks below `done`, but "Mark ready" must not silently
 *    resurrect a cancelled ticket — reopening is a deliberate status change.
 */
export function canMarkDraftPrReady(taskStatus: string): boolean {
  return taskStatus !== 'cancelled' && todoStatusRank(taskStatus) <= todoStatusRank('done');
}

function isTaskAtOrPastDone(taskStatus: string): boolean {
  return taskStatus !== 'cancelled' && todoStatusRank(taskStatus) >= todoStatusRank('done');
}

/**
 * Whether a merge failure message describes a CONTENT CONFLICT, as opposed to
 * any other refusal (checks, permissions, branch protection).
 *
 * Matched on GitHub's own wording rather than our local `conflictsWithBase`
 * probe, so the "Resolve conflicts" affordance still appears when that probe is
 * stale or unavailable (e.g. an un-restarted workspace server).
 */
export function mergeErrorIsConflict(message: string | null | undefined): boolean {
  return /merge conflict|has conflicts|conflicting/i.test(message ?? '');
}
