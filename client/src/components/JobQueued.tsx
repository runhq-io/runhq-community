import React from 'react';
import { Clock, SlidersHorizontal } from 'lucide-react';
import { JOB_STATUS_BADGE } from './sidebar/jobListParts';
import { SECONDARY_BUTTON } from './users/crmControls';
import { queuedDetail, queuedReason, QUEUED_REASSURANCE } from './queuedWait';
import { formatCompactDuration } from '../utils/relativeTime';
import { useMinuteTick } from '../hooks/useMinuteTick';

/**
 * The two places a job says, in words, that it is waiting its turn to start.
 *
 * Queued jobs used to be announced by an amber clock glyph and nothing else, so
 * the only way to learn that a job had not started yet was to hover it. Worse,
 * the surfaces around that glyph actively contradicted it: the job header read
 * "Started 2m ago" for a job that had never started, and the pane below it
 * showed an editable workflow graph, as if there were something to run.
 *
 * So the state is stated instead: a chip in the header, and — because a queued
 * job has no terminal output, no chat and no diff to show — a panel in the tool
 * pane itself, which is otherwise empty while the job waits. See
 * {@link queuedDetail} for the wording rules.
 */

/** Live elapsed wait, to the same minute resolution the labels render. */
function useWaited(queuedAt: number | null | undefined): { ms: number | null; label: string | null } {
  // Leaf subscriber: the minute tick repaints the label and nothing else. Only
  // a queued job mounts these, so nothing else pays for the clock.
  const now = useMinuteTick();
  const ms = queuedAt != null ? Math.max(0, now - queuedAt) : null;
  return { ms, label: ms == null ? null : formatCompactDuration(ms) };
}

/**
 * Header chip. Stands in the slot where "Started 5m ago" sits for a job that
 * really has started, since that label is a straight contradiction here.
 */
export const JobQueuedBadge: React.FC<{
  /** `jobs.queued_at` — epoch ms the job entered the queue, when known. */
  queuedAt?: number | null;
  statusSummary?: string | null;
}> = ({ queuedAt, statusSummary }) => {
  const waited = useWaited(queuedAt);
  return (
    <span
      className={`ml-2.5 shrink-0 flex items-center gap-1 rounded-md px-1.5 py-[3px] text-[11px] font-semibold leading-none ${JOB_STATUS_BADGE.queued.class}`}
      title={queuedDetail(statusSummary, waited.ms)}
    >
      <Clock className="w-3 h-3 shrink-0" />
      <span className="whitespace-nowrap">{waited.label ? `Queued for ${waited.label}` : 'Queued'}</span>
    </span>
  );
};

/**
 * Tool-pane panel. Fills the space the workflow graph used to open onto: a
 * queued job has nothing running to look at, so the pane's job is to explain
 * the wait rather than to sit empty behind a canvas nobody asked for.
 *
 * Rendered as the BOTTOM layer of the tool pane, so any tab the user actually
 * opens (a terminal, files, the graph) paints over it without needing to
 * dismiss anything.
 */
export const JobQueuedPanel: React.FC<{
  queuedAt?: number | null;
  statusSummary?: string | null;
  /**
   * Opens the admission-queue settings the wait is governed by. Passed only
   * when the reader may change them: the thresholds live in a settings section
   * that shows everyone else "Access restricted", so for them the button would
   * be a door to a wall. Absent, the panel offers nothing to press and says
   * so; present, the closing line stops claiming there is nothing to do,
   * because for this reader there is.
   */
  onOpenQueueSettings?: () => void;
}> = ({ queuedAt, statusSummary, onOpenQueueSettings }) => {
  const waited = useWaited(queuedAt);
  return (
    <div className="h-full w-full flex items-center justify-center p-6 bg-slate-900">
      <div className="max-w-sm text-center">
        <div className="mx-auto mb-3 w-10 h-10 rounded-full bg-amber-900/50 flex items-center justify-center">
          <Clock className="w-5 h-5 text-amber-300" />
        </div>
        <div className="text-[15px] font-semibold text-slate-100">Waiting to start</div>
        <p className="mt-1.5 text-sm text-slate-300">{queuedReason(statusSummary)}.</p>
        {waited.label && (
          <p className="mt-1 text-sm text-slate-400">In the queue for {waited.label}.</p>
        )}
        <p className="mt-3 text-sm text-slate-400">
          {QUEUED_REASSURANCE}{' '}
          {onOpenQueueSettings
            ? 'If the wait is too long, the thresholds it waits on are yours to change.'
            : 'You do not need to do anything.'}
        </p>
        {onOpenQueueSettings && (
          <button
            type="button"
            onClick={onOpenQueueSettings}
            className={`mt-5 ${SECONDARY_BUTTON}`}
          >
            <SlidersHorizontal className="w-3.5 h-3.5 shrink-0" />
            Change queue settings
          </button>
        )}
      </div>
    </div>
  );
};
