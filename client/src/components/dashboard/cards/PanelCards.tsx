/**
 * The panel cards — the two lists that answer "what is waiting on me": the
 * jobs that got stuck, and the tickets that finished and want a merge
 * decision.
 *
 * A figure says how much; a panel says what. Both exist because the row of
 * figures is scanned and the panel is acted on, and they belong to the same
 * tools as their figures — so switching Jobs off takes "Needs your help"
 * with it rather than leaving a panel for a tool the user cannot open.
 *
 * Declared for the `project` surface only: a panel is three grid cells, which
 * is half a page but the whole width of a project card on the Server
 * Dashboard.
 */
import React from 'react';
import { GitPullRequest } from 'lucide-react';
import type { JobStatus } from '@runhq/server-protocol';
import { TODO_STATUS_LABELS } from '@runhq/ui';
import { ActivityPanel, ActivityRow } from '../ActivityPanel';
import { relativeTime } from '../projectStats';
import { JOB_STATUS_GLYPH } from '../jobStatusGlyph';
import type { ToolDashboardContext } from '../cardContext';

/** The panel's way into the tool that lists all of it: a quiet link, the CRM Overview's. */
function ViewAll({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="text-sm text-blue-300 transition-colors hover:text-blue-200">
      View all →
    </button>
  );
}

export const jobsNeedsHelpCard = (ctx: ToolDashboardContext) => {
  const jobs = ctx.rows.needsHelpJobs;
  return (
    <ActivityPanel
      title="Needs your help"
      emptyHint="No job is waiting on you."
      count={jobs.length}
      tone={jobs.length > 0 ? 'attention' : 'default'}
      action={<ViewAll onClick={() => ctx.openTool('jobs')} />}
      className="h-full"
    >
      {jobs.map((job) => {
        const glyph = JOB_STATUS_GLYPH[job.status as JobStatus];
        return (
          <ActivityRow key={job.id} onClick={() => ctx.rows.onSelectJob(job.id)}>
            <span className={`shrink-0 ${glyph.color}`} title={glyph.label}>{glyph.icon}</span>
            <span className="min-w-0 flex-1 truncate text-sm text-slate-100">{job.name || 'Job'}</span>
            <span className="shrink-0 text-xs tabular-nums text-slate-400">{relativeTime(job.updatedAt)}</span>
          </ActivityRow>
        );
      })}
    </ActivityPanel>
  );
};

/** A ticket's status as the board names it — where the work stopped. */
const statusLabel = (status: string): string => (TODO_STATUS_LABELS as Record<string, string>)[status] ?? status;

export const todoReviewListCard = (ctx: ToolDashboardContext) => {
  const todos = ctx.rows.awaitingReview;
  return (
    <ActivityPanel
      title="Awaiting review"
      emptyHint="Nothing is waiting for a merge decision."
      count={todos.length}
      tone={todos.length > 0 ? 'attention' : 'default'}
      action={<ViewAll onClick={() => ctx.openTool('todo')} />}
      className="h-full"
    >
      {todos.map((todo) => (
        <ActivityRow key={todo.id} onClick={() => ctx.rows.onOpenTask(todo)}>
          <GitPullRequest className="h-4 w-4 shrink-0 text-slate-400" aria-hidden />
          <span className="min-w-0 flex-1 truncate text-sm text-slate-100">{todo.title}</span>
          <span className="shrink-0 text-xs text-slate-400">{statusLabel(todo.status)}</span>
        </ActivityRow>
      ))}
    </ActivityPanel>
  );
};
