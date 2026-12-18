/**
 * JobConfirmDialog — the confirmation behind a job's lifecycle actions.
 *
 * One definition for every surface that ends or deletes a job: the job row's
 * right-click menu (JobContextMenu) and the open job's header — its [⋯] menu
 * and its close button (JobView). They used to differ: the header's close
 * asked a bare "Close this job?" and could neither clean up the worktree nor
 * set the task's status on the way out, which only the right-click menu could.
 *
 * The dialog owns the confirm (with the server's worktree verdict and, when a
 * task is linked, the "End & set status to" split-button). `onDone` fires the
 * moment it is answered — cancelled or confirmed — and NOT when the action it
 * started finishes: ending a session or deleting a job can take a while, and
 * whatever hosted the dialog (the one right-click menu a job list has, the
 * open job's header) must be free again at once. The action runs on by itself
 * — its job's row shows it in flight (`useJobLifecycleOp`) — and any notice it
 * hands back is shown by the one {@link JobNoticeHost} the page mounts, which
 * outlives the menu, the job view, and the job itself.
 */

import React, { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import {
  dismissJobNotice,
  runConfirmed,
  useJobNoticeStore,
  useJobStore,
  useProjectStore,
  useWorktreeCleanupVerdict,
  cleanupTickedByDefault,
  worktreeCleanupChoice,
  worktreeCleanupDetail,
  jobConfirmText,
  worktreeKeptNotice,
} from '@runhq/ui';
import { useTodoStore } from '../../stores/todoStore';
import type { TodoStatus } from '@runhq/server-protocol';
import type { JobConfirm } from '@runhq/ui';
import { buildTodoStatusOptions, StatusOptionRow, STATUS_MENU_CLASS, type DeployEnvLite, type TodoStatusOption } from '../TodoView.constants';
import { EditorButton } from '../users/crmControls';
import { ChevronDown, Loader } from 'lucide-react';

// Stable empty reference so the project-store selector never returns a fresh array.
const EMPTY_ENVIRONMENTS: DeployEnvLite[] = [];

// Existing i18n keys for the base lifecycle phases (the `sidebar` namespace).
// The dynamic per-env "Deployed → <env>" rows have no translation key, so they
// fall back to the English meta label.
const STATUS_LABEL_KEYS: Record<string, string> = {
  pending: 'statusPending',
  planned: 'statusPlanned',
  in_progress: 'statusInProgress',
  done: 'statusDone',
  reviewed: 'statusReviewed',
  merged: 'statusMerged',
  cancelled: 'statusCancelled',
};

export function statusLabel(opt: TodoStatusOption, t: (key: string) => string): string {
  const key = STATUS_LABEL_KEYS[opt.value];
  return key ? t(key) : opt.label;
}

// The confirm builders, the notice queue and the worktree verdict are shared
// with the app (packages/ui/src/jobs/jobConfirm.ts); this module draws them.
export {
  endSessionConfirm,
  deleteJobConfirm,
  closeAfterStatusConfirm,
  useJobNoticeStore,
} from '@runhq/ui';
export type { ConfirmNotice, JobConfirm } from '@runhq/ui';

/**
 * Shows the notices confirmed job actions hand back, one at a time. Mount ONCE
 * per page, next to the other page-level dialogs: every JobConfirmDialog's
 * notices land here.
 */
export const JobNoticeHost: React.FC = () => {
  const notice = useJobNoticeStore((s) => s.notices[0]);
  if (!notice) return null;
  const dismiss = dismissJobNotice;
  return createPortal(
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60" onClick={dismiss}>
      <div role="dialog" aria-modal="true" className="bg-slate-800 rounded-xl shadow-xl w-full max-w-sm mx-4 border border-slate-700" onClick={(e) => e.stopPropagation()}>
        <div className="px-5 pt-5 pb-4">
          <h3 className="text-[15px] font-semibold text-slate-100">{notice.title}</h3>
          <p className="mt-1 text-[13px] text-slate-300" data-testid="cleanup-notice">{notice.message}</p>
        </div>
        <div className="flex justify-end px-5 pb-5">
          <EditorButton primary autoFocus onClick={dismiss}>
            OK
          </EditorButton>
        </div>
      </div>
    </div>,
    document.body,
  );
};

export const JobConfirmDialog: React.FC<{
  confirm: JobConfirm;
  /** Cancelled or confirmed — the action, if confirmed, is already running on its own. */
  onDone: () => void;
}> = ({ confirm, onDone }) => {
  const { t } = useTranslation('sidebar');
  // Set by the first confirm, so a double click can't start the action twice
  // in the moment before the host unmounts the dialog.
  const confirmed = useRef(false);
  const [statusDropdownOpen, setStatusDropdownOpen] = useState(false);

  const linkedJob = useJobStore((s) => (confirm.jobId ? s.jobs.get(confirm.jobId) : undefined));
  const linkedTodo = useTodoStore((s) => (linkedJob?.todoId ? s.todos.get(linkedJob.todoId) : undefined));
  const environments = useProjectStore((s) =>
    (linkedJob?.projectId ? s.projects.get(linkedJob.projectId)?.deployConfig?.environments : undefined) ?? EMPTY_ENVIRONMENTS,
  ) as DeployEnvLite[];
  const statusOptions = buildTodoStatusOptions(environments);

  // Whether this job's worktree can go with the session — the SERVER's verdict
  // (see useWorktreeCleanupVerdict). Until the user touches the checkbox it
  // follows the verdict: ticked when nothing can be lost, unticked when the
  // job's own work would go with it. A fresh probe resets it.
  const [ticked, setTicked] = useState<boolean | null>(null);
  const cleanup = useWorktreeCleanupVerdict(confirm.jobId, confirm.offerWorktreeCleanup, () => setTicked(null));
  const cleanupChecked = ticked ?? cleanupTickedByDefault(cleanup);

  // Start the action and hand the host back its slot at once.
  const run = (statusOverride?: TodoStatus) => {
    if (confirmed.current || cleanup.state === 'pending') return;
    confirmed.current = true;
    void runConfirmed(confirm, statusOverride, worktreeCleanupChoice(cleanup, cleanupChecked));
    onDone();
  };

  // The split-button is End Session's alone, and only when a task is linked.
  const offerStatus = !!confirm.offerStatus && !!linkedTodo;
  const confirmTone = confirm.danger ? 'bg-red-300 hover:bg-red-200' : 'bg-blue-300 hover:bg-blue-200';

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60"
      onClick={onDone}
      onKeyDown={(e) => { if (e.key === 'Escape') onDone(); }}
    >
      <div role="dialog" aria-modal="true" aria-label={confirm.title} className="bg-slate-800 rounded-xl shadow-xl w-full max-w-sm mx-4 border border-slate-700" onClick={(e) => e.stopPropagation()}>
        <div className="px-5 pt-5 pb-4">
          <h3 className="text-[15px] font-semibold text-slate-100">{confirm.title}</h3>
          <p className="mt-1 text-[13px] text-slate-400">{confirm.message}</p>
          {cleanup.state === 'pending' && (
            <p className="mt-3 flex items-center gap-2 text-xs text-slate-400" data-testid="cleanup-pending">
              <Loader className="w-3 h-3 animate-spin" /> Checking whether the worktree can be deleted too…
            </p>
          )}
          {(cleanup.state === 'offered' || cleanup.state === 'discardable') && (
            <label className="mt-3 flex items-start gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                data-testid="cleanup-worktree"
                checked={cleanupChecked}
                onChange={(e) => setTicked(e.target.checked)}
                className="mt-0.5 accent-red-500"
              />
              <span className="text-xs text-slate-300">
                {jobConfirmText(t, 'alsoDeleteWorktree')}{' '}
                <span className="text-slate-400">({worktreeCleanupDetail(cleanup.verdict, t)})</span>
                <span className="block text-slate-500">
                  {jobConfirmText(t, cleanup.state === 'discardable' ? 'worktreeDiscardNote' : 'worktreeDeleteNote')}
                </span>
              </span>
            </label>
          )}
          {cleanup.state === 'kept' && (
            <p className="mt-3 text-xs text-slate-400" data-testid="cleanup-kept">
              {worktreeKeptNotice(cleanup.why, t)}
            </p>
          )}
        </div>
        <div className="flex justify-end gap-2 px-5 pb-5">
          <EditorButton onClick={onDone}>
            Cancel
          </EditorButton>
          {offerStatus ? (
            <div className="relative">
              <div className="inline-flex items-stretch">
                <button
                  autoFocus
                  disabled={cleanup.state === 'pending'}
                  onClick={() => run()}
                  className={`h-8 px-3.5 text-xs font-semibold text-slate-950 rounded-l-lg transition-colors disabled:opacity-50 disabled:cursor-wait ${confirmTone}`}
                >
                  Confirm
                </button>
                <div className="w-px bg-slate-950/20" />
                <button
                  disabled={cleanup.state === 'pending'}
                  onClick={() => setStatusDropdownOpen(!statusDropdownOpen)}
                  aria-label="End and set the task status"
                  className={`flex h-8 items-center px-2 rounded-r-lg text-slate-950/80 hover:text-slate-950 transition-colors disabled:opacity-50 disabled:cursor-wait ${confirmTone}`}
                >
                  <ChevronDown className={`w-3.5 h-3.5 transition-transform ${statusDropdownOpen ? 'rotate-180' : ''}`} />
                </button>
              </div>
              {statusDropdownOpen && (
                <div className={`absolute bottom-full right-0 mb-1 z-50 ${STATUS_MENU_CLASS}`}>
                  <div className="px-3 py-1.5 text-xs font-medium text-slate-400 whitespace-nowrap">
                    End and set the task to
                  </div>
                  {statusOptions.map((s) => (
                    <button
                      key={s.value}
                      onClick={() => run(s.value as TodoStatus)}
                      className="w-full flex items-center gap-2 px-3 py-1.5 text-[13px] text-slate-200 hover:bg-slate-600/60 transition-colors"
                    >
                      <StatusOptionRow option={s} label={statusLabel(s, t)} />
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <button
              autoFocus
              disabled={cleanup.state === 'pending'}
              onClick={() => run()}
              className={`h-8 px-3.5 text-xs font-semibold text-slate-950 rounded-lg transition-colors disabled:opacity-50 disabled:cursor-wait ${confirmTone}`}
            >
              Confirm
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
};

export default JobConfirmDialog;
