/**
 * JobsSidebarRow — one job in the Jobs-tab sidebar list.
 *
 * Split out of `JobsSidebar` and memoized because the list is long (hundreds
 * of jobs on a busy project) and every row carries its own badges and store
 * subscriptions. The sidebar re-renders for reasons that touch no row at all
 * — a drag indicator moving between two rows, the context menu opening, a
 * presence tick — and before this split each of those re-rendered every row.
 * During a drag, where Chrome fires `dragover` on every pointer move, that
 * was enough to freeze the client.
 *
 * The contract that keeps the memo effective: every prop is either a
 * primitive, a store object that only changes when the job itself changes,
 * or a callback whose identity is stable across sidebar renders. Row-specific
 * facts (group, index) travel as arguments to those callbacks rather than as
 * per-row closures.
 */

import React from 'react';
import { Archive } from 'lucide-react';
import type { Job } from '@runhq/server-protocol';
import { describeJobArchiveReason } from '@runhq/server-protocol';
import { useJobLifecycleOp, useMayManageJob, useTodoStore } from '@runhq/ui';
import { AvatarStack } from '../Avatar';
import type { JobHumanUser } from '../../hooks/useJobHumanUsers';
import { InstantTooltip, JobStatusIcon } from '../sidebar/jobListParts';
import { JobRowBadges } from '../sidebar/JobRowBadges';
import { JobOriginIcon } from '../sidebar/JobOriginIcon';
import { JobLifecycleBadge } from '../sidebar/JobLifecycleBadge';
import { RUNHQ_FONT_SIZE } from '../../constants';
import { jobRowTarget } from './jobDropTargets';
import { JobEngagement } from './TaskRow';
import { clickModifiers, type JobClickModifiers } from './jobSelection';

export interface JobsSidebarRowProps {
  job: Job;
  /** The agent's display name, the fallback when the job has none of its own. */
  agentName: string | null;
  /** Where the row sits in the grouped list — what the drag handlers need to
   *  know about it. Two primitives rather than one object so the memo holds. */
  groupKey: string;
  index: number;
  /** Href for the row link, or null when the server id is not known yet. */
  href: string | null;
  selected: boolean;
  /** Part of a Shift/Ctrl-click multi-selection (navbar/jobSelection.ts). */
  multiSelected: boolean;
  /** This row is the one being dragged — drawn dimmed under the cursor. */
  dragged: boolean;
  /** A finger is holding this row: it is lifted, and moving drags it. */
  lifted: boolean;
  /** Humans currently viewing the job (presence), or undefined when none. */
  viewers: JobHumanUser[] | undefined;
  /** Non-null while this row's inline rename is open: the draft name. */
  renamingName: string | null;
  /** A click on the row, with the modifiers held (Shift: range, Ctrl/⌘: toggle). */
  onSelect: (jobId: string, mods: JobClickModifiers) => void;
  onDragStart: (e: React.DragEvent, job: Job, groupKey: string, index: number) => void;
  onDragOver: (e: React.DragEvent, groupKey: string, index: number) => void;
  onDragEnd: (e: React.DragEvent) => void;
  /** A right-click on the row. `mayManage`: the viewer may run this job's lifecycle (its one-job menu). */
  onContextMenu: (e: React.MouseEvent, job: Job, displayName: string, mayManage: boolean) => void;
  onRenameStart: (job: Job, displayName: string) => void;
  onRenameChange: (jobId: string, name: string) => void;
  onRenameSubmit: (jobId: string, name: string) => void;
  onRenameCancel: () => void;
}

/**
 * The selected row: a quiet fill and an accent edge, the way every rail in the
 * app marks where you are (components/shell/ChannelPane.tsx).
 */
const SELECTED_ROW = 'bg-slate-700/80 font-medium text-slate-100 shadow-[inset_2px_0_0_rgb(var(--blue-300))]';
const IDLE_ROW = 'text-slate-300 hover:bg-slate-700/50 hover:text-slate-100';
/** A row in a multi-selection: one tint for the whole group, the open job keeping its edge. */
const MULTI_ROW = 'bg-blue-400/20 text-slate-100';
const OPEN_EDGE = 'shadow-[inset_2px_0_0_rgb(var(--blue-300))]';

