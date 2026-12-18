/**
 * The confirmation behind a job's lifecycle actions — End session, Delete, and
 * "close the job too?" after a terminal task status — shared by the web
 * (client/src/components/sidebar/JobConfirmDialog.tsx) and the app
 * (apps/mobile/src/components/job/JobConfirmDialog.tsx). Each host draws the
 * dialog; WHAT it asks, what confirming does, the server's worktree verdict and
 * the notices an action hands back are defined once, here.
 *
 * `onConfirm` is started when the dialog is answered and runs on by itself:
 * ending a session or deleting a job can take a while, and whatever hosted the
 * dialog must be free again at once. Any notice it hands back is queued in
 * {@link useJobNoticeStore} and shown by the one notice host each app mounts,
 * which outlives the menu, the job view and the job itself.
 */
import { useEffect, useState } from 'react';
import { create } from 'zustand';
import type { TodoStatus, WorktreeCleanupReason, WorktreeCleanupVerdict } from '@runhq/server-protocol';
import { useJobStore } from '../stores/jobStore';
import { useTodoStore } from '../stores/todoStore';
import { serverBridge } from '../api/bridge';
import enJobConfirm from '../i18n/locales/en/jobConfirm.json';

/**
 * The host's translator — i18next's `t` from any namespace (keys here are
 * `ns:key`-qualified). Typed loosely because i18next's overloads vary by host.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type JobConfirmTranslate = (key: string, options?: any) => any;

export type JobConfirmKey = keyof typeof enJobConfirm;

const interpolate = (template: string, vars?: Record<string, string>): string =>
  template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => vars?.[name] ?? '');

/**
 * One `jobConfirm` string in the host's language. Falls back to the English
 * catalog — i18next's own fallback locale — when the translator has no catalog
 * loaded for the namespace (it answers with the key itself, or something that
 * is not a string, as a test double does).
 */
export function jobConfirmText(t: JobConfirmTranslate, key: JobConfirmKey, vars?: Record<string, string>): string {
  const full = `jobConfirm:${key}`;
  const out: unknown = t(full, vars);
  return typeof out === 'string' && out !== full && out !== key ? out : interpolate(enJobConfirm[key], vars);
}

/**
 * What the user chose to do with the job's worktree:
 *   'keep'    → leave it.
 *   'if_safe' → remove it if the server's guard still finds nothing to lose.
 *   'discard' → remove it even though the job's own work (commits not in base,
 *               uncommitted changes) goes with it — the user decided the change
 *               isn't worth keeping. The server still refuses anything else
 *               (another job in the tree, the base branch, no verdict).
 */
export type WorktreeCleanupChoice = 'keep' | 'if_safe' | 'discard';

/** The close/delete request options for a {@link WorktreeCleanupChoice}. */
function cleanupRequest(choice: WorktreeCleanupChoice | undefined): { cleanupWorktree: boolean; discardWork: boolean } {
  return { cleanupWorktree: choice === 'if_safe' || choice === 'discard', discardWork: choice === 'discard' };
}

/** Something a confirm's action needs the user to read before the dialog goes away. */
export interface ConfirmNotice { title: string; message: string }

export interface JobConfirm {
  title: string;
  message: string;
  danger?: boolean;
  /**
   * Runs the action. May resolve to a notice the user must see before the
   * dialog goes away — e.g. a cleanup they ticked that the server then declined.
   */
  onConfirm: (statusOverride?: TodoStatus, cleanup?: WorktreeCleanupChoice) => void | ConfirmNotice | Promise<void | ConfirmNotice>;
  /** The job acted on. */
  jobId?: string;
  /** Set for End session — with a linked task, enables the "End & set status to" split-button. */
  offerStatus?: boolean;
  /** Set for End session and Delete — makes the confirm probe whether the worktree can go too. */
  offerWorktreeCleanup?: boolean;
  /** The notice shown when `onConfirm` throws, in the host's language. */
  failureMessage: string;
}

