import { GithubApiError } from './githubApi';
import type { ResolveConflictsResult } from './useProjectGithub';

/**
 * Shared outcome handling for the "Resolve conflicts in a job" action, used by
 * both the job header (JobView) and the task detail panel (TodoDetailPanel).
 *
 * The action used to look broken — "doesn't do anything" — because on success it
 * merely cleared the warning and stayed put, giving the user no sign the coder
 * had been driven (and silently "succeeding" even when the server could NOT
 * drive it, i.e. `dispatched === false`). This centralizes the correct mapping:
 *
 *  - dispatched   → drop the user into the coder's live chat to watch it work.
 *  - not dispatched (reopened but no live trigger to wake) → say so honestly.
 *  - needsAgent   → tell the user to start a job first.
 *  - null / other → generic failure.
 *  - thrown 404   → the server build predates the route; it needs updating (restart).
 *
 * `navigateToCoder` is invoked only on a real dispatch with a channel + ws id.
 * It receives the dispatched coder's `jobId` (and `channelId`) so the caller can
 * open that coder's job on its CANONICAL job route — deterministic navigation
 * that lands in the right project every time. (The old contract passed only the
 * bare channelId and callers navigated to `/channel/:id`; when that coder
 * channel wasn't loaded client-side the legacy router fell back to the current /
 * first project, yanking the user into a completely unrelated project + job.)
 * The caller decides whether to navigate at all — e.g. the job header stays put
 * when the coder is the very job already on screen. `setError` is the
 * component's existing merge-error setter.
 */
export interface ConflictResolutionHandlers {
  wsId: string | null;
  setError: (message: string | null) => void;
  navigateToCoder: (target: { jobId: string; channelId: string }) => void;
  /** Per-action copy for the non-dispatched outcomes. Defaults to the
   *  conflict-resolution wording; the base-sync action passes its own. */
  messages?: DispatchMessages;
  /** Base sync: the workspace re-measured and found nothing left to sync, so it
   *  sent no work order. The warning is over — not an error. */
  onAlreadyCurrent?: () => void;
}

/** The four outcome messages a coder-dispatch action can surface. */
export interface DispatchMessages {
  notDispatched: string;
  needsAgent: string;
  genericFailure: string;
  staleServer: string;
}

const CONFLICT_MESSAGES: DispatchMessages = {
  notDispatched:
    'Reopened the task, but its agent couldn’t be started automatically to resolve the conflicts — resolve them on GitHub or in a local checkout instead.',
  needsAgent: 'Assign an agent to this task first, then try resolving conflicts again.',
  genericFailure: 'Couldn’t start a conflict-resolution job.',
  staleServer:
    'This workspace’s server is running an older version that can’t start conflict-resolution jobs yet. Restart the server to update it, or resolve the conflicts on GitHub.',
};

/**
 * Whether the connected workspace server can reopen a job and drive its coder
 * to carry out a GitHub follow-up — resolving audit findings, resolving merge
 * conflicts, or syncing the local base branch after a merge. Answered by the
 * server's OWN `/info` capability map — the same process that serves those
 * routes — NOT by reverse-engineering intent from an HTTP status. A server too
 * old to have the routes also omits this flag, so the UI simply doesn't offer
 * the one-click actions rather than dispatching into a 404 and then falsely
 * reporting the server as running an older version even when the version
 * indicator says it's current. Fail-closed: unknown ⇒ not offered.
 */
export function serverSupportsGithubJobDispatch(
  features: { githubJobDispatch?: boolean } | null | undefined,
): boolean {
  return features?.githubJobDispatch === true;
}

/**
 * Whether to offer the one-click "Resolve conflicts in a job" action.
 *
 * TWO conditions must BOTH hold, and forgetting the first is exactly the
 * "can't resolve conflicts — it doesn't do anything" bug:
 *
 *  1. The connected workspace server must actually be able to dispatch the
 *     coder to do it (`canDispatchGithubJob`, from the server's own /info
 *     capability map — see {@link serverSupportsGithubJobDispatch}). A server
 *     too old to have the route omits the flag; offering the button anyway
 *     dispatches into a 404, which we then surface as "server running an older
 *     version" — and because the branch still conflicts the button re-appears,
 *     so every click repeats the same dead 404. Fail-closed: no dispatch
 *     capability ⇒ don't offer it; the user resolves on GitHub instead (the
 *     "View pull request on GitHub" link stays).
 *  2. There must be a real conflict to resolve — either the workspace's local
 *     `conflictsWithBase` probe says so, or GitHub's merge-refusal verdict does
 *     (`mergeErrorIndicatesConflict`, from `mergeErrorIsConflict(mergeError)`).
 *
 * The audit-fix (`onFix`) and base-sync (`onSyncBase`) actions are already
 * gated on `canDispatchGithubJob` at every call site; this centralizes the same
 * discipline for the resolve-conflicts action so the two places that render it
 * (job header, task panel) can't drift apart or forget the server-capability
 * gate again.
 */
export function shouldOfferConflictResolutionJob(input: {
  canDispatchGithubJob: boolean;
  conflictsWithBase: boolean | null | undefined;
  mergeErrorIndicatesConflict: boolean;
}): boolean {
  return (
    input.canDispatchGithubJob &&
    (input.conflictsWithBase === true || input.mergeErrorIndicatesConflict)
  );
}

/** Copy for the post-merge "Sync in a job" action on the base-sync modal. */
export const BASE_SYNC_MESSAGES: DispatchMessages = {
  notDispatched:
    'Reopened the branch’s job, but its agent couldn’t be started automatically — pull or rebase the local branch by hand instead.',
  needsAgent: 'Assign an agent to this branch’s task first, then try syncing again.',
  genericFailure: 'Couldn’t start a job to sync the local branch.',
  staleServer:
    'This workspace’s server is running an older version that can’t start branch-sync jobs yet. Restart the server to update it, or pull/rebase the local branch by hand.',
};

/** Map a coder-dispatch response to the right UI outcome. Pure (no awaiting). */
export function applyConflictResolutionResult(
  res: ResolveConflictsResult | null,
  handlers: ConflictResolutionHandlers,
): void {
  const messages = handlers.messages ?? CONFLICT_MESSAGES;
  if (res && 'jobId' in res && res.dispatched) {
    handlers.setError(null);
    if (res.channelId && handlers.wsId) {
      handlers.navigateToCoder({ jobId: res.jobId, channelId: res.channelId });
    }
  } else if (res && 'jobId' in res) {
    handlers.setError(messages.notDispatched);
  } else if (res && 'needsAgent' in res) {
    handlers.setError(messages.needsAgent);
  } else if (res && 'alreadyCurrent' in res && handlers.onAlreadyCurrent) {
    handlers.setError(null);
    handlers.onAlreadyCurrent();
  } else {
    handlers.setError(messages.genericFailure);
  }
}

/**
 * Run the resolve-conflicts request and apply its outcome. `request` is the
 * bound `requestConflictResolution(...)` call; the caller owns the busy state
 * (set it before calling, clear it after the returned promise settles).
 */
export async function runConflictResolution(
  request: () => Promise<ResolveConflictsResult | null>,
  handlers: ConflictResolutionHandlers,
): Promise<void> {
  const messages = handlers.messages ?? CONFLICT_MESSAGES;
  try {
    applyConflictResolutionResult(await request(), handlers);
  } catch (err) {
    // A 404 means this workspace is still on an older server image that predates
    // the dispatch route — restarting it picks up the deploy.
    handlers.setError(
      err instanceof GithubApiError && err.status === 404 ? messages.staleServer : messages.genericFailure,
    );
  }
}
