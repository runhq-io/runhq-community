/**
 * JobWorktreeCleanup — remove a job's isolated worktree, optionally only when
 * doing so cannot lose work.
 *
 * Worktrees are never removed as a side effect of a job ending (see
 * {@link JobLifecycleService}): the checkout is the user's work and outlives
 * the session that produced it. But a worktree whose branch has already landed
 * is pure disk cost, and on a long-lived workspace those accumulate into tens
 * of gigabytes. This is the one place that decides when removal is safe, so the
 * End Session affordance and the explicit delete endpoint cannot drift apart.
 *
 * The bar is "merged, or nothing to lose", and it needs BOTH available git
 * signals because neither is sufficient alone:
 *
 *  - `mergedIntoBase` reports LANDING: true for a squash- or rebase-merge (where
 *    the branch tip is not an ancestor of base, and patch-equivalence is the only
 *    evidence) and for a merge-commit land (where it is). Between them that is
 *    the common GitHub flow, and the majority of what piles up here.
 *  - It is FALSE for a branch that never diverged — nothing of it ever landed
 *    because it never had anything to land. `ahead === 0` is what identifies that
 *    case: such a branch has nothing to lose either.
 *
 * A dirty working tree vetoes both. Git-ignored files (`.env` and friends) are
 * NOT protected — git treats them as expendable and so does this; the dialog
 * says so. Anything modified or untracked means the answer is no.
 *
 * Two more things the branch signals can't see:
 *  - A worktree belongs to the TASK, and a later job on the same task reuses
 *    it. Ending one job must not pull the tree out from under another that is
 *    still working in it.
 *  - The path column is data, not proof. Only a path git itself lists as a
 *    linked worktree of the repo may be removed — never the main checkout,
 *    never a stale row pointing somewhere else.
 *
 * And the final word is git's: the guarded removal is UNFORCED, so a tree that
 * turns dirty between the assessment and the removal is refused by
 * `git worktree remove` itself, atomically. There is no window in which the
 * check and the delete can disagree.
 */

import type {
  Job, BranchWorkState, RepoBranchStatuses,
  WorktreeCleanupReason, WorktreeCleanupVerdict, WorktreeCleanupResult,
} from '@runhq/server-protocol';

export type { WorktreeCleanupReason, WorktreeCleanupVerdict, WorktreeCleanupResult };
import type { ServerEventBus } from '../events/ServerEventBus.js';
import { WorktreeDirtyError } from './WorktreeManager.js';
import { holdsWorktree, jobsInWorktree, realpathOrSelf } from './git/worktreeIdentity.js';

export interface JobWorktreeCleanupDeps {
  jobService: {
    get(id: string): Job | null;
    listByProject(projectId: string, options?: { includeArchived?: boolean }): Job[];
    setGitBranch(id: string, branch: string | null, worktreePath: string | null): void;
  };
  projectService: {
    get(id: string): { startingFolder?: string | null; baseBranch?: string | null; github?: { defaultBranch?: string | null } | null } | null;
  };
  worktreeManager: {
    /** The repo's linked worktrees — the only paths removal may ever touch. */
    list(tankProjectPath: string): Promise<Array<{ branch: string; worktreePath: string }>>;
    deleteAt(worktreePath: string, branch: string, tankProjectPath: string, opts?: { force?: boolean }): Promise<void>;
    getBranchWorkState(worktreePath: string, baseBranch: string | null): Promise<BranchWorkState>;
  };
  projectRepoService: {
    getBranchStatuses(
      projectId: string,
      branches: string[],
      opts?: { baseBranch?: string | null; conflictsFor?: string[] },
    ): Promise<RepoBranchStatuses>;
  };
  /** Stops a preview still serving OUT of the worktree we're about to remove. */
  prPreviewService?: { stopForJob(jobId: string, reason: 'worktree_deleted', actor?: CleanupActor): void };
  eventBus?: ServerEventBus;
}

/** Matches PreviewActor — the deleting user, so their own preview watch isn't self-answered. */
export interface CleanupActor { userId: string; name: string | null }

/**
 * Objections that are only about the job's OWN work — what a user who decided
 * the change isn't worth keeping may waive (see {@link WorktreeCleanupVerdict.discardable}).
 */
