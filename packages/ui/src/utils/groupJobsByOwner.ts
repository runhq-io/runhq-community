import type { Job } from '@runhq/server-protocol';

/**
 * What a group stands for. `member`: a workspace member who owns its jobs —
 * dropping a job on it reassigns the job to them. `widget`: a widget user (not
 * a member) who started its jobs from a ticket — named, but nobody a job can be
 * given to. `system`: jobs nobody started or owns — dropping one here unassigns it.
 */
export type JobOwnerGroupKind = 'member' | 'widget' | 'system';

export interface JobOwnerGroup {
  /** Stable key: the owner userId, `widget:<id>` for a widget user, or 'system'. */
  key: string;
  kind: JobOwnerGroupKind;
  /** Display label for the header (resolved name, the widget user's name, or 'System'). */
  label: string;
  /** The owner's userId; null for a widget user's group and for System. */
  userId: string | null;
  jobs: Job[];
}

export interface GroupJobsOptions {
  currentUserId: string | null;
  /** Resolve a userId to a display name; return null/undefined if unknown. */
  resolveName: (userId: string) => string | null | undefined;
}

const SYSTEM_KEY = 'system';

interface OwnerBucket {
  key: string;
  kind: JobOwnerGroupKind;
  label: string;
  userId: string | null;
}

/**
 * The bucket a job falls into: its member owner; else the widget user who
 * started it (a job a widget ticket started is theirs to the eye until a member
 * takes it); else System — no owner, or an owner who no longer resolves to a
 * name (a member who left the server). A widget user is keyed by identity, not
 * name, so two people who share a name stay apart.
 */
function ownerBucket(job: Job, resolveName: GroupJobsOptions['resolveName']): OwnerBucket {
  const ownerId = job.ownerUserId ?? null;
  const ownerName = ownerId ? resolveName(ownerId) : null;
  if (ownerId && ownerName) return { key: ownerId, kind: 'member', label: ownerName, userId: ownerId };
  const starter = job.startedByWidgetUser;
  if (starter) return { key: `widget:${starter.id}`, kind: 'widget', label: starter.name, userId: null };
  return { key: SYSTEM_KEY, kind: 'system', label: 'System', userId: null };
}

/**
 * Partition jobs by owner (see `ownerBucket`). Ordering: current user first,
 * other people — members and widget users alike — alphabetically by label,
 * System last. Input order is preserved within each group.
 *
 * Shared by the web sidebar (`client`) and the mobile drawer (`apps/mobile`),
 * so it lives in `@runhq/ui` with the web side re-exporting it.
 */
export function groupJobsByOwner(jobs: Job[], opts: GroupJobsOptions): JobOwnerGroup[] {
  const { currentUserId, resolveName } = opts;
  const buckets = new Map<string, JobOwnerGroup>();

  for (const job of jobs) {
    const owner = ownerBucket(job, resolveName);
    let bucket = buckets.get(owner.key);
    if (!bucket) {
      bucket = { ...owner, jobs: [] };
      buckets.set(owner.key, bucket);
    }
    bucket.jobs.push(job);
  }

  return Array.from(buckets.values()).sort((a, b) => {
    if (currentUserId) {
      if (a.userId === currentUserId) return -1;
      if (b.userId === currentUserId) return 1;
    }
    if (a.key === SYSTEM_KEY) return 1;
    if (b.key === SYSTEM_KEY) return -1;
    return a.label.localeCompare(b.label);
  });
}

/**
 * How many owner buckets a set of jobs falls into — the partition
 * `groupJobsByOwner` makes, counted without building the groups.
 *
 * Owner headers exist to say whose job a row is, which is worth saying when a
 * project's jobs come from more than one person. That is a fact about the
 * PROJECT, so count it over every job the project has, not over whatever slice
 * a filter has left on screen: a list narrowed to one person's jobs (a search,
 * or the waiting-to-be-merged strip) must still name that person.
 */
export function countJobOwnerGroups(
  jobs: Job[],
  resolveName: GroupJobsOptions['resolveName'],
): number {
  const keys = new Set<string>();
  for (const job of jobs) keys.add(ownerBucket(job, resolveName).key);
  return keys.size;
}
