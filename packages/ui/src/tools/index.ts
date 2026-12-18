/**
 * The tool registry, as the client sees it.
 *
 * The CATALOG itself — every tool, its label, URL segment, category,
 * keywords, requirements and default placement — lives in
 * `@runhq/server-protocol` (`src/tools/`), because the workspace server
 * persists tool ids and the chat agent navigates by them; it is data only.
 * This module is the UI's side of that contract: it re-exports the catalog
 * under one import for every view.
 *
 * The icon binding is deliberately NOT here — it is the client's
 * (`client/src/tools/icons.ts`). A React COMPONENT cannot cross this package
 * boundary: the workspace resolves React 19 for `@runhq/ui` and React 18 for
 * the client, and elements built by one are rejected by the other. Data
 * crosses safely, which is why the catalog is data.
 *
 * Vocabulary, so the two words stay straight:
 *   TOOL — the thing (a catalog entry, an id, a view).
 *   TAB  — a tool's chip in the top bar's strip. `stripTabs` is
 *          therefore still "tabs": a list of tools that HAVE one. The field
 *          name is also on the wire (the workspace server persists it), so
 *          it does not move.
 */
export {
  DEFAULT_STRIP_TOOLS,
  DEFAULT_TOOL,
  LEGACY_TOOL_ALIASES,
  RETIRED_TOOLS,
  retiredToolSection,
  retiredToolSettings,
  toolPlaces,
  isToolSection,
  isToolView,
  isToolPlace,
  toolPlaceIds,
  defaultToolSection,
  resolveToolDestination,
  resolveToolPlace,
  toolPlaceSection,
  toolPlaceView,
  toolPlaceLabel,
  OFFERED_TOOL_IDS,
  TOOLS,
  TOOL_CATEGORIES,
  TOOL_CATEGORY_IDS,
  TOOL_DEFINITIONS,
  TOOL_IDS,
  isOfferedTool,
  isToolId,
  resolveToolId,
  searchTools,
  toolActivityCount,
  toolWaitingTitle,
  dashboardCardsFor,
  dashboardCardById,
  resolveDashboardCardId,
  dashboardCardId,
  orderDashboardCards,
  enabledTools,
  legacyPinnedTools,
  toolById,
  TOOL_DASHBOARD_CARD_ENTRIES,
} from '@runhq/server-protocol';
export type {
  RetiredTool,
  ToolPlaces,
  ToolPlaceDestination,
  ToolActivity,
  ToolActivityCount,
  ToolWaiting,
  ToolCatalogEntry,
  ToolCategoryId,
  ToolCategoryMeta,
  ToolId,
  ToolPlacement,
  ToolRequirement,
  ToolSpec,
  ToolStatus,
  ToolDashboardCardSpec,
  ToolDashboardCardSize,
  ToolDashboardCardEntry,
  ToolDashboardCardId,
  ToolDashboardSurface,
  CoreToolId,
  EditionToolId,
  CoreDashboardCardId,
  EditionDashboardCardId,
} from '@runhq/server-protocol';

