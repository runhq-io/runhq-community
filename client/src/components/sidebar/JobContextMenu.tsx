/**
 * JobContextMenu — the right-click menu for a job row.
 *
 * Extracted from the legacy desktop/mobile sidebar so it and the Jobs-tab
 * `JobsSidebar` shared a SINGLE definition (the same extraction pattern as
 * `jobListParts` and `QuickTaskModal`). Behavior is unchanged from that
 * original copy:
 *
 *   - Rename            → delegates to the host via `onRename` (the host owns
 *                         the inline rename input on its job row)
 *   - Pin / Unpin       → `setJobPinned`; a pinned job is never closed
 *                         automatically (reaper / post-deploy auto-close)
 *   - Archive / Unarchive → `setJobArchived`; Unarchive is the way back from a
 *                         job an automatic sweep took out of the list, which
 *                         until it existed could only be reached by deep link,
 *                         however long it has been done or deployed
 *   - Update Status     → hover submenu (only when the job is linked to a todo);
 *                         terminal statuses then offer to close the process
 *   - End Session       → active jobs; confirm modal with an optional
 *                         "End & set status to" split-button when a todo is linked
 *   - Delete            → completed jobs; confirm + guarded worktree cleanup, like End session
 *   - "Ending…" / "Deleting…" → in place of those two while this client's
 *                         request for the job is still out (disabled)
 *
 * The confirmations are the shared {@link JobConfirmDialog} — the open job's
 * header offers the same End Session / Delete through it. The component must
 * stay MOUNTED until it calls `onClose`: the menu itself hides while a
 * confirmation is showing. It calls `onClose` as soon as the confirmation is
 * answered, not when the action finishes, so the host's one menu slot is free
 * for the next job straight away (ending several jobs in a row).
 */

import React, { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useAuthStore, useHasPermission, useIsAdmin, useJobLifecycleOp, useJobStore, useProjectStore } from '@runhq/ui';
import { mayInstructJob } from '../remoteBrowser/jobAccess';
import { useTodoStore } from '../../stores/todoStore';
import { isTerminalStatus } from '@runhq/server-protocol';
import { buildTodoStatusOptions, StatusOptionRow, STATUS_MENU_CLASS, type DeployEnvLite } from '../TodoView.constants';
import {
  JobConfirmDialog,
  closeAfterStatusConfirm,
  deleteJobConfirm,
  endSessionConfirm,
  statusLabel,
  type JobConfirm,
} from './JobConfirmDialog';
import { lifecycleOpLabel } from './JobLifecycleBadge';
import {
  Archive,
  ArchiveRestore,
  ChevronRight,
  Edit3,
  ListTodo,
  Loader,
  Pin,
  PinOff,
  Square,
  Trash2,
} from 'lucide-react';

// Stable empty reference so the project-store selector never returns a fresh array.
const EMPTY_ENVIRONMENTS: DeployEnvLite[] = [];

/** Shared context-menu item button, used by every context menu's items. */
export const CtxBtn: React.FC<{ icon: React.ReactNode; label: string; danger?: boolean; disabled?: boolean; onClick: () => void }> = ({ icon, label, danger, disabled, onClick }) => (
  <button
    onClick={onClick}
    disabled={disabled}
    className={`w-full flex items-center gap-2.5 px-3 py-1.5 text-[13px] text-left transition-colors hover:bg-slate-700/60 disabled:opacity-60 disabled:cursor-default disabled:hover:bg-transparent ${danger ? 'text-rose-300' : 'text-slate-200'}`}
  >
    {icon}
    <span>{label}</span>
  </button>
);

export interface JobContextMenuTarget {
  x: number;
  y: number;
  jobId: string;
  name: string;
  status: string;
  todoId?: string | null;
}

export interface JobContextMenuProps {
  target: JobContextMenuTarget;
  /** Called when the menu (and any confirmation it opened) is fully done. */
  onClose: () => void;
  /** Host shows its inline rename input for this job row. */
  onRename: (jobId: string, currentName: string) => void;
}

