/**
 * serverDashboardApi — the Server Dashboard's business layer.
 *
 * `GET /api/servers/:serverId/dashboard` on the cloud BE (NOT the workspace
 * server): how each PROJECT of one server is doing as a business over the
 * window — traffic (from the marketing telemetry), revenue and MRR (Stripe's
 * ledger where connected, the SDK's otherwise), users (the Users tab's own
 * universe) and the requests those users submitted — folded up from what
 * lives in Postgres. The server-scoped sibling of `homeDashboardApi` — same
 * window vocabulary, same Bearer session token, same per-currency money.
 *
 * Types mirror the RunHQ cloud API's server dashboard.
 *
 * Shared by the web client and the app (their Overview and Server Dashboard
 * read the same aggregate); the API origin is the platform's (`platform().env.apiUrl`),
 * read per call, never at module scope.
 */
import { authedFetch } from '../lib/authedFetch';
import { platform } from '../platform';

/** An amount of money in one currency, major units. Never summed across currencies. */
export interface DashboardMoney {
  currency: string;
  amount: number;
}

/** Why a project's support agent stopped answering. */
export type SupportAgentFailureCause =
  | 'platform_ai_credits'
  | 'owner_ai_credits'
  | 'ai_spend_cap'
  | 'agent_missing'
  | 'model_error'
  | 'no_response'
  | 'workspace_unreachable'
  | 'timeout'
  | 'internal';

/**
 *   'down'    — chats are failing now (from the first failed chat until one is answered);
 *   'at_risk' — none has failed yet, but the next will: the owner's AI credit gate refuses;
 *   'ok'      — neither.
 */
export interface SupportAgentStatus {
  state: 'ok' | 'down' | 'at_risk';
  cause: SupportAgentFailureCause | null;
  /** One sentence, for the team. */
  reason: string | null;
  /** The failure's own words (the model's error), when there are any. */
  detail: string | null;
  /** ISO — the incident's first failed chat. */
  since: string | null;
  failures: number;
  lastFailureAt: string | null;
  lastAnsweredAt: string | null;
}

export interface ServerDashboardProject {
  /** The workspace project id — what the dashboard's project cards are keyed by. */
  projectId: string;
  visits: number;
  /** One entry per day in `ServerDashboard.days`, oldest first. */
  visitsByDay: number[];
  /** Per currency, largest first — never summed across currencies. */
  revenue: DashboardMoney[];
}

/**
 * Whether the RunHQ SDK is set up for a project, one fact per half of what
 * Settings › SDK describes: the script on the project's own site (client)
 * and the project's backend signing user tokens with its API secret.
 */
export interface ServerDashboardSdk {
  projectId: string;
  /** ISO time of the latest script sighting; null = the widget exists but was never detected. */
  lastSeenAt: string | null;
  /** The host (with port, if any) of that sighting; null with `lastSeenAt`. */
  host: string | null;
  /**
   * ISO time a user token signed with the project's API secret last verified;
   * null = never. Absent from an API older than this client, which must read
   * as unknown, never as "not set up".
   */
  appTokenLastSeenAt?: string | null;
}

/** Recurring revenue in one currency, at both ends of the window. Major units. */
export interface ServerDashboardMrr {
  /** ISO 4217, upper case. */
  currency: string;
  /** MRR at the end of the window. */
  mrr: number;
  /** MRR the instant before the window began. */
  mrrAtStart: number;
  /** Subscriptions contributing MRR at the end of the window. */
  active: number;
  activeAtStart: number;
}

export interface ServerDashboardUsers {
  /** Everyone the Users tab lists: widget members and CRM people, as one set of humans. */
  total: number;
  /** First seen inside the window. */
  newInWindow: number;
  /** First seen inside the window before — the yardstick for `newInWindow`. */
  newInPreviousWindow: number;
  /** Last seen inside the window. */
  activeInWindow: number;
  /** The project's accounts, of every account type (Settings › Sales & Support › Accounts). */
  accounts: number;
}

export interface ServerDashboardRequests {
  /** User-submitted tickets not yet shipped or declined. */
  open: number;
  /** Submitted inside the window. */
  newInWindow: number;
}

