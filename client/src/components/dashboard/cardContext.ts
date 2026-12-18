/**
 * What a dashboard card is handed.
 *
 * Every surface that draws cards — the project Overview, the Server
 * Dashboard's project cards — supplies this same shape, so a card is written
 * once and appears wherever its tool declared it. The card decides its own
 * presentation from `density`; the surface decides where a click goes.
 *
 * Deliberately NOT a generic metrics protocol. The numbers different tools
 * care about have almost nothing in common, and a shared shape for them is
 * where this sort of design usually dies: what is shared here is the SOURCES
 * (the stores' per-project figures, the cloud's business aggregate, the rows
 * that need a human) and the navigation, not the meaning of a number.
 *
 * Lives beside the cards rather than in `client/src/tools/dashboardCards.tsx`
 * — the registry imports the card components, so the components cannot import
 * their own context type from the registry without a cycle.
 */
import type React from 'react';
import type { Job, Todo } from '@runhq/server-protocol';
import type { ToolId } from '@runhq/ui';
import type { ProjectStats } from './projectStats';
import type { BusinessFigure, BusinessTarget } from './businessFigures';

/**
 * How much room the surface has. `page` is a dashboard of its own (the
 * project Overview); `card` is a dashboard inside someone else's card (a
 * project on the Server Dashboard).
 */
export type DashboardDensity = 'page' | 'card';

/**
 * The lifecycle of the cloud business aggregate: `pending` until it has
 * answered (placeholders), `unavailable` when it failed and nothing ever
 * arrived (dashes — an unknown, never a claim), `answered` once it has.
 */
export interface DashboardBusiness {
  state: 'pending' | 'unavailable' | 'answered';
  /** The six figures, worded once by `describeBusiness`. */
  figures: BusinessFigure[];
  /** The traffic trend, drawn inside the Traffic card. */
  sparkline?: React.ReactNode;
}

/** The rows the list panels show, and what opening one does. */
export interface DashboardRows {
  /** Jobs stuck waiting on a human, newest first, already capped by the surface. */
  needsHelpJobs: Job[];
  /** Tickets done or reviewed — waiting for a merge decision. Already capped. */
  awaitingReview: Todo[];
  onSelectJob: (jobId: string) => void;
  onOpenTask: (todo: Todo) => void;
}

export interface ToolDashboardContext {
  projectId: string;
  density: DashboardDensity;
  /** The shared per-project counts the surface already computed. */
  figures: ProjectStats;
  /** Tickets merged but not yet deployed — not part of `figures`. */
  awaitingDeploy: number;
  business: DashboardBusiness;
  rows: DashboardRows;
  /** Open a tool; a card's figures are the way into the tool that lists them. */
  openTool: (tool: ToolId) => void;
  /**
   * Open where a business figure points — the tool that lists it, or the
   * settings section where the missing integration is connected.
   */
  openTarget: (target: BusinessTarget) => void;
  /**
   * Open one channel of the project directly, for a surface that can.
   * Optional: the Overview is already inside the project, so its Todo card
   * opens the Todo tool and leaves picking a board to the tool itself.
   */
  openChannel?: (channelId: string) => void;
}

/**
 * A card. A plain function, not a component, so the registry stays a table of
 * bindings — a card that needs state of its own (Todo's tile can open a
 * picker) returns a real component instead.
 */
export type ToolDashboardCard = (ctx: ToolDashboardContext) => React.ReactNode;

/**
 * One business figure by key.
 *
 * Throws nothing and returns undefined for a figure the wording function did
 * not produce: a card renders nothing rather than a blank tile.
 */
export function businessFigure(ctx: ToolDashboardContext, key: BusinessFigure['key']): BusinessFigure | undefined {
  return ctx.business.figures.find((f) => f.key === key);
}