const JobsSidebarRowImpl: React.FC<JobsSidebarRowProps> = ({
  job,
  agentName,
  groupKey,
  index,
  href,
  selected,
  multiSelected,
  dragged,
  lifted,
  viewers,
  renamingName,
  onSelect,
  onDragStart,
  onDragOver,
  onDragEnd,
  onContextMenu,
  onRenameStart,
  onRenameChange,
  onRenameSubmit,
  onRenameCancel,
}) => {
  const displayName = job.name || agentName || 'Session';
  // Being ended or deleted by this client: the row says so until it answers.
  const lifecycleOp = useJobLifecycleOp(job.id);
  const mayManage = useMayManageJob(job);
  const votes = useTodoStore((s) => (job.todoId ? s.todos.get(job.todoId)?.upvotes ?? 0 : 0));
  return (
    <li
      draggable
      onDragStart={(e) => onDragStart(e, job, groupKey, index)}
      onDragOver={(e) => onDragOver(e, groupKey, index)}
      onDragEnd={onDragEnd}
      // Where a finger's drag finds the row under it (useTouchHoldDrag).
      {...jobRowTarget({ jobId: job.id, groupKey, index })}
      // A hold on the row is the app's — its menu, then a drag — not iOS's
      // link preview of the href.
      className={`${dragged ? 'opacity-50' : ''} ${lifted ? 'rounded-md bg-slate-700/60 ring-1 ring-blue-300/60' : ''} cursor-grab active:cursor-grabbing [-webkit-touch-callout:none]`}
    >
      {renamingName != null ? (
        <div className={`mx-1.5 flex items-center gap-2 px-2 py-1 rounded-md ${selected ? SELECTED_ROW : ''}`}>
          <JobStatusIcon status={job.status} statusSummary={job.statusSummary} activeModality={job.activeModality} className="w-3.5 h-3.5" />
          <JobOriginIcon origin={job.origin} />
          <input
            value={renamingName}
            onChange={(e) => onRenameChange(job.id, e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') onRenameSubmit(job.id, renamingName);
              if (e.key === 'Escape') onRenameCancel();
            }}
            onBlur={() => onRenameSubmit(job.id, renamingName)}
            aria-label="Job name"
            className="flex-1 h-7 rounded-md border border-blue-300 bg-slate-900 px-1.5 text-slate-100 outline-none min-w-0"
            style={{ fontSize: RUNHQ_FONT_SIZE }}
            autoFocus
          />
        </div>
      ) : (
        <a
          href={href ?? '#'}
          onClick={(e) => { e.preventDefault(); onSelect(job.id, clickModifiers(e)); }}
          // Shift-click draws a range of rows, not a text selection across them.
          onMouseDown={(e) => { if (e.shiftKey) e.preventDefault(); }}
          onDoubleClick={mayManage ? () => onRenameStart(job, job.name || agentName || '') : undefined}
          // The job's lifecycle (rename, pin, archive, end, delete) is its own people's whatever their roles, else
          // `manage_jobs` — the header's rule and the server's (requireJobPermission).
          // A selected row always answers: the group's menu acts only on what the viewer may change.
          onContextMenu={mayManage || multiSelected ? (e) => onContextMenu(e, job, displayName, mayManage) : undefined}
          data-multiselected={multiSelected ? 'true' : undefined}
          aria-current={selected ? 'true' : undefined}
          aria-busy={lifecycleOp ? true : undefined}
          className={`mx-1.5 flex items-center gap-2 px-2.5 py-1.5 rounded-md transition-colors text-left ${
            multiSelected ? `${MULTI_ROW} ${selected ? OPEN_EDGE : ''}` : selected ? SELECTED_ROW : IDLE_ROW
          }`}
          draggable={false}
        >
          <JobStatusIcon status={job.status} statusSummary={job.statusSummary} activeModality={job.activeModality} className="w-3.5 h-3.5" />
          {job.archivedAt != null && (
            // An archived job reaches the list either as the SELECTED job — a
            // deep link (a todo's "View Process", a notification) opened it —
            // or under the Archived section. Either way the row has to answer
            // the question the archive raises: WHY did this job disappear?
            // `archiveReason` is what the archiver recorded at the time, so the
            // answer is the real one rather than a guess from the timestamp.
            <InstantTooltip label={describeJobArchiveReason(job.archiveReason)}>
              <Archive className="w-3.5 h-3.5 shrink-0 text-slate-500" aria-label="Archived job" />
            </InstantTooltip>
          )}
          {/* A tool's job, not a person's: the tool's icon, right before the name. */}
          <JobOriginIcon origin={job.origin} />
          <span className={`truncate flex-1 ${lifecycleOp ? 'opacity-60' : ''}`} style={{ fontSize: RUNHQ_FONT_SIZE }}>{displayName}</span>
          {lifecycleOp && <JobLifecycleBadge op={lifecycleOp} />}
          {viewers && <AvatarStack users={viewers} />}
          {job.todoId && <JobEngagement todoId={job.todoId} votes={votes} />}
          <JobRowBadges projectId={job.projectId} gitBranch={job.gitBranch} todoId={job.todoId ?? null} pinned={job.pinnedAt != null} />
        </a>
      )}
    </li>
  );
};

export const JobsSidebarRow = React.memo(JobsSidebarRowImpl);
