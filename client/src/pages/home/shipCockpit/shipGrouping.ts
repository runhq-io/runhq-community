/** Pure selection/sorting helpers for the Ship Cockpit. */
import type { ShipProject, ShipTicket } from '@/lib/shipOverview';
import { formatRelativeTime } from '@/utils/relativeTime';

export const projectKey = (p: Pick<ShipProject, 'serverId' | 'projectId'>): string =>
  `${p.serverId}:${p.projectId}`;

export const displayName = (p: ShipProject): string =>
  // trim() guards blank names slipping through any BE version — a sidebar row
  // must never render an empty label.
  p.projectName?.trim() || (p.repo ? `${p.repo.owner}/${p.repo.name}` : p.projectId);

/** Human status: the two states this view admits. */
export const ticketStatusLabel = (status: ShipProject['tickets'][number]['status']): string =>
  status === 'in_progress' ? 'in progress' : 'ready to merge';

/**
 * "created by NAME 2d ago" — attribution + age in one phrase, shared by the
 * ticket row and the detail pane. Name-less (legacy) rows fall back to
 * "created 2d ago"; rows with no timestamp render nothing.
 */
export function ticketCreatedLine(t: Pick<ShipTicket, 'createdAt' | 'createdByName'>, now?: number): string | null {
  if (!t.createdAt) return null;
  const rel = formatRelativeTime(Date.parse(t.createdAt), now);
  return t.createdByName ? `created by ${t.createdByName} ${rel}` : `created ${rel}`;
}

/** Ready to merge = finished with an open PR (anything past in-progress). */
export const isReadyToMerge = (t: Pick<ShipTicket, 'status'>): boolean => t.status !== 'in_progress';

/** Tickets ready to merge (finished with an open PR) — what the badge counts. */
export const readyToMergeCount = (p: ShipProject): number =>
  p.tickets.reduce((n, t) => n + (isReadyToMerge(t) ? 1 : 0), 0);

/** Ready-to-merge count desc, then displayName asc — the first-paint ranking. */
export function sortProjects(projects: ShipProject[]): ShipProject[] {
  return [...projects].sort(
    (a, b) => readyToMergeCount(b) - readyToMergeCount(a) || displayName(a).localeCompare(displayName(b)),
  );
}

/**
 * Session-stable ordering. Ready counts are live data — merging or deleting a
 * ticket changes them — so re-ranking on every refetch makes projects jump
 * around mid-interaction. Instead: projects whose key appears in `seenOrder`
 * keep those relative positions; only unseen projects are count-ranked (among
 * themselves) and appended. Feed each result's keys back as the next
 * `seenOrder` and the list ranks once per visit, then holds still.
 */
export function stableSortProjects(projects: ShipProject[], seenOrder: readonly string[]): ShipProject[] {
  const rank = new Map(seenOrder.map((key, i) => [key, i]));
  const seen = projects.filter((p) => rank.has(projectKey(p)));
  const unseen = projects.filter((p) => !rank.has(projectKey(p)));
  seen.sort((a, b) => rank.get(projectKey(a))! - rank.get(projectKey(b))!);
  return [...seen, ...sortProjects(unseen)];
}

/** Total tickets ready to merge across all projects — the "All projects" badge. */
export const totalReadyToMerge = (projects: ShipProject[]): number =>
  projects.reduce((sum, p) => sum + readyToMergeCount(p), 0);

/**
 * Tickets queued for deployment anywhere: merged work that hasn't shipped to
 * the FINAL environment of the pipeline. Queued counts are cumulative along
 * the pipeline (a deploy to env N promotes everything below it), so the last
 * environment's count is the total. Without mirrored env config only `merged`
 * tickets are countable — deployed:<env> rows can't be ranked.
 */
export const queuedForDeployCount = (p: ShipProject): number => {
  const q = p.deployQueue;
  if (!q) return 0;
  return q.environments.length > 0 ? q.environments[q.environments.length - 1].queued : q.mergedCount;
};
