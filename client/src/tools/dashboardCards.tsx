/**
 * What each tool shows on a dashboard.
 *
 * The third exhaustive map in the client, beside the icon and the view — but
 * keyed by CARD, not by tool. `ToolDashboardCardId` is a union DERIVED from
 * the catalog's definitions (`'todo:open' | 'revenue:mrr' | …`), so this
 * table is total over the cards that were actually declared:
 *
 *   - a card declared in a definition and never given a component fails this
 *     app's typecheck;
 *   - a component for a card no definition declares cannot be written here at
 *     all.
 *
 * Both used to be runtime tests over a `Record<ToolId, Card | null>`, where
 * `null` had to stand in for "this tool has nothing to say on a dashboard" —
 * a value that looked exactly like "nobody has got to it yet". A tool with
 * nothing to say now declares no cards, and does not appear here.
 *
 * Before any of this, the dashboards were hand-assembled JSX: Overview listed
 * four literal tiles pointing at three tools over a fixed row of six business
 * tiles, so a tool could not say anything about itself, a new one had to be
 * wired into each surface by hand, and Revenue's figures were shown to people
 * who had never enabled Revenue.
 *
 * Each card owns its own presentation and reads a context the surface
 * supplies (`components/dashboard/cardContext.ts`). Deliberately NOT a generic
 * metrics protocol: the numbers different tools care about have almost nothing
 * in common, and a shared shape for them is where this sort of design usually
 * dies.
 */
import type { CoreDashboardCardId, ToolDashboardCardId } from '@runhq/ui';
import {
  deployAwaitingCard, jobsActiveCard, todoOpenCard, todoReviewCard,
} from '@/components/dashboard/cards/WorkCards';
import { jobsNeedsHelpCard, todoReviewListCard } from '@/components/dashboard/cards/PanelCards';
import type { ToolDashboardCard, ToolDashboardContext } from '@/components/dashboard/cardContext';
import { CLOUD_TOOL_DASHBOARD_CARDS } from './cloudTools';

export type { ToolDashboardCard, ToolDashboardContext };
export { businessFigure } from '@/components/dashboard/cardContext';

/** The cards of the tools every edition has. */
const CORE_TOOL_DASHBOARD_CARDS: Record<CoreDashboardCardId, ToolDashboardCard> = {
  // The work — read live from the client's own stores, exact to the WebSocket.
  'todo:open': todoOpenCard,
  'todo:review': todoReviewCard,
  'jobs:active': jobsActiveCard,
  'deploy:awaiting': deployAwaitingCard,

  // What needs a human, as lists.
  'jobs:needsHelp': jobsNeedsHelpCard,
  'todo:reviewList': todoReviewListCard,
};

/** Every declared card: the shared tools', then the edition's (tools/cloudTools.tsx; none in Community). */
export const TOOL_DASHBOARD_CARDS: Record<ToolDashboardCardId, ToolDashboardCard> = {
  ...CORE_TOOL_DASHBOARD_CARDS,
  ...CLOUD_TOOL_DASHBOARD_CARDS,
};
