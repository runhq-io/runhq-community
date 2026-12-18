/**
 * shipOverview — fetches the Home hub's Ship Cockpit aggregate from the cloud
 * BE (`GET /api/home/ship-overview`). User-scoped; works with no
 * connected-server bridge. Types mirror the RunHQ cloud API's.
 */
import { API_URL } from '@/lib/env';
import { authedFetch } from '@runhq/ui';

export interface ShipTicketPr {
  number: number;
  url: string;
  state: string;
  repoBranch: string | null;
}

/** Compact PR-audit for the cockpit chip — mirrored from the workspace. */
export interface ShipAudit {
  status: 'running' | 'completed' | 'error' | 'fixing';
  verdict: 'pass' | 'fail' | null;
  issueCount: number;
  summary: string | null;
}

export interface ShipTicket {
  id: string;
  title: string;
  description: string | null;
  /** in_progress = actively worked on; done/reviewed only appear with an open PR (= ready to merge). */
  status: 'in_progress' | 'done' | 'reviewed';
  createdAt: string | null;
  /** Reporter's display name ("created by NAME"); null on legacy rows. */
  createdByName: string | null;
  completedAt: string | null;
  upvotes: number;
  downvotes: number;
  pr: ShipTicketPr | null;
  /** Latest mirrored audit for the open PR; null when none / no PR. */
  audit: ShipAudit | null;
  /**
   * Deep-linkable workspace job: the mirrored audit's job, else the ticket's
   * latest session job (mirrored from the workspace jobs table) — so the
   * View-job button renders in every mode, including "All projects" where no
   * workspace enrichment ever runs. Null when the workspace knows no job.
   */
  jobId: string | null;
}

export interface ShipDeploy {
  id: string;
  environmentId: string | null;
  environmentName: string | null;
  outcome: 'running' | 'success' | 'failure' | 'cancelled';
  startedAt: string | null;
  finishedAt: string | null;
  triggeredByName: string | null;
}

/** A ticket sitting in the deploy queue — merged (or on an earlier
 *  environment) and waiting to be promoted by a deploy. */
export interface ShipQueuedTicket {
  id: string;
  title: string;
  /** Current pipeline stage: `merged` or `deployed:<envId>`. */
  status: string;
  /** The ticket's PR (newest pr_linked, any state — these PRs are merged). */
  prNumber: number | null;
  prUrl: string | null;
  completedAt: string | null;
}

/** One environment of the project's deploy pipeline, with its queued tickets. */
export interface ShipQueueEnvironment {
  id: string;
  name: string | null;
  /** Tickets a deploy to this environment would promote right now. */
  queued: number;
  /** The tickets behind `queued`, capped by the BE (`queued` is the full
   *  total); absent when the BE predates the ticket lists. */
  tickets?: ShipQueuedTicket[];
}

export interface ShipDeployQueue {
  /** Tickets at `merged` — shipped to no environment yet (queued for every one). */
  mergedCount: number;
  /** The tickets behind `mergedCount`, capped by the BE (`mergedCount` is the
   *  full total); absent when the BE predates the ticket lists. */
  mergedTickets?: ShipQueuedTicket[];
  /** Deploy pipeline in configured order; [] when the workspace hasn't mirrored env config. */
  environments: ShipQueueEnvironment[];
}

export interface ShipProject {
  serverId: string;
  serverName: string;
  projectId: string;
  projectName: string | null;
  repo: { owner: string; name: string } | null;
  tickets: ShipTicket[];
  lastDeploy: ShipDeploy | null;
  runningDeploy: ShipDeploy | null;
  /** Optional: absent when the BE predates the deploy-queue payload. */
  deployQueue?: ShipDeployQueue;
}

export interface ShipOverview {
  projects: ShipProject[];
}

/** One page of a project's deploy queue (`GET /api/home/deploy-queue`). */
export interface ShipDeployQueuePage {
  /** Full size of the window (the overview's `queued` / `mergedCount`). */
  total: number;
  offset: number;
  tickets: ShipQueuedTicket[];
}

/**
 * Fetch the next page of a queue section — the "Show more" behind the
 * overview's capped ticket lists. `environmentId === null` pages the
 * merged-only fallback. Same ordering as the overview lists, so
 * `offset = <tickets shown so far>` continues them exactly.
 */
export async function fetchDeployQueuePage(
  serverId: string,
  projectId: string,
  environmentId: string | null,
  offset: number,
): Promise<ShipDeployQueuePage> {
  const params = new URLSearchParams({ serverId, projectId, offset: String(offset) });
  if (environmentId !== null) params.set('environmentId', environmentId);
  const res = await authedFetch(`${API_URL}/api/home/deploy-queue?${params}`);
  if (!res.ok) throw new Error(`Failed to load queue page (${res.status})`);
  const json = await res.json();
  const data = json?.data;
  if (!data || !Array.isArray(data.tickets)) throw new Error('Malformed queue page');
  return data as ShipDeployQueuePage;
}

export async function fetchShipOverview(): Promise<ShipOverview> {
  const res = await authedFetch(`${API_URL}/api/home/ship-overview`);
  if (!res.ok) throw new Error(`Failed to load overview (${res.status})`);
  const json = await res.json();
  const data = json?.data;
  return data && Array.isArray(data.projects) ? (data as ShipOverview) : { projects: [] };
}
