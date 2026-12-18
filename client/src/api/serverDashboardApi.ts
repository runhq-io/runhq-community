/**
 * serverDashboardApi — `GET /api/servers/:serverId/dashboard`, moved to
 * `@runhq/ui` (api/serverDashboardApi) so the app reads the same aggregate.
 * Re-exported here so the client's import sites are unchanged.
 */
export {
  fetchServerDashboard,
  indexServerDashboard,
  ServerDashboardApiError,
  type ServerDashboard,
  type ServerDashboardBusiness,
  type ServerDashboardBusinessTotals,
  type ServerDashboardIndex,
  type ServerDashboardMrr,
  type ServerDashboardProject,
  type ServerDashboardRequests,
  type ServerDashboardSdk,
  type ServerDashboardSupportAgent,
  type ServerDashboardUsers,
} from '@runhq/ui';
