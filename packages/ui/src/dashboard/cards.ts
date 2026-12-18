/**
 * Which dashboard cards a surface draws for a project, in the order its owner
 * arranged them — the one rule behind the web's `DashboardCardGrid` and the
 * app's Overview, so the two show the same cards in the same order.
 */
import {
  dashboardCardsFor,
  orderDashboardCards,
  type ToolDashboardCardEntry,
  type ToolDashboardSurface,
  type ToolId,
} from '../tools';

/**
 * The cards this surface shows for this project: those its ENABLED tools
 * declare (`enabledTools(stripTabs)`), in the saved order, new ones after.
 */
export function visibleDashboardCards(
  surface: ToolDashboardSurface,
  enabled: readonly ToolId[],
  savedOrder: readonly string[],
): ToolDashboardCardEntry[] {
  const available = dashboardCardsFor(surface, enabled);
  const byId = new Map(available.map((entry) => [entry.id, entry]));
  return orderDashboardCards(available.map((entry) => entry.id), savedOrder)
    .map((id) => byId.get(id))
    .filter((entry): entry is ToolDashboardCardEntry => entry !== undefined);
}
