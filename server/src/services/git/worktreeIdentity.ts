/**
 * What makes two worktree paths the SAME worktree, and which jobs HOLD one —
 * the two rules every service that removes or surveys worktrees shares
 * (`JobWorktreeCleanup`, `ProjectWorktreeRemoval`, `StorageService`), kept in
 * one place so they cannot drift.
 *
 * Identity is by realpath. Jobs record their worktree under the HOME the
 * workspace provisioned through (`/root/worktrees/<key>`) while git reports
 * the realpath (`/app/data/home/…` — entrypoint.sh symlinks `/root` there).
 * Comparing those two STRINGS would refuse every worktree that ever existed;
 * comparing what they resolve to is the only honest identity.
 */

import * as fs from 'fs';

/** A path as the filesystem knows it, or the path itself when it doesn't exist. */
export async function realpathOrSelf(p: string): Promise<string> {
  try {
    return await fs.promises.realpath(p);
  } catch {
    return p;
  }
}

/**
 * The jobs among `jobs` whose recorded worktree is the same tree as
 * `worktreePath`, in their original order.
 *
 * Every caller asks this of a whole project's jobs, and each `realpath` goes
 * through libuv's thread pool, where on a busy workspace it can wait behind
 * other filesystem work (measured live: p90 ~115ms). Comparing pairwise in a
 * loop resolved the target again for every candidate and awaited them one
 * after another — seconds for a few dozen jobs, which pushed End Session's
 * worktree probe past its deadline. So: an exact string
 * match costs nothing, the target is resolved at most once, and the remaining
 * candidates are resolved concurrently.
 */
export async function jobsInWorktree<T extends { gitWorktreePath?: string | null }>(
  worktreePath: string,
  jobs: readonly T[],
): Promise<T[]> {
  let wanted: Promise<string> | null = null;
  const matches = await Promise.all(jobs.map(async (job) => {
    const recorded = job.gitWorktreePath;
    if (!recorded) return false;
    if (recorded === worktreePath) return true;
    wanted ??= realpathOrSelf(worktreePath);
    const [mine, theirs] = await Promise.all([wanted, realpathOrSelf(recorded)]);
    return mine === theirs;
  }));
  return jobs.filter((_, i) => matches[i]);
}

/**
 * Does this job still hold its worktree — are its terminals and processes in
 * the tree? Any job that is not `completed`. Archived jobs count: the
 * post-deploy auto-archive archives an `idle` job WITHOUT tearing its session
 * down, so "archived" is not "gone". Callers that list jobs must therefore
 * ask with `includeArchived: true`.
 */
export function holdsWorktree(job: { status: string; gitWorktreePath?: string | null }): job is { status: string; gitWorktreePath: string } {
  return job.status !== 'completed' && !!job.gitWorktreePath;
}