const DISCARDABLE: ReadonlySet<WorktreeCleanupReason> = new Set<WorktreeCleanupReason>(['unmerged', 'uncommitted']);

export class JobWorktreeCleanup {
  constructor(private readonly deps: JobWorktreeCleanupDeps) {}

  /**
   * The git-listed worktree that the job's recorded path refers to, or null
   * when git lists nothing there. Identity is by realpath (see
   * {@link realpathOrSelf}); the entry returned carries git's own path, which is
   * what removal must be handed.
   */
  private async findListed(startingFolder: string, recordedPath: string): Promise<{ branch: string; worktreePath: string } | null> {
    const listed = await this.deps.worktreeManager.list(startingFolder);
    const wanted = await realpathOrSelf(recordedPath);
    // Git reports realpaths, so resolving the RECORDED side alone almost always
    // matches outright — one syscall, not one per worktree. Resolving the
    // listed side is the fallback for a listing that isn't canonical.
    const direct = listed.find((wt) => wt.worktreePath === recordedPath || wt.worktreePath === wanted);
    if (direct) return direct;
    for (const wt of listed) {
      if ((await realpathOrSelf(wt.worktreePath)) === wanted) return wt;
    }
    return null;
  }

  /** The project's base branch: explicit override, else the linked GitHub default. */
  private baseBranchFor(projectId: string): string | null {
    const project = this.deps.projectService.get(projectId);
    return project?.baseBranch ?? project?.github?.defaultBranch ?? null;
  }

  /**
   * Can this job's worktree be removed without losing anything? Re-derived from
   * git on every call — a client's cached view of merged-ness is advisory, never
   * authorisation, and the working tree can turn dirty between a dialog opening
   * and the user confirming it.
   */
  async assess(job: Job): Promise<WorktreeCleanupVerdict> {
    const { safe, reason, branch } = await this.judge(job);
    return { safe, reason, branch, discardable: !safe && DISCARDABLE.has(reason) };
  }

  private async judge(job: Job): Promise<Omit<WorktreeCleanupVerdict, 'discardable'>> {
    const branch = job.gitBranch ?? null;
    if (!job.gitWorktreePath || !branch) return { safe: false, reason: 'no_worktree', branch };
    if (!job.projectId) return { safe: false, reason: 'no_repo', branch };
    const startingFolder = this.deps.projectService.get(job.projectId)?.startingFolder;
    if (!startingFolder) return { safe: false, reason: 'no_repo', branch };

    // Only a path git lists as a LINKED worktree is removable. This excludes the
    // main checkout (list() never reports it) and any stale row whose path now
    // points at something else entirely.
    if (!(await this.findListed(startingFolder, job.gitWorktreePath))) {
      return { safe: false, reason: 'no_worktree', branch };
    }

    const baseBranch = this.baseBranchFor(job.projectId);
    if (baseBranch && branch === baseBranch) return { safe: false, reason: 'base_branch', branch };

    if (await this.inUseByAnother(job)) return { safe: false, reason: 'in_use', branch };

    const { statuses } = await this.deps.projectRepoService.getBranchStatuses(job.projectId, [branch], { baseBranch });
    const status = statuses.find((s) => s.branch === branch);
    // Unresolvable branch, or a base git couldn't resolve: no verdict, no delete.
    if (!status || (status.mergedIntoBase === null && status.ahead === null)) {
      return { safe: false, reason: 'unknown', branch };
    }

    const landed: WorktreeCleanupReason | null =
      status.mergedIntoBase === true ? 'merged'
        : status.ahead === 0 ? 'no_commits'
          : null;
    if (!landed) return { safe: false, reason: 'unmerged', branch };

    // Only now pay for the working-tree read: a dirty tree is a veto, but asking
    // costs a `git status` per call and an unmerged branch is already refused.
    const work = await this.deps.worktreeManager.getBranchWorkState(job.gitWorktreePath, baseBranch);
    if (work.uncommittedFiles > 0) return { safe: false, reason: 'uncommitted', branch };

    return { safe: true, reason: landed, branch };
  }