/** What one project earns and who it serves — for every project with a widget, tracking or not. */
export interface ServerDashboardBusiness {
  projectId: string;
  /** Revenue over the window, per currency, largest first. */
  revenue: DashboardMoney[];
  /** The same over the window before — the yardstick. */
  previousRevenue: DashboardMoney[];
  /**
   * One entry per currency, the account's settlement currency first; null
   * when no Stripe account is connected to the project.
   */
  subscriptions: ServerDashboardMrr[] | null;
  users: ServerDashboardUsers;
  requests: ServerDashboardRequests;
  /** Page views over the window before; null when the project is not tracking. */
  previousVisits: number | null;
}

export interface ServerDashboardBusinessTotals {
  revenue: DashboardMoney[];
  previousRevenue: DashboardMoney[];
  /** Per currency across every connected project; empty when none is connected. */
  subscriptions: ServerDashboardMrr[];
  users: ServerDashboardUsers;
  requests: ServerDashboardRequests;
  /** Page views over the window before, across the tracking projects. */
  previousVisits: number;
}

/** A project's support agent and whether it is answering chats. */
export interface ServerDashboardSupportAgent {
  projectId: string;
  agentEntityId: string;
  status: SupportAgentStatus;
}

export interface ServerDashboard {
  from: string;
  to: string;
  days: string[];
  /** Only projects with telemetry on; a project absent here is not tracking. */
  projects: ServerDashboardProject[];
  /** One entry per project with a widget; a project absent here has no SDK to detect. */
  sdk: ServerDashboardSdk[];
  /**
   * One entry per project with a widget — the same set as `sdk`. Absent from
   * an API older than this client, which must read as unknown, never as
   * "no revenue, no users".
   */
  business?: ServerDashboardBusiness[];
  /** One entry per project whose widget chat has an agent. Absent from an older API. */
  supportAgents?: ServerDashboardSupportAgent[];
  totals: {
    visits: number;
    revenue: DashboardMoney[];
    /** Absent from an API older than this client. */
    business?: ServerDashboardBusinessTotals;
  };
}

export class ServerDashboardApiError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = 'ServerDashboardApiError';
  }
}

/** `from`/`to` are `YYYY-MM-DD`; omitted = the BE's default trailing 30 days. */
export async function fetchServerDashboard(
  serverId: string,
  window: { from?: string; to?: string } = {},
): Promise<ServerDashboard> {
  const params = new URLSearchParams();
  if (window.from) params.set('from', window.from);
  if (window.to) params.set('to', window.to);
  const query = params.toString();
  const res = await authedFetch(
    `${platform().env.apiUrl}/api/servers/${encodeURIComponent(serverId)}/dashboard${query ? `?${query}` : ''}`,
  );
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: unknown };
    throw new ServerDashboardApiError(
      typeof data.error === 'string' ? data.error : `Request failed: ${res.status}`,
      res.status,
    );
  }
  const body = (await res.json()) as { data: ServerDashboard };
  return body.data;
}

/**
 * The aggregate, indexed by workspace project id — what both surfaces look
 * figures up by. Pure; `null` maps mean the answer carried no such list (an
 * API older than this client), which must read as unknown, never as "none".
 */
export interface ServerDashboardIndex {
  /** Each tracking project's figures. */
  byProject: ReadonlyMap<string, ServerDashboardProject>;
  /** Each widget-bearing project's SDK sighting; null when the answer had no verdicts. */
  sdkByProject: ReadonlyMap<string, ServerDashboardSdk> | null;
  /** Each widget-bearing project's business figures; null when the answer had none. */
  businessByProject: ReadonlyMap<string, ServerDashboardBusiness> | null;
  /** Each project's support agent; a project absent here has chat off (or an older API). */
  supportAgentByProject: ReadonlyMap<string, ServerDashboardSupportAgent>;
}

export function indexServerDashboard(dashboard: ServerDashboard | null): ServerDashboardIndex {
  return {
    byProject: new Map((dashboard?.projects ?? []).map((p) => [p.projectId, p])),
    sdkByProject: dashboard?.sdk ? new Map(dashboard.sdk.map((s) => [s.projectId, s])) : null,
    businessByProject: dashboard?.business ? new Map(dashboard.business.map((b) => [b.projectId, b])) : null,
    supportAgentByProject: new Map((dashboard?.supportAgents ?? []).map((a) => [a.projectId, a])),
  };
}
