import type { RepoWorktreeTask } from './index.js';

/**
 * STORAGE — what is using the workspace's disk, and what can be reclaimed.
 *
 * The volume is the machine's, not any one project's, so this lives under
 * Server settings (`/api/storage`) rather than in a project tool. A survey
 * walks four kinds of occupant — every project's worktrees, folders under the
 * worktree root that git no longer lists, the toolchains' regenerable caches,
 * and Docker's reclaimable store — and each carries what a cleanup of it
 * would free. Nothing here is a live figure: a survey is a snapshot with a
 * `surveyedAt`, refreshed on request.
 */

/** The volume `dataDir` lives on — one `statfs`, the same read `/system-usage` does. */
export interface StorageVolume {
  path: string;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
}

/**
 * Whether a worktree can go without losing anything — the bar
 * `JobWorktreeCleanup` sets for ending a session, applied to every worktree
 * of every project:
 *
 *  - `safe`         — the branch landed (or never diverged), the tree is clean,
 *                     and no job that is not `completed` works in it;
 *  - `uncommitted`  — landed, but the tree holds modified or untracked files;
 *  - `unmerged`     — the branch has commits the base does not;
 *  - `in_use`       — a job that is not `completed` still works in the tree;
 *  - `unknown`      — divergence not measured yet (or no base resolves), or
 *                     the tree could not be read.
 *
 * Advice, not authorisation: the removal re-checks every one of these at
 * removal time (see `ProjectWorktreeRemoval`), and safe-mode removal is
 * unforced so git itself refuses a tree that turned dirty in between.
 */
export type StorageWorktreeVerdict = 'safe' | 'uncommitted' | 'unmerged' | 'in_use' | 'unknown';

/**
 * The measured columns a `worktree-metrics:updated` push overwrites. Shared by
 * the Git tab's row (`RepoWorktree`) and the Storage survey's row so one
 * helper (`applyWorktreeMetrics`) serves both lists.
 */
export interface WorktreeMetricsFields {
  worktreePath: string;
  sizeBytes: number | null;
  sizePending: boolean;
  mergedIntoBase: boolean | null;
  aheadOfBase: number | null;
  divergencePending: boolean;
}

export interface StorageWorktree extends WorktreeMetricsFields {
  projectId: string;
  projectName: string;
  /** Branch checked out in this worktree (e.g. `ticket-1a2b3c4d`); null when its HEAD is detached. */
  branch: string | null;
  headCommit: string;
  /** The task this worktree was provisioned for, when one can be resolved. */
  task: RepoWorktreeTask | null;
  /**
   * Modified + untracked files in the tree (git-ignored files never count —
   * they are expendable everywhere in the product). null when git could not
   * read the tree, which reads as `unknown`, never as clean.
   */
  dirtyFiles: number | null;
  /** The first job that is not `completed` and works in this tree, or null. */
  inUseByJobId: string | null;
  /** When the worktree was created on disk (ms epoch), or null. */
  createdAt: number | null;
  /** When its branch was last committed to (ms epoch, HEAD commit time), or null. */
  updatedAt: number | null;
  verdict: StorageWorktreeVerdict;
}

/** Everything the verdict is a function of. */
export type StorageWorktreeSignals = Pick<
  StorageWorktree,
  'mergedIntoBase' | 'aheadOfBase' | 'divergencePending' | 'dirtyFiles' | 'inUseByJobId'
>;

/**
 * The one place a worktree's signals become a verdict — the server writes it
 * into the survey and the client re-derives it when a metrics push lands, so
 * the two can never disagree about what "safe" means.
 *
 * The order matters: a live job outranks everything (whatever the branch
 * state, someone is in there), and `unmerged` outranks `uncommitted` because
 * edits on a branch that must not go anyway are not the headline.
 */
export function storageWorktreeVerdict(s: StorageWorktreeSignals): StorageWorktreeVerdict {
  if (s.inUseByJobId) return 'in_use';
  const landed = s.mergedIntoBase === true || s.aheadOfBase === 0;
  if (!landed) {
    // Measured and not landed: the branch carries commits base lacks.
    if (!s.divergencePending && (s.mergedIntoBase !== null || s.aheadOfBase !== null)) return 'unmerged';
    return 'unknown';
  }
  if (s.dirtyFiles === null) return 'unknown';
  return s.dirtyFiles > 0 ? 'uncommitted' : 'safe';
}

/** A folder directly under the worktree root that no project's git lists. */
export interface StorageOrphanDir {
  path: string;
  /** The folder's basename — what the row shows. */
  name: string;
  /** Disk unique to the folder (nlink==1 walk, like a worktree's size), or null. */
  sizeBytes: number | null;
}

/**
 * The regenerable caches the survey knows. A closed list: the clean action is
 * per id and the server refuses anything else, so a request can never name a
 * path.
 */
export const STORAGE_CACHE_IDS = ['npm', 'pnpm', 'playwright', 'pip', 'cargo', 'tmp'] as const;
export type StorageCacheId = (typeof STORAGE_CACHE_IDS)[number];

export function isStorageCacheId(value: unknown): value is StorageCacheId {
  return typeof value === 'string' && (STORAGE_CACHE_IDS as readonly string[]).includes(value);
}

