/**
 * What useServerDashboard (the Server Dashboard's business layer, a paid
 * module) gives the dashboard and the Overview: the contract they read, and
 * Community's stand-in (which has no business layer) meets.
 */
import type {
  ServerDashboard,
  ServerDashboardBusiness,
  ServerDashboardProject,
  ServerDashboardSdk,
  ServerDashboardSupportAgent,
} from '@/api/serverDashboardApi';

export interface ServerDashboardState {
  dashboard: ServerDashboard | null;
  /** True during the first load and every explicit reload; silent refreshes never set it. */
  loading: boolean;
  error: string | null;
  /** Each tracking project's figures, by workspace project id. */
  byProject: ReadonlyMap<string, ServerDashboardProject>;
  /**
   * Each widget-bearing project's SDK sighting, by workspace project id; null
   * when the answer carried no verdicts at all (an API older than this client),
   * which must read as unknown, not as "nothing installed anywhere".
   */
  sdkByProject: ReadonlyMap<string, ServerDashboardSdk> | null;
  /**
   * Each widget-bearing project's business figures, by workspace project id;
   * null when the answer carried none (an API older than this client), which
   * must read as unknown, not as "no revenue, no users".
   */
  businessByProject: ReadonlyMap<string, ServerDashboardBusiness> | null;
  /** Each project's support agent, by workspace project id; a project absent here has chat off (or an older API). */
  supportAgentByProject: ReadonlyMap<string, ServerDashboardSupportAgent>;
  reload: () => void;
}
