/**
 * Community edition stand-in for `@/components/dashboard/useServerDashboard` (client/build-config/edition.ts).
 * The server dashboard's business layer (traffic, revenue, users, SDK sightings,
 * support agents) is RunHQ cloud's API; Community has no such API, so the
 * dashboard has no business layer — never "unavailable", simply absent.
 * Same exports and types as the original (stubs.contract.test.ts holds them
 * to it); none of its code is in a Community bundle.
 */
import type { ServerDashboardState } from '@/components/dashboard/serverDashboardState';

export type { ServerDashboardState } from '@/components/dashboard/serverDashboardState';

const NONE: ServerDashboardState = {
  dashboard: null,
  loading: false,
  error: null,
  byProject: new Map(),
  sdkByProject: null,
  businessByProject: null,
  supportAgentByProject: new Map(),
  reload: () => {},
};

export function useServerDashboard(_serverId: string | null): ServerDashboardState {
  return NONE;
}
