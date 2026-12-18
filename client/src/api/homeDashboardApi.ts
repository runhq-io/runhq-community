/**
 * homeDashboardApi — the account-level Dashboard's BE read model.
 *
 * Talks to the cloud BE (NOT a workspace server): `GET /api/home/dashboard`
 * is a pure-Postgres aggregate over the mirrors, the marketing telemetry and
 * the AI usage ledger, so opening the Dashboard never wakes a machine. Same
 * shape as the other `/api/home/*` clients — Bearer session token, plain
 * module function, mocked as a module in tests.
 *
 * Types mirror the RunHQ cloud API's home dashboard and (for the layout the
 * user chose — the pinned projects and which servers to show) its dashboard
 * layout.
 */
import { authedFetch } from '@runhq/ui';
import { API_URL } from '@/lib/env';
import type { DashboardMoney } from '@runhq/ui';

// One currency's amount — shared with the Server Dashboard aggregate (`@runhq/ui`).
export type { DashboardMoney };

export interface DashboardServer {
  id: string;
  name: string;
  iconUrl: string | null;
  status: string | null;
  role: string;
  memberCount: number;
  region: string | null;
  tier: string | null;
  lastSeen: string | null;
  projects: number;
  /**
   * Tickets an agent is working on RIGHT NOW (the workspace's live job status,
   * not the board column). 0 on a server that is not online.
   */
  activeJobs: number;
  /** Tickets done or reviewed — finished work that still needs merging. */
  inReview: number;
  /** Whether any project on this server has telemetry switched on. */
  tracking: boolean;
  visits: number;
  /** One entry per day in `HomeDashboard.days`, oldest first. */
  visitsByDay: number[];
  /** Per currency, largest first — never summed across currencies. */
  revenue: DashboardMoney[];
  /** Null on servers the viewer does not own (owner-pays). */
  aiSpendCents: number | null;
}

/** A project the user pinned to the Dashboard, with how it is performing. */
export interface DashboardProject {
  serverId: string;
  projectId: string;
  name: string;
  /** Agents on one of its tickets right now; 0 when its server is not online. */
  activeJobs: number;
  /** Tickets done or reviewed — finished work that still needs merging. */
  inReview: number;
  /** Whether any of the project's widgets has telemetry switched on. */
  tracking: boolean;
  visits: number;
  visitsByDay: number[];
  revenue: DashboardMoney[];
}

/** 'all' = every server the user can reach; 'chosen' = only `serverIds`. */
export type DashboardServersMode = 'all' | 'chosen';

export interface DashboardServerVisibility {
  mode: DashboardServersMode;
  /**
   * The servers the user picked, in their order. Read only when the mode is
   * 'chosen', but carried either way so switching to 'chosen' and back does
   * not lose the picks.
   */
  serverIds: string[];
}

/** What a user who has never customized sees: every server, nothing pinned. */
export const DEFAULT_SERVER_VISIBILITY: DashboardServerVisibility = { mode: 'all', serverIds: [] };

export interface HomeDashboard {
  from: string;
  to: string;
  days: string[];
  /** Every server the user can reach — `serverVisibility` says which to show. */
  servers: DashboardServer[];
  /**
   * The pinned projects, in the user's order. Absent from an API that
   * predates pinning — read it as "nothing pinned".
   */
  projects?: DashboardProject[];
  /**
   * Which servers to render. Absent from an API that predates choosing
   * servers — read it as "all of them", which is what it did.
   */
  serverVisibility?: DashboardServerVisibility;
  totals: {
    servers: number;
    online: number;
    activeJobs: number;
    inReview: number;
    visits: number;
    revenue: DashboardMoney[];
    aiSpendCents: number;
  };
}

export class HomeDashboardApiError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = 'HomeDashboardApiError';
  }
}

/** A reference to one project — its id is only unique within its server. */
export interface DashboardPinRef {
  serverId: string;
  projectId: string;
}

/** A server in the pin catalog, with every project that could be pinned from it. */
export interface PinCatalogServer {
  id: string;
  name: string;
  iconUrl: string | null;
  role: string;
  /** By name. */
  projects: Array<{ id: string; name: string }>;
}

/** What the Customize dialog edits: the current layout and everything it can hold. */
export interface DashboardLayout {
  /** The pinned projects, in the user's order. */
  pinned: DashboardPinRef[];
  /** Which servers the Dashboard shows. */
  serverVisibility: DashboardServerVisibility;
  /** Every server the user belongs to, by name. */
  servers: PinCatalogServer[];
}

/** A save: the pins, and — when the caller edited it — the server visibility. */
export interface DashboardLayoutInput {
  projects: DashboardPinRef[];
  /** Omitted = leave the server visibility exactly as it is. */
  servers?: DashboardServerVisibility;
}

/** The BE's cap on one Dashboard's pins (MAX_DASHBOARD_PINS). */
export const MAX_DASHBOARD_PINS = 48;

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await authedFetch(`${API_URL}${path}`, {
    ...init,
    headers: {
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: unknown };
    throw new HomeDashboardApiError(
      typeof data.error === 'string' ? data.error : `Request failed: ${res.status}`,
      res.status,
    );
  }
  const body = (await res.json()) as { data: T };
  return body.data;
}

/** `from`/`to` are `YYYY-MM-DD`; omitted = the BE's default trailing 30 days. */
export async function fetchHomeDashboard(window: { from?: string; to?: string } = {}): Promise<HomeDashboard> {
  const params = new URLSearchParams();
  if (window.from) params.set('from', window.from);
  if (window.to) params.set('to', window.to);
  const query = params.toString();
  return request<HomeDashboard>(`/api/home/dashboard${query ? `?${query}` : ''}`);
}

/**
 * The Dashboard layout the user chose, and the catalog it is chosen from.
 * (Path still `/pins`, from when pins were all there was to choose.)
 */
export function fetchDashboardLayout(): Promise<DashboardLayout> {
  return request<DashboardLayout>('/api/home/dashboard/pins');
}

/**
 * Replace the layout, each list in the order given. Answers with the saved
 * state. Leaving `servers` out edits the pins ALONE — which is what unpinning
 * from a card does, and it must not disturb a choice of servers made elsewhere.
 */
export function saveDashboardLayout(layout: DashboardLayoutInput): Promise<DashboardLayout> {
  return request<DashboardLayout>('/api/home/dashboard/pins', {
    method: 'PUT',
    body: JSON.stringify(layout),
  });
}