  /**
   * Is another job still live in this job's worktree? The worktree is the
   * task's, and a later job on the same task reuses it — see `holdsWorktree`
   * for which jobs count (archived ones included).
   */
  private async inUseByAnother(job: Job): Promise<boolean> {
    if (!job.projectId || !job.gitWorktreePath) return false;
    const holders = this.deps.jobService.listByProject(job.projectId, { includeArchived: true })
      .filter((other) => other.id !== job.id && holdsWorktree(other));
    return (await jobsInWorktree(job.gitWorktreePath, holders)).length > 0;
  }

  /**
   * Remove the worktree at the path the job recorded. `force` (the default —
   * the explicit "delete this worktree" action, where the user has been told
   * what they're discarding) discards whatever the tree holds; unforced, git
   * refuses a tree with modified/untracked files and throws
   * {@link WorktreeDirtyError}. Throws if git can't remove it (a locked tree
   * stays listed and usable).
   */
  async remove(job: Job, actor?: CleanupActor, opts: { force?: boolean } = {}): Promise<void> {
    const startingFolder = job.projectId ? this.deps.projectService.get(job.projectId)?.startingFolder : null;
    if (!startingFolder) throw new Error('Project has no checkout');
    const worktreePath = job.gitWorktreePath;
    if (!worktreePath) throw new Error('Job has no worktree');
    // The path column is data, not proof — and deleteAt() falls through to an
    // rm -rf when git doesn't recognise the path. Only what git lists as a
    // linked worktree of this repo may be removed, on EVERY path in here — and
    // it is git's own path for it that gets removed, not the recorded string.
    const listed = await this.findListed(startingFolder, worktreePath);
    if (!listed) throw new Error(`${worktreePath} is not a linked worktree of this repo`);
    // Even forced (the explicit delete), never pull a tree out from under a job
    // that is still live in it.
    if (await this.inUseByAnother(job)) throw new Error('Another job is still working in this worktree');

    // Anything still pointing INTO the worktree must be torn down before the
    // checkout goes: the deleting user rides along so a "slot is free" watch of
    // theirs isn't answered with a notification about their own deletion.
    this.deps.prPreviewService?.stopForJob(job.id, 'worktree_deleted', actor);

    await this.deps.worktreeManager.deleteAt(listed.worktreePath, job.gitBranch ?? job.id, startingFolder, opts);

    // The tree is gone: every job that pointed at it must stop, not just the
    // one being closed — a later job on the same task shares the path. Archived
    // rows included, or they'd keep dangling at a path that no longer exists.
    const ids = new Set([job.id]);
    if (job.projectId) {
      const sharing = await jobsInWorktree(worktreePath, this.deps.jobService.listByProject(job.projectId, { includeArchived: true }));
      for (const other of sharing) ids.add(other.id);
    }
    for (const id of ids) {
      this.deps.jobService.setGitBranch(id, null, null);
      const updated = this.deps.jobService.get(id);
      if (updated) this.deps.eventBus?.emit('job:change', updated, 'updated');
    }
  }

  /**
   * {@link assess}, then an UNFORCED {@link remove} on a safe verdict — or, with
   * `discardWork`, a forced one on a discardable verdict too. Git
   * re-checks the tree at removal, so a tree that turned dirty in between is
   * refused and reported as `uncommitted` — the honest outcome, not an error.
   */
  async removeIfSafe(job: Job, actor?: CleanupActor, opts: { discardWork?: boolean } = {}): Promise<WorktreeCleanupResult> {
    const verdict = await this.assess(job);
    // `discardWork`: the user chose to throw the job's own work away (they
    // decided the change isn't worth keeping). That lifts ONLY the objections
    // that are about that work — never another job's tree, the base branch, or
    // a verdict git couldn't give. And it is forced: the work being dirty is
    // exactly what they agreed to lose.
    const discard = opts.discardWork === true && (verdict.safe || verdict.discardable);
    if (!verdict.safe && !discard) return { deleted: false, reason: verdict.reason, branch: verdict.branch };
    try {
      await this.remove(job, actor, { force: discard });
    } catch (err) {
      if (err instanceof WorktreeDirtyError) return { deleted: false, reason: 'uncommitted', branch: verdict.branch };
      throw err;
    }
    return { deleted: true, reason: verdict.reason, branch: verdict.branch };
  }
}
