/**
 * The work cards — the figures the workspace itself produces, read live from
 * the client's own stores rather than from the cloud aggregate: open tasks,
 * tickets awaiting review, jobs running now, tickets merged and waiting for a
 * deploy.
 *
 * These were the four literal tiles the Overview hardcoded. They now belong
 * to Tickets, Jobs and Deploy, which is what lets a project that has switched
 * Deploy off stop being asked about deploys.
 */
import React, { useState } from 'react';
import { formatCompact } from '@/pages/home/dashboard/format';
import { Figure } from '../Figure';
import { FigureLink } from '../FigureLink';
import type { ToolDashboardContext } from '../cardContext';

/** Open tickets: every one not shipped or cancelled, in the Tickets tool. */
export const TodoOpenCard: React.FC<ToolDashboardContext> = (ctx) => (
  <FigureLink onClick={() => ctx.openTool('todo')} density={ctx.density} title="See open tickets">
    <Figure label="Open tickets" value={formatCompact(ctx.figures.todoOpen)} density={ctx.density} />
  </FigureLink>
);

export const todoOpenCard = (ctx: ToolDashboardContext) => <TodoOpenCard {...ctx} />;

export const todoReviewCard = (ctx: ToolDashboardContext) => (
  <FigureLink
    onClick={() => ctx.openTool('todo')}
    density={ctx.density}
    title="Tickets waiting on a merge decision"
  >
    <Figure label="Awaiting review" value={formatCompact(ctx.figures.inReview)} density={ctx.density} />
  </FigureLink>
);

/** Active jobs — and how many of them are stuck on a person, said beside the figure. */
export const jobsActiveCard = (ctx: ToolDashboardContext) => (
  <FigureLink onClick={() => ctx.openTool('jobs')} density={ctx.density} title="Open the Jobs tab">
    <Figure
      label="Active jobs"
      value={formatCompact(ctx.figures.jobsActive)}
      density={ctx.density}
      note={ctx.figures.jobsNeedHelp > 0
        ? (
          <span title={`${ctx.figures.jobsNeedHelp} need help`}>
            {formatCompact(ctx.figures.jobsNeedHelp)} need{ctx.figures.jobsNeedHelp === 1 ? 's' : ''} help
          </span>
        )
        : undefined}
      noteTone="warn"
    />
  </FigureLink>
);

export const deployAwaitingCard = (ctx: ToolDashboardContext) => (
  <FigureLink
    onClick={() => ctx.openTool('deploy')}
    density={ctx.density}
    title="Tickets merged but not yet deployed"
  >
    <Figure label="Awaiting deploy" value={formatCompact(ctx.awaitingDeploy)} density={ctx.density} />
  </FigureLink>
);