export interface StorageCache {
  id: StorageCacheId;
  label: string;
  /** What cleaning it does, and what it costs next time: "Re-downloaded on the next install." */
  description: string;
  path: string;
  /** False when nothing is at the path — the row still lists, so the catalog reads the same everywhere. */
  present: boolean;
  /** Allocated size (`du`), which is what deleting frees; null when unmeasured. */
  sizeBytes: number | null;
  /** False for a cache the product will not clean (the temp dir, wiped on boot). */
  cleanable: boolean;
  /**
   * What cleaning would free: the whole size for a cache that is deleted;
   * null for one a tool prunes itself (`pnpm store prune` keeps everything a
   * project still links, so the figure is unknown until it runs); 0 for one
   * that is not cleaned. The page's "reclaimable" total sums the known ones.
   */
  reclaimableBytes: number | null;
}

/** One line of `docker system df`. */
export interface StorageDockerLine {
  total: number;
  active: number;
  sizeBytes: number;
  reclaimableBytes: number;
}

export interface StorageDocker {
  images: StorageDockerLine;
  containers: StorageDockerLine;
  volumes: StorageDockerLine;
  buildCache: StorageDockerLine;
}

export interface StorageSurvey {
  surveyedAt: number;
  durationMs: number;
  volume: StorageVolume | null;
  worktrees: StorageWorktree[];
  orphans: StorageOrphanDir[];
  caches: StorageCache[];
  /** null when the docker CLI is not on this machine, or its daemon is down. */
  docker: StorageDocker | null;
  /** Parts of the survey that degraded, in the user's words. */
  warnings: string[];
}

/** `GET /api/storage`. */
export interface StorageState {
  survey: StorageSurvey | null;
  surveying: boolean;
}

/** Pushed (coarse) when a survey finishes; receivers refetch `GET /api/storage`. */
export interface StorageChangedPayload {
  surveyedAt: number;
}

/**
 * One worktree named across projects — the key a removal is addressed by. The
 * path as `git worktree list` reports it, not the branch: a detached-HEAD
 * tree has no branch, and the path is the identity every linked tree has.
 */
export interface StorageWorktreeRef {
  projectId: string;
  worktreePath: string;
}

/**
 * `DELETE /api/storage/worktrees`. `safe` removes unforced and re-verifies
 * each tree at removal time (in use → refused; unmerged → refused; dirty →
 * git refuses); `force` discards whatever the tree holds — the explicit
 * choice, behind the same dialog the Git tab uses.
 */
export interface StorageWorktreeRemoveRequest {
  worktrees: StorageWorktreeRef[];
  mode: 'safe' | 'force';
}

export interface StorageWorktreeRemoveResult {
  deleted: StorageWorktreeRef[];
  failed: Array<StorageWorktreeRef & { error: string }>;
  /** The volume after the removal — so the page's bar moves without a re-survey. */
  volume: StorageVolume | null;
}

/** `DELETE /api/storage/orphans`. */
export interface StorageOrphanRemoveRequest {
  paths: string[];
}

export interface StorageOrphanRemoveResult {
  deleted: string[];
  failed: Array<{ path: string; error: string }>;
  volume: StorageVolume | null;
}

/** `POST /api/storage/caches/:id/clean` and `POST /api/storage/docker/prune`. */
export interface StorageReclaimResult {
  /** What the action freed, when the tool could say; null when it could not. */
  freedBytes: number | null;
  volume: StorageVolume | null;
}

/**
 * Overwrite one row's measured columns with a `worktree-metrics:updated` push.
 * The server serves worktree lists without waiting on the size walk or the
 * base-divergence computation — rows arrive flagged `sizePending` /
 * `divergencePending` — and pushes each worktree's COMPLETE current metrics as
 * they land, so this is a plain overwrite keyed by `worktreePath`: no merging
 * of partial state, and applying the same push twice is a no-op.
 *
 * Returns the SAME array when nothing changed (a push for a worktree that
 * isn't in this list, or values already applied), so a state setter can skip
 * a re-render. Generic over the row so the Git tab's `RepoWorktree` and the
 * Storage survey's `StorageWorktree` share it.
 */
export function applyWorktreeMetrics<T extends WorktreeMetricsFields>(
  rows: T[],
  push: WorktreeMetricsFields,
): T[] {
  let changed = false;
  const next = rows.map((row) => {
    if (row.worktreePath !== push.worktreePath) return row;
    if (
      row.sizeBytes === push.sizeBytes
      && row.sizePending === push.sizePending
      && row.mergedIntoBase === push.mergedIntoBase
      && row.aheadOfBase === push.aheadOfBase
      && row.divergencePending === push.divergencePending
    ) return row;
    changed = true;
    return {
      ...row,
      sizeBytes: push.sizeBytes,
      sizePending: push.sizePending,
      mergedIntoBase: push.mergedIntoBase,
      aheadOfBase: push.aheadOfBase,
      divergencePending: push.divergencePending,
    };
  });
  return changed ? next : rows;
}

/**
 * A survey row after a metrics push: the metrics overwritten AND the verdict
 * re-derived, because the push may have turned "unknown" into "safe".
 */
export function applyStorageWorktreeMetrics(rows: StorageWorktree[], push: WorktreeMetricsFields): StorageWorktree[] {
  const next = applyWorktreeMetrics(rows, push);
  if (next === rows) return rows;
  return next.map((row) => (row.worktreePath === push.worktreePath ? { ...row, verdict: storageWorktreeVerdict(row) } : row));
}