/** End Session: stop the agent, archive the job, optionally clean up and set the task's status. */
export function endSessionConfirm(jobId: string, t: JobConfirmTranslate): JobConfirm {
  return {
    title: t('endSession'),
    message: jobConfirmText(t, 'endMessage', { session: t('thisSession') }),
    danger: true,
    jobId,
    offerStatus: true,
    offerWorktreeCleanup: true,
    failureMessage: jobConfirmText(t, 'actionFailed'),
    onConfirm: async (statusOverride, cleanup) => {
      const request = cleanupRequest(cleanup);
      // The task linked to this job, for the status override.
      const linkedTodoId = statusOverride
        ? useJobStore.getState().getJob(jobId)?.todoId ?? null
        : null;
      const outcome = await useJobStore.getState().endJob(jobId, request);
      // `null` means the close request itself failed (a concurrent close won,
      // network, 503): nothing happened, and the worktree was neither deleted
      // nor "kept". Say that, not "Session ended" — and do NOT go on to set the
      // task's status: if another closer won, its teardown is still running.
      if (outcome === null) {
        return {
          title: jobConfirmText(t, 'endFailedTitle'),
          message: jobConfirmText(t, 'endFailedMessage'),
        };
      }
      if (linkedTodoId && statusOverride) {
        await useTodoStore.getState().updateTodo(linkedTodoId, { status: statusOverride });
      }
      // The box was ticked but the server kept the tree (it turned dirty,
      // another job is in it, teardown didn't finish…). The session still
      // ended; the user just needs to know the disk didn't move and why.
      if (request.cleanupWorktree && !outcome.worktree?.deleted) {
        return { title: jobConfirmText(t, 'sessionEndedTitle'), message: worktreeKeptNotice(outcome.worktree?.reason ?? null, t) };
      }
    },
  };
}

/**
 * Delete a finished job for good — offering, like End session, to take its
 * worktree along when the server's guard says nothing can be lost (or, unticked,
 * when only the job's own work would be lost). A job that
 * ended without that cleanup (or finished on its own) is where worktrees are
 * left behind; deleting it is the last moment anything in the app points at
 * the checkout.
 */
export function deleteJobConfirm(jobId: string, t: JobConfirmTranslate): JobConfirm {
  return {
    title: t('deleteSession'),
    message: jobConfirmText(t, 'deleteMessage', { session: t('thisSession') }),
    danger: true,
    jobId,
    offerWorktreeCleanup: true,
    failureMessage: jobConfirmText(t, 'actionFailed'),
    onConfirm: async (_statusOverride, cleanup) => {
      const request = cleanupRequest(cleanup);
      const outcome = await useJobStore.getState().deleteJob(jobId, request);
      if (outcome === null) throw new Error('Delete failed');
      // Someone else's delete of this job is mid-way: it goes either way, and
      // what that delete did with the worktree is theirs to hear.
      if (outcome === 'busy') return { title: t('deleteSession'), message: jobConfirmText(t, 'deleteBusy') };
      // The box was ticked but the server kept the tree: the job is gone, the
      // disk isn't — say why.
      if (request.cleanupWorktree && !outcome.worktree?.deleted) {
        return { title: jobConfirmText(t, 'jobDeletedTitle'), message: worktreeKeptNotice(outcome.worktree?.reason ?? null, t) };
      }
    },
  };
}

/** "1 job" / "5 jobs" in the host's language. */
export function jobCountText(t: JobConfirmTranslate, count: number): string {
  return count === 1 ? jobConfirmText(t, 'oneJob') : jobConfirmText(t, 'manyJobs', { count: String(count) });
}

/**
 * Delete several jobs at once — the job list's group action. The server's
 * delete tears a job down whatever it is doing, so a running job in the
 * selection is stopped first (the message says so) rather than skipped.
 *
 * `deleteJob` never rejects, so whether each one went is read back from the
 * store: a deleted job is gone from it. Any that are left are reported in one
 * notice, never one per job.
 */
export function deleteJobsConfirm(jobIds: readonly string[], t: JobConfirmTranslate): JobConfirm {
  const ids = [...jobIds];
  const jobs = jobCountText(t, ids.length);
  const store = useJobStore.getState();
  const anyRunning = ids.some((id) => {
    const status = store.jobs.get(id)?.status;
    return status != null && status !== 'completed';
  });
  return {
    title: jobConfirmText(t, 'deleteJobsTitle', { jobs }),
    message: jobConfirmText(t, anyRunning ? 'deleteJobsRunning' : 'deleteJobsMessage', { jobs }),
    danger: true,
    failureMessage: jobConfirmText(t, 'actionFailed'),
    onConfirm: async () => {
      await Promise.all(ids.map((id) => useJobStore.getState().deleteJob(id)));
      const left = useJobStore.getState().jobs;
      const failed = ids.filter((id) => left.has(id)).length;
      if (failed > 0) {
        return {
          title: jobConfirmText(t, 'deleteJobsTitle', { jobs }),
          message: jobConfirmText(t, 'deleteJobsFailed', { failed: String(failed), jobs }),
        };
      }
    },
  };
}

/**
 * Archive (or bring back) several jobs at once — the job list's group action.
 * Each change is optimistic, so the rows leave the list on the click; any the
 * server refused roll back and are reported in one queued notice.
 */
