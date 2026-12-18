/**
 * JobBulkContextMenu — the right-click menu for several selected job rows
 * (Shift/Ctrl-click in the Jobs list: navbar/jobSelection.ts).
 *
 *   - Merge N jobs                      → `mergeJobs`, one after another
 *   - Archive N jobs / Unarchive N jobs → `setJobsArchived`
 *   - Delete N jobs                     → confirmed through the shared
 *                                         `JobConfirmDialog` (`deleteJobsConfirm`)
 *
 * Each item acts on the selected jobs the viewer may do it to — the same rules
 * the one-job menu (JobContextMenu) applies row by row, so selecting a row
 * never grants an action its own menu would not offer. The count on each item
 * is how many it will touch. Delete is the exception the group menu makes on
 * purpose: the one-job menu offers End Session for a running job and Delete
 * only once it has ended, while a group delete takes the running ones too —
 * the server's delete tears a job down whatever it is doing, and the confirm
 * says they are stopped first.
 *
 * Merge takes only the selected jobs that are waiting to be merged (the Jobs
 * list's "Not merged" — `useJobsWaitingToMerge`) AND whose job header would
 * offer Merge right now (`jobMergeTarget`: an open, ready pull request not
 * already in base). The rest of the selection is left alone. It needs
 * `manage_project`, as the server's merge route does.
 *
 * Like JobContextMenu, it must stay mounted until it calls `onClose`; `onDone`
 * fires once an action has been carried out (a cancelled delete is not), so
 * the host can drop the selection.
 */

import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { Job } from '@runhq/server-protocol';
import {
  deleteJobsConfirm,
  isJobPerson,
  jobCountText,
  jobMergeTarget,
  mayInstructJob,
  mergeJobs,
  setJobsArchived,
  useAuthStore,
  useBranchStatusStore,
  useHasPermission,
  useIsAdmin,
  useJobStore,
  type JobConfirm,
  type JobLifecycleOp,
  type JobMergeTarget,
} from '@runhq/ui';
import { Archive, ArchiveRestore, GitMerge, Trash2 } from 'lucide-react';
import { useJobsWaitingToMerge } from '../../hooks/useToolCounts';
import { CtxBtn } from './JobContextMenu';
import { JobConfirmDialog } from './JobConfirmDialog';

export interface JobBulkContextMenuTarget {
  x: number;
  y: number;
  /** The selected jobs, in on-screen order. */
  jobIds: readonly string[];
}

export interface BulkJobRights { me: string | null; admin: boolean; manageJobs: boolean; manageProject: boolean }

/** What deciding Merge needs: the jobs waiting to be merged, and the branch caches. */
export interface BulkMergeSources {
  waiting: ReadonlySet<string>;
  caches: Parameters<typeof jobMergeTarget>[1];
}

export interface BulkJobActions {
  merge: JobMergeTarget[];
  archive: string[];
  unarchive: string[];
  remove: string[];
}

/**
 * Which of `jobs` each group action may touch, by the one-job menu's rules:
 * a job's lifecycle is its own people's or `manage_jobs`' (useMayManageJob),
 * another member's browser job is theirs alone (mayInstructJob), deleting
 * needs `manage_jobs` even on one's own job, and a job already being ended or
 * deleted from this client is left to that request. Merge is a project
 * action, not the job's lifecycle: `manage_project`, on a job waiting to be
 * merged whose pull request its header would merge now.
 */
export function bulkJobActions(
  jobs: readonly Job[],
  rights: BulkJobRights,
  pendingLifecycle: ReadonlyMap<string, JobLifecycleOp>,
  mergeSources: BulkMergeSources,
): BulkJobActions {
  const out: BulkJobActions = { merge: [], archive: [], unarchive: [], remove: [] };
  for (const job of jobs) {
    if ((rights.admin || rights.manageProject) && !pendingLifecycle.has(job.id) && mergeSources.waiting.has(job.id)) {
      const target = jobMergeTarget(job, mergeSources.caches);
      if (target) out.merge.push(target);
    }
    const manage = rights.admin || rights.manageJobs || isJobPerson(job, rights.me);
    if (!manage || !mayInstructJob(job, rights.me)) continue;
    if (job.archivedAt != null) out.unarchive.push(job.id); else out.archive.push(job.id);
    if ((rights.admin || rights.manageJobs) && !pendingLifecycle.has(job.id)) out.remove.push(job.id);
  }
  return out;
}

