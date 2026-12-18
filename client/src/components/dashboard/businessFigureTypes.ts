/**
 * A business figure as the Server Dashboard's project cards and the project's
 * Overview render it, and where it leads. The figures themselves are worded
 * by businessFigures.ts, a paid module; these types are the contract its
 * renderers (and Community's stand-in for it) share.
 */
import type { ProjectSettingsTarget, ToolId } from '@runhq/server-protocol';
import type { ServerDashboardBusiness, ServerDashboardProject } from '@/api/serverDashboardApi';

/**
 * Where a figure sends the viewer: the tool that lists what it counts —
 * optionally one of that tool's places (`ToolPlaces`; open requests are on
 * the CRM's Overview).
 */
export type BusinessTab = { tab: Exclude<ToolId, 'settings'>; section?: string };

/** A destination inside the project: a tab, or a place in its Settings. */
export type BusinessTarget = BusinessTab | { tab: 'settings'; settings: ProjectSettingsTarget };

export interface BusinessFigure {
  key: 'revenue' | 'mrr' | 'users' | 'activeUsers' | 'traffic' | 'requests';
  label: string;
  /** The label where a third of a card is all the room there is. */
  shortLabel: string;
  /** The figure, formatted; NO_VALUE when unanswerable. */
  value: string;
  /** Signed ratio vs the previous window; null = nothing to compare; undefined = no comparison exists for this figure. */
  delta?: number | null;
  /** Small print under the figure ("42 subscribers", "+5 new"). */
  hint?: string;
  /** Hover text spelling out what the figure counts. */
  title: string;
  /**
   * What is missing and where to fix it, when the figure cannot be answered
   * yet. `remedy.target` is where the fix lives; the label is the call to action.
   */
  remedy?: { label: string; target: BusinessTarget };
  /** Where the figure itself opens: the tab that lists what it counts. */
  target: BusinessTab;
}

export interface BusinessInput {
  /**
   * The project's business entry; undefined when the project has no widget
   * (every figure then points at setting one up); null when the API could
   * not say (an older API, or a failed load) — dashes, and no remedy, since
   * there is nothing the viewer can fix.
   */
  business: ServerDashboardBusiness | undefined | null;
  /** The project's traffic entry; undefined when the project is not tracking. */
  traffic: ServerDashboardProject | undefined;
}