export async function setJobsArchived(jobIds: readonly string[], archived: boolean, t: JobConfirmTranslate): Promise<void> {
  const results = await Promise.all(jobIds.map((id) => useJobStore.getState().setJobArchived(id, archived)));
  const failed = results.filter((ok) => !ok).length;
  if (failed === 0) return;
  const notice: ConfirmNotice = {
    title: jobConfirmText(t, archived ? 'archiveJobsTitle' : 'unarchiveJobsTitle'),
    message: jobConfirmText(t, 'archiveJobsFailed', { failed: String(failed), jobs: jobCountText(t, jobIds.length) }),
  };
  useJobNoticeStore.setState((s) => ({ notices: [...s.notices, notice] }));
}

/**
 * Delete a job that has no agent run (a task waiting in Pending, or one left
 * in Archived). The server soft-deletes it and broadcasts the removal; a
 * refusal (not its creator, no `manage_todos`) comes back as the failure notice.
 */
export function deleteTaskConfirm(todoId: string, t: JobConfirmTranslate): JobConfirm {
  return {
    title: jobConfirmText(t, 'deleteTaskTitle'),
    message: jobConfirmText(t, 'deleteTaskMessage'),
    danger: true,
    failureMessage: jobConfirmText(t, 'actionFailed'),
    onConfirm: async () => {
      if (!(await useTodoStore.getState().deleteTodo(todoId))) throw new Error('Delete refused');
    },
  };
}

/** After a terminal task status: offer to close the job that worked on it. */
export function closeAfterStatusConfirm(jobId: string, statusText: string, t: JobConfirmTranslate): JobConfirm {
  return {
    title: jobConfirmText(t, 'closeAfterStatusTitle', { status: statusText }),
    message: jobConfirmText(t, 'closeAfterStatusMessage'),
    danger: true,
    failureMessage: jobConfirmText(t, 'actionFailed'),
    onConfirm: async () => {
      await useJobStore.getState().endJob(jobId);
    },
  };
}

/**
 * The notices confirmed actions handed back, oldest first, waiting to be read.
 * A store rather than the dialog's own state: by the time an action answers,
 * the dialog that started it is long gone.
 */
export const useJobNoticeStore = create<{ notices: ConfirmNotice[] }>()(() => ({ notices: [] }));

/** The notice at the head of the queue, and how to dismiss it — for each host's notice dialog. */
export function dismissJobNotice(): void {
  useJobNoticeStore.setState((s) => ({ notices: s.notices.slice(1) }));
}

/** Runs a confirmed action on its own, and queues whatever notice it hands back. */
export async function runConfirmed(confirm: JobConfirm, statusOverride: TodoStatus | undefined, cleanup: WorktreeCleanupChoice): Promise<void> {
  let notice: void | ConfirmNotice;
  try {
    notice = await confirm.onConfirm(statusOverride, cleanup);
  } catch (error) {
    console.error(`[JobConfirmDialog] "${confirm.title}" failed:`, error);
    notice = { title: confirm.title, message: confirm.failureMessage };
  }
  if (notice) {
    const read = notice;
    useJobNoticeStore.setState((s) => ({ notices: [...s.notices, read] }));
  }
}

/**
 * How long End Session waits for the worktree verdict before giving up on it.
 * The probe runs a `git status` in the worktree; on a big checkout that can take
 * seconds. Past this, the dialog proceeds with no offer — never with a delete.
 */
export const CLEANUP_VERDICT_TIMEOUT_MS = 10_000;

/**
 * Why a worktree stays: the server's verdict, or — when there is none — why
 * the dialog never got one. A probe that timed out or never reached the
 * workspace says nothing about the worktree itself, and must not read as if it
 * did (a merged, clean worktree was reported "couldn't be confirmed as safe"
 * whenever a busy workspace answered after the deadline).
 */
export type WorktreeKeptWhy = WorktreeCleanupReason | 'timeout' | 'unreachable';

const KEPT_KEYS: Partial<Record<WorktreeKeptWhy, JobConfirmKey>> = {
  uncommitted: 'keptUncommitted',
  in_use: 'keptInUse',
  teardown_failed: 'keptTeardownFailed',
  unmerged: 'keptUnmerged',
  unknown: 'keptUnknown',
  base_branch: 'keptBaseBranch',
  no_worktree: 'keptNoWorktree',
  no_repo: 'keptNoRepo',
  timeout: 'keptTimeout',
  unreachable: 'keptUnreachable',
};

/** Why a worktree cleanup didn't (or won't) happen, in the user's terms. */
export function worktreeKeptNotice(why: WorktreeKeptWhy | null, t: JobConfirmTranslate): string {
  return jobConfirmText(t, (why && KEPT_KEYS[why]) || 'keptDefault');
}

