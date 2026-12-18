/**
 * followupActivityRecorder — writes one ticket ACTIVITY-log entry every time a
 * GitHub follow-up is dispatched onto a ticket's coder: fixing PR-audit findings,
 * resolving merge conflicts or syncing the local base after a merge, whether a human pressed the button (`manual`) or
 * a project's auto-behavior fired it (`auto`).
 *
 * Both the manual routes and {@link AutoGithubFollowupService} funnel through the
 * shared dispatch core ({@link dispatchAuditFix} / {@link dispatchResolveConflicts}),
 * which calls the recorder — so the log can never miss an event or disagree on
 * manual-vs-auto. Every entry uses the single `coder_followup` activity type;
 * `metadata.kind` distinguishes the follow-ups (and auto-merge's own rows) and
 * `metadata.trigger` carries manual/auto.
 *
 * Best-effort by contract: a resolution or write failure is logged and
 * swallowed, never propagated into the fix it describes.
 */
import type { CanonicalTaskActivityEntry } from '@runhq/server-protocol';
import { toActivityLogEntry } from '../activityLogEntry.js';
import type { FollowupActivityEvent, FollowupActivityRecorder } from './githubJobFollowup.js';
import { MAX_AUTO_FIX_ROUNDS, MAX_AUTO_RESOLVE_ROUNDS, MAX_AUTO_SYNC_BASE_ROUNDS } from './AutoGithubFollowupService.js';

/** Local `todoId → canonicalTaskId` resolver (CanonicalTaskExecutionStateService). */
export interface FollowupCanonicalTaskResolver {
  getCanonicalTaskExecutionStateByTodoId(todoId: string): { canonicalTaskId: string } | null;
}

/** The `addActivity` slice of CanonicalTaskApiClient the recorder needs. */
export interface FollowupActivityWriter {
  addActivity(taskId: string, body: Record<string, unknown>): Promise<CanonicalTaskActivityEntry>;
}

/** Optional live push so the staff ticket log updates without a refetch. */
export interface FollowupActivityBus {
  emit(event: string, ...args: unknown[]): unknown;
}

/**
 * Human-readable summary for the activity row. It states the trigger explicitly
 * ("Automatically" / "<name> manually") so the manual-vs-auto distinction is
 * legible even where only `content` renders. It deliberately omits the internal
 * head branch and job id — the only branch name it may carry is the (public)
 * base branch a conflict resolution targets.
 */
function summarize(event: FollowupActivityEvent): string {
  if (event.phase === 'stopped') return summarizeStopped(event);
  const who = event.trigger === 'auto'
    ? 'Automatically'
    : `${event.sender.senderName || 'Someone'} manually`;
  if (event.kind === 'resolve_conflicts') {
    const base = event.baseBranch ? ` with ${event.baseBranch}` : '';
    return `${who} started resolving merge conflicts${base}`;
  }
  if (event.kind === 'base_sync') {
    const base = event.baseBranch ? `local ${event.baseBranch}` : 'the local base branch';
    return `${who} started syncing ${base} with origin`;
  }
  if (event.kind === 'merge') {
    const pr = event.prNumber != null ? `pull request #${event.prNumber}` : 'the pull request';
    const base = event.baseBranch ? ` into ${event.baseBranch}` : '';
    return `${who} merged ${pr}${base}`;
  }
  const n = event.issueCount ?? 0;
  const findings = n > 0 ? `${n} audit finding${n === 1 ? '' : 's'}` : 'the audit findings';
  return `${who} started fixing ${findings}`;
}

/**
 * An auto loop gave up — say WHY and what is left, in the same terse, past-tense
 * voice as the 'started' rows. The two loops hand the work back differently, so the
 * wording branches on which loop stopped:
 *
 *  - audit-fix: the reason is either the bounded round cap or a fix round that pushed
 *    no commits; either way the remaining audit findings are now the user's to review.
 *  - resolve-conflicts: the only silent stop is the round cap, and there is no
 *    findings count to render — what is left is the merge conflict itself, against the
 *    (public) base branch when one is known.
 */