export const JobContextMenu: React.FC<JobContextMenuProps> = ({ target, onClose, onRename }) => {
  const { t } = useTranslation('sidebar');
  // Deploy environments of the linked job's project → one "Deployed → <env>" row each.
  const projectId = useJobStore((s) => (target.jobId ? s.jobs.get(target.jobId)?.projectId : undefined)) ?? null;
  const isPinned = useJobStore((s) => (s.jobs.get(target.jobId)?.pinnedAt ?? null) !== null);
  const isArchived = useJobStore((s) => (s.jobs.get(target.jobId)?.archivedAt ?? null) !== null);
  // Another member's browser job: only they rename, pin, archive or delete it; anyone with
  // the rights may still end its session.
  const me = useAuthStore((s) => s.user?.id) ?? null;
  const instruct = useJobStore((s) => mayInstructJob(s.jobs.get(target.jobId), me));
  // Deleting reaches past one person's work: `manage_jobs`, even on the member's own job (the server's rule).
  const manageJobs = useHasPermission('manage_jobs');
  const admin = useIsAdmin();
  const mayDelete = manageJobs || admin;
  // Already being ended or deleted from this client: nothing to confirm twice.
  const lifecycleOp = useJobLifecycleOp(target.jobId);
  const environments = useProjectStore((s) =>
    (projectId ? s.projects.get(projectId)?.deployConfig?.environments : undefined) ?? EMPTY_ENVIRONMENTS,
  ) as DeployEnvLite[];
  const statusOptions = buildTodoStatusOptions(environments);
  const [ctxStatusOpen, setCtxStatusOpen] = useState(false);
  // The confirmation an action opened. The menu hides while it shows, and the
  // dialog closes the whole menu once it is done.
  const [confirmModal, setConfirmModal] = useState<JobConfirm | null>(null);
  // Hides the menu the moment an async action starts (the component must stay
  // mounted so it can show its confirmation modal afterwards).
  const [menuHidden, setMenuHidden] = useState(false);

  // Clamp the menu into the viewport so jobs near the bottom/right edge don't
  // get their menu cut off. We measure the rendered menu and flip it up/left
  // (or just clamp) when it would overflow. Starts at the raw click point and
  // is corrected synchronously before paint via useLayoutEffect (no flicker).
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: target.x, top: target.y });

  // The "Update Status" flyout opens to the right of its row. When the parent
  // menu sits near the bottom/right edge, the flyout (7 status rows) would
  // overflow — flip it up (bottom-align) and/or to the left side as needed.
  const statusAnchorRef = useRef<HTMLDivElement>(null);
  const submenuRef = useRef<HTMLDivElement>(null);
  const [submenuPos, setSubmenuPos] = useState<{ vertical: 'top' | 'bottom'; horizontal: 'right' | 'left' }>({ vertical: 'top', horizontal: 'right' });

  useLayoutEffect(() => {
    if (!ctxStatusOpen) return;
    const anchor = statusAnchorRef.current;
    const menu = submenuRef.current;
    if (!anchor || !menu) return;
    const a = anchor.getBoundingClientRect();
    const m = menu.getBoundingClientRect();
    const margin = 8;
    setSubmenuPos({
      vertical: a.top + m.height + margin > window.innerHeight ? 'bottom' : 'top',
      horizontal: a.right + m.width + margin > window.innerWidth ? 'left' : 'right',
    });
  }, [ctxStatusOpen]);

  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const margin = 8;
    let left = target.x;
    let top = target.y;
    // Horizontal: if it would run past the right edge, anchor to the left of
    // the click instead; never go past the left edge.
    if (left + width + margin > window.innerWidth) {
      left = Math.max(margin, window.innerWidth - width - margin);
    }
    // Vertical: if it would run past the bottom edge, flip it above the click;
    // never go past the top edge.
    if (top + height + margin > window.innerHeight) {
      top = Math.max(margin, window.innerHeight - height - margin);
    }
    setPos({ left, top });
  }, [target.x, target.y, target.jobId]);

  const isActive = target.status && target.status !== 'completed';

  return createPortal(
    <>
      {!confirmModal && !menuHidden && (
        <>
          <div className="fixed inset-0 z-50" onClick={() => { setCtxStatusOpen(false); onClose(); }} />
          <div
            ref={menuRef}
            className="fixed bg-slate-800 rounded-xl shadow-xl border border-slate-700 py-1.5 z-50 min-w-[11rem]"
            style={{ left: pos.left, top: pos.top }}
          >
            {instruct && (
              <>
                <CtxBtn icon={<Edit3 className="w-3.5 h-3.5" />} label="Rename" onClick={() => { onRename(target.jobId, target.name); onClose(); }} />
                {isPinned ? (
                  <CtxBtn icon={<PinOff className="w-3.5 h-3.5" />} label="Unpin" onClick={() => { void useJobStore.getState().setJobPinned(target.jobId, false); onClose(); }} />
                ) : (
                  <CtxBtn icon={<Pin className="w-3.5 h-3.5" />} label="Pin" onClick={() => { void useJobStore.getState().setJobPinned(target.jobId, true); onClose(); }} />
                )}
                {isArchived ? (
                  <CtxBtn icon={<ArchiveRestore className="w-3.5 h-3.5" />} label="Unarchive" onClick={() => { void useJobStore.getState().setJobArchived(target.jobId, false); onClose(); }} />
                ) : (
                  <CtxBtn icon={<Archive className="w-3.5 h-3.5" />} label="Archive" onClick={() => { void useJobStore.getState().setJobArchived(target.jobId, true); onClose(); }} />
                )}
              </>
            )}
            {target.todoId && (
              <div
                ref={statusAnchorRef}
                className="relative"
                onMouseEnter={() => setCtxStatusOpen(true)}
                onMouseLeave={() => setCtxStatusOpen(false)}
              >
                <button className="w-full flex items-center gap-2.5 px-3 py-1.5 text-[13px] text-slate-200 hover:bg-slate-700/60">
                  <ListTodo className="w-3.5 h-3.5 text-slate-400" />
                  <span className="flex-1 text-left">Job status</span>
                  <ChevronRight className="w-3.5 h-3.5 text-slate-400" />
                </button>
                {ctxStatusOpen && (
                  <div
                    ref={submenuRef}
                    className={`absolute z-[60] ${submenuPos.horizontal === 'right' ? 'left-full pl-1' : 'right-full pr-1'}`}
                    style={submenuPos.vertical === 'top' ? { top: 0 } : { bottom: 0 }}
                  >
                    <div className={STATUS_MENU_CLASS}>
                      {statusOptions.map((s) => (
                        <button
                          key={s.value}
                          onClick={async () => {
                            const todoId = target.todoId!;
                            const jobId = target.jobId;
                            setCtxStatusOpen(false);
                            setMenuHidden(true);
                            try {
                              await useTodoStore.getState().updateTodo(todoId, { status: s.value });
                            } catch {
                              onClose();
                              return;
                            }
                            if (isTerminalStatus(s.value)) {
                              setConfirmModal(closeAfterStatusConfirm(jobId, statusLabel(s, t), t));
                            } else {
                              onClose();
                            }
                          }}
                          className="w-full flex items-center gap-2 px-3 py-1.5 text-[13px] text-slate-200 hover:bg-slate-600/60 transition-colors"
                        >
                          <StatusOptionRow option={s} label={statusLabel(s, t)} />
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
            {lifecycleOp ? (
              <CtxBtn icon={<Loader className="w-3.5 h-3.5 animate-spin" />} label={lifecycleOpLabel(lifecycleOp, t)} danger disabled onClick={() => {}} />
            ) : isActive && (
              <CtxBtn icon={<Square className="w-3.5 h-3.5" />} label={t('endSession')} danger onClick={() => setConfirmModal(endSessionConfirm(target.jobId, t))} />
            )}
            {!lifecycleOp && !isActive && instruct && mayDelete && (
              <CtxBtn icon={<Trash2 className="w-3.5 h-3.5" />} label="Delete" danger onClick={() => setConfirmModal(deleteJobConfirm(target.jobId, t))} />
            )}
          </div>
        </>
      )}

      {confirmModal && <JobConfirmDialog confirm={confirmModal} onDone={onClose} />}
    </>,
    document.body,
  );
};

export default JobContextMenu;