/**
 * Whether this job's worktree can go with the session — the SERVER's verdict.
 *   'none'    → nothing to ask (no worktree); no slot rendered, Confirm live.
 *   'pending' → asked, waiting; the slot shows a placeholder and Confirm is
 *               held, so nobody can confirm before the choice exists (and the
 *               checkbox can't land on a dialog that already looks final).
 *   'offered' → safe: the checkbox, ticked.
 *   'discardable' → not safe, but only the job's own work (unmerged commits,
 *               uncommitted changes) stands in the way: the checkbox, UNticked —
 *               ticking it discards that work.
 *   'kept'    → not safe (in use, base branch…), or no verdict at all
 *               (probe failed or timed out): the slot says which, in the
 *               same place, so nothing jumps.
 */
export type WorktreeCleanupState =
  | { state: 'none' }
  | { state: 'pending' }
  | { state: 'offered'; verdict: WorktreeCleanupVerdict }
  | { state: 'discardable'; verdict: WorktreeCleanupVerdict }
  | { state: 'kept'; why: WorktreeKeptWhy };

/** Whether the dialog's checkbox starts ticked: only when nothing can be lost. */
export function cleanupTickedByDefault(cleanup: WorktreeCleanupState): boolean {
  return cleanup.state === 'offered';
}

/** What confirming with the checkbox `ticked` asks for, given the verdict. */
export function worktreeCleanupChoice(cleanup: WorktreeCleanupState, ticked: boolean): WorktreeCleanupChoice {
  if (!ticked) return 'keep';
  if (cleanup.state === 'offered') return 'if_safe';
  if (cleanup.state === 'discardable') return 'discard';
  return 'keep';
}

/** The checkbox's parenthetical: why the worktree may go, or what goes with it. */
export function worktreeCleanupDetail(verdict: WorktreeCleanupVerdict, t: JobConfirmTranslate): string {
  const vars = { branch: verdict.branch ?? '' };
  switch (verdict.reason) {
    case 'merged': return jobConfirmText(t, 'branchMerged', vars);
    case 'uncommitted': return jobConfirmText(t, 'branchUncommitted', vars);
    case 'unmerged': return jobConfirmText(t, 'branchUnmerged', vars);
    default: return jobConfirmText(t, 'branchNoCommits', vars);
  }
}

/**
 * Ask the server whether this job's worktree could be cleaned up. The verdict
 * is the SERVER's — the dialog never derives "merged" for itself, so the
 * checkbox and the close path can't disagree. Anything short of an explicit
 * `safe` means no ticked offer; only an explicit `discardable` gets the unticked
 * one, and the worktree survives unless the user ticks it.
 *
 * `onAsk` fires each time a new probe starts (hosts reset their checkbox).
 */
export function useWorktreeCleanupVerdict(
  jobId: string | undefined,
  offer: boolean | undefined,
  onAsk?: () => void,
): WorktreeCleanupState {
  const [cleanup, setCleanup] = useState<WorktreeCleanupState>({ state: 'none' });
  useEffect(() => {
    if (!offer || !jobId) { setCleanup({ state: 'none' }); return; }
    const job = useJobStore.getState().getJob(jobId);
    if (!job?.gitWorktreePath) { setCleanup({ state: 'none' }); return; }
    let settled = false;
    onAsk?.();
    setCleanup({ state: 'pending' });
    const settle = (next: WorktreeCleanupState) => { if (!settled) { settled = true; setCleanup(next); } };
    // The probe runs a `git status` in the worktree; on a big checkout that can
    // be slow, and a hung request must not hold End Session hostage. Past the
    // deadline the answer is "unknown" — which is never permission.
    const deadline = setTimeout(() => settle({ state: 'kept', why: 'timeout' }), CLEANUP_VERDICT_TIMEOUT_MS);
    void (async () => {
      try {
        const verdict = await serverBridge()?.jobs?.worktreeCleanupVerdict?.(jobId);
        if (!verdict) settle({ state: 'kept', why: 'unreachable' });
        else if (verdict.safe) settle({ state: 'offered', verdict });
        // `=== true`: a server that predates the field never offers a discard.
        else if (verdict.discardable === true) settle({ state: 'discardable', verdict });
        else settle({ state: 'kept', why: verdict.reason });
      } catch {
        settle({ state: 'kept', why: 'unreachable' });
      } finally {
        clearTimeout(deadline);
      }
    })();
    return () => { settled = true; clearTimeout(deadline); };
    // `onAsk` is a notification, not an input: a new identity must not re-probe.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId, offer]);
  return cleanup;
}