function summarizeStopped(event: FollowupActivityEvent): string {
  if (event.reason === 'session_ended') return summarizeSessionEnded(event);
  if (event.kind === 'resolve_conflicts') {
    const base = event.baseBranch ? ` with ${event.baseBranch}` : '';
    return `Auto-resolve stopped after ${MAX_AUTO_RESOLVE_ROUNDS} rounds — merge conflicts${base} still need manual resolution`;
  }
  if (event.kind === 'base_sync') {
    const base = event.baseBranch ? `local ${event.baseBranch}` : 'the local base branch';
    return `Auto-sync stopped after ${MAX_AUTO_SYNC_BASE_ROUNDS} rounds — ${base} still needs syncing with origin`;
  }
  if (event.kind === 'merge') {
    const pr = event.prNumber != null ? `pull request #${event.prNumber}` : 'the pull request';
    if (event.reason === 'conflicts') {
      const base = event.baseBranch ? ` with ${event.baseBranch}` : '';
      return `Auto-merge is holding ${pr}: it conflicts${base} and auto-resolve is off`;
    }
    return `Auto-merge stopped — GitHub wouldn’t merge ${pr}${event.detail ? `: ${event.detail}` : ''}`;
  }
  const n = event.issueCount ?? 0;
  const tail = `${n} finding${n === 1 ? '' : 's'} still ${n === 1 ? 'needs' : 'need'} manual review`;
  if (event.reason === 'no_changes') {
    return `Auto-fix stopped: the last fix made no changes — ${tail}`;
  }
  return `Auto-fix stopped after ${MAX_AUTO_FIX_ROUNDS} rounds — ${tail}`;
}

/**
 * An auto loop found work for a job whose session a person had ended, and left
 * the job alone. Say what is still outstanding, and that it is theirs now.
 */
function summarizeSessionEnded(event: FollowupActivityEvent): string {
  const left = 'Auto-' + (event.kind === 'resolve_conflicts' ? 'resolve' : event.kind === 'base_sync' ? 'sync' : 'fix')
    + ' left the job alone: its session was ended';
  if (event.kind === 'resolve_conflicts') {
    const base = event.baseBranch ? ` with ${event.baseBranch}` : '';
    return `${left} — merge conflicts${base} still need resolving`;
  }
  if (event.kind === 'base_sync') {
    const base = event.baseBranch ? `local ${event.baseBranch}` : 'the local base branch';
    return `${left} — ${base} still needs syncing with origin`;
  }
  const n = event.issueCount ?? 0;
  return `${left} — ${n} finding${n === 1 ? '' : 's'} still ${n === 1 ? 'needs' : 'need'} manual review`;
}

export function createFollowupActivityRecorder(deps: {
  executionStates: FollowupCanonicalTaskResolver;
  canonicalTaskApi: FollowupActivityWriter;
  eventBus?: FollowupActivityBus | null;
}): FollowupActivityRecorder {
  return {
    async record(event: FollowupActivityEvent): Promise<void> {
      try {
        const canonicalTaskId =
          deps.executionStates.getCanonicalTaskExecutionStateByTodoId(event.todoId)?.canonicalTaskId ?? null;
        if (!canonicalTaskId) {
          console.warn(`[followup-activity] no canonical task for todo ${event.todoId}; skipping ${event.kind} log`);
          return;
        }
        // A human trigger is authored by that member; the auto path is a system actor.
        const createdByType =
          event.trigger === 'manual' && event.sender.senderId !== 'system' ? 'member' : 'system';
        const entry = await deps.canonicalTaskApi.addActivity(canonicalTaskId, {
          type: 'coder_followup',
          content: summarize(event),
          metadata: {
            kind: event.kind,
            trigger: event.trigger,
            // Only stamped on 'stopped' rows, so 'started' metadata stays byte-identical.
            ...(event.phase === 'stopped' ? { phase: 'stopped', reason: event.reason } : {}),
            ...(event.prNumber != null ? { prNumber: event.prNumber } : {}),
            ...(event.branch ? { branch: event.branch } : {}),
            ...(event.baseBranch ? { baseBranch: event.baseBranch } : {}),
            ...(event.issueCount != null ? { issueCount: event.issueCount } : {}),
            ...(event.detail ? { detail: event.detail } : {}),
          },
          createdByType,
          createdById: event.sender.senderId,
          createdByName: event.sender.senderName,
        });
        deps.eventBus?.emit('activity:created', toActivityLogEntry(entry));
      } catch (err) {
        console.warn(
          `[followup-activity] failed to log ${event.kind} (${event.trigger}) for todo ${event.todoId}:`,
          err,
        );
      }
    },
  };
}