export const JobBulkContextMenu: React.FC<{
  target: JobBulkContextMenuTarget;
  /** The menu, and any confirmation it opened, is done. */
  onClose: () => void;
  /** An action was chosen: the selection has been acted on. */
  onDone: () => void;
}> = ({ target, onClose, onDone }) => {
  const { t } = useTranslation('sidebar');
  const me = useAuthStore((s) => s.user?.id) ?? null;
  const admin = useIsAdmin();
  const manageJobs = useHasPermission('manage_jobs');
  const manageProject = useHasPermission('manage_project');
  const jobsMap = useJobStore((s) => s.jobs);
  const pendingLifecycle = useJobStore((s) => s.pendingLifecycle);
  const pulls = useBranchStatusStore((s) => s.pulls);
  const branches = useBranchStatusStore((s) => s.branches);
  const jobs = useMemo(() => target.jobIds.flatMap((id) => {
    const job = jobsMap.get(id);
    return job ? [job] : [];
  }), [target.jobIds, jobsMap]);
  // A selection is made in one project's Jobs list.
  const waiting = useJobsWaitingToMerge(jobs[0]?.projectId ?? null);
  const actions = useMemo(
    () => bulkJobActions(jobs, { me, admin, manageJobs, manageProject }, pendingLifecycle, { waiting, caches: { pulls, branches } }),
    [jobs, me, admin, manageJobs, manageProject, pendingLifecycle, waiting, pulls, branches],
  );
  const [confirm, setConfirm] = useState<JobConfirm | null>(null);

  // Clamped into the viewport before paint, as the one-job menu is.
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: target.x, top: target.y });
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    const margin = 8;
    setPos({
      left: target.x + width + margin > window.innerWidth ? Math.max(margin, window.innerWidth - width - margin) : target.x,
      top: target.y + height + margin > window.innerHeight ? Math.max(margin, window.innerHeight - height - margin) : target.y,
    });
  }, [target.x, target.y]);

  const archive = (ids: string[], archived: boolean) => {
    void setJobsArchived(ids, archived, t);
    onDone();
    onClose();
  };

  const merge = () => {
    void mergeJobs(actions.merge, t);
    onDone();
    onClose();
  };

  const nothing = actions.merge.length === 0 && actions.archive.length === 0 && actions.unarchive.length === 0 && actions.remove.length === 0;

  return createPortal(
    <>
      {!confirm && (
        <>
          <div className="fixed inset-0 z-50" onClick={onClose} onContextMenu={(e) => { e.preventDefault(); onClose(); }} />
          <div
            ref={menuRef}
            role="menu"
            aria-label={`${target.jobIds.length} selected`}
            className="fixed bg-slate-800 rounded-xl shadow-xl border border-slate-700 py-1.5 z-50 min-w-[11rem]"
            style={{ left: pos.left, top: pos.top }}
          >
            <div className="px-3 pt-0.5 pb-1.5 text-xs text-slate-400">{target.jobIds.length} selected</div>
            {actions.merge.length > 0 && (
              <CtxBtn
                icon={<GitMerge className="w-3.5 h-3.5" />}
                label={`Merge ${jobCountText(t, actions.merge.length)}`}
                onClick={merge}
              />
            )}
            {actions.archive.length > 0 && (
              <CtxBtn
                icon={<Archive className="w-3.5 h-3.5" />}
                label={`Archive ${jobCountText(t, actions.archive.length)}`}
                onClick={() => archive(actions.archive, true)}
              />
            )}
            {actions.unarchive.length > 0 && (
              <CtxBtn
                icon={<ArchiveRestore className="w-3.5 h-3.5" />}
                label={`Unarchive ${jobCountText(t, actions.unarchive.length)}`}
                onClick={() => archive(actions.unarchive, false)}
              />
            )}
            {actions.remove.length > 0 && (
              <CtxBtn
                icon={<Trash2 className="w-3.5 h-3.5" />}
                label={`Delete ${jobCountText(t, actions.remove.length)}`}
                danger
                onClick={() => {
                  const c = deleteJobsConfirm(actions.remove, t);
                  // Cancelling keeps the selection; only a confirmed delete has acted on it.
                  setConfirm({ ...c, onConfirm: (...args) => { onDone(); return c.onConfirm(...args); } });
                }}
              />
            )}
            {nothing && <CtxBtn icon={null} label="Nothing you can change" disabled onClick={() => {}} />}
          </div>
        </>
      )}
      {confirm && (
        <JobConfirmDialog confirm={confirm} onDone={onClose} />
      )}
    </>,
    document.body,
  );
};
