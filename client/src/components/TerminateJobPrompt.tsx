import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { EditorButton } from './users/crmControls';
import type { Job } from '@runhq/server-protocol';
import { pushEscape, popEscape } from './TodoModalShell';

/**
 * Whether a job still has a session to end — the only case worth asking about
 * when its task is finished. A task keeps its job after the session ends (so it
 * can be continued), so "the task has a job" no longer means "something is
 * running"; a job not in the store (archived, not loaded) has nothing to end.
 */
export function isJobSessionLive(job: Pick<Job, 'status' | 'archivedAt'> | null | undefined): boolean {
  return !!job && job.status !== 'completed' && job.status !== 'closing' && job.archivedAt == null;
}

/**
 * "Task status updated → close its job?" confirmation.
 *
 * Shown when a task whose job is still live ({@link isJobSessionLive}) is moved
 * to a terminal status: the status change already applied, this only asks
 * whether to also close the job — end its session and archive it (`endJob`),
 * never delete it.
 * Self-contained (body portal, backdrop click, ESC via the shared escape stack,
 * Enter = confirm) so every task-detail surface — the Todo tab and the
 * page-level ViewTaskModal — renders identical behaviour from one source.
 */
export const TerminateJobPrompt: React.FC<{
  statusLabel: string;
  onKeepRunning: () => void;
  onCloseJob: () => void;
}> = ({ statusLabel, onKeepRunning, onCloseJob }) => {
  useEffect(() => {
    pushEscape(onKeepRunning);
    return () => popEscape(onKeepRunning);
  }, [onKeepRunning]);

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center"
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          onCloseJob();
        }
      }}
    >
      <div className="absolute inset-0 bg-black/60" onClick={onKeepRunning} />
      <div role="dialog" aria-modal="true" aria-labelledby="terminate-job-title" className="relative bg-slate-800 rounded-xl border border-slate-700 shadow-xl p-5 max-w-sm w-full mx-4">
        <h3 id="terminate-job-title" className="text-[15px] font-semibold text-slate-100 mb-1">Task moved to {statusLabel}</h3>
        <p className="text-[13px] text-slate-400 mb-5">Close the job too?</p>
        <div className="flex gap-2 justify-end">
          <EditorButton onClick={onKeepRunning}>Keep running</EditorButton>
          <button
            type="button"
            autoFocus
            onClick={onCloseJob}
            className="inline-flex h-8 shrink-0 items-center rounded-lg bg-red-300 px-3.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-red-200"
          >
            Close job
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
};

export default TerminateJobPrompt;
