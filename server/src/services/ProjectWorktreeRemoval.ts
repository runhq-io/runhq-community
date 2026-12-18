/**
 * ProjectWorktreeRemoval — remove a project's managed worktrees, the ONE code
 * path behind the Git tab's bulk delete (by branch) and the Storage section's
 * cleanup (by path — it also lists detached-HEAD trees, which have no branch).
 *
 * Both surfaces used to be able to drift: the Git tab's handler stopped
 * previews, removed the tree, cleared the jobs' pointers, gc'd the repo and
 * invalidated branch statuses inline; a second caller would have had to
 * repeat every step. This is that handler, lifted out, plus the one thing the
 * Storage cleanup adds — a **safe mode** that re-proves, at removal time,
 * that nothing is lost:
 *
 *  - no job that is not `completed` works in the tree (`in use`);
 *  - the branch landed — merged into base, or never diverged (`unmerged`
 *    otherwise), re-measured now rather than read from a cache;
 *  - the removal is UNFORCED, so git's own atomic check refuses a tree with
 *    modified or untracked files (`uncommitted`). Git-ignored files never
 *    block, here as everywhere in the product.
 *
 * The survey's verdict is advice; this is the proof. `force` is the explicit
 * "delete this worktree" the user confirmed in a dialog, and discards whatever
 * the tree holds — exactly what the Git tab has always done.
 *
 * Each requested branch or path is validated against the live `git worktree list`
 * before removal: one that is not a currently-listed managed worktree is
 * refused, never silently acted on, so this can't be coerced into removing
 * the main checkout or an arbitrary path. Removal is best-effort per branch —
 * one failure doesn't abort the rest — and the outcome is reported per request.
 */

import type { ServerEventBus } from '../events/ServerEventBus.js';
import { WorktreeDirtyError } from './WorktreeManager.js';
import { holdsWorktree, jobsInWorktree } from './git/worktreeIdentity.js';

export type WorktreeRemovalMode = 'safe' | 'force';

export interface WorktreeRemovalActor { userId: string; name: string | null }

export interface ProjectWorktreeRemovalDeps {
  projectService: {
    get(id: string): { startingFolder?: string | null; baseBranch?: string | null; github?: { defaultBranch?: string | null } | null } | null;
  };
  worktreeManager: {
    list(tankProjectPath: string): Promise<Array<{ branch: string; worktreePath: string }>>;
    deleteAt(worktreePath: string, branch: string | null, tankProjectPath: string, opts?: { force?: boolean }): Promise<void>;
    reclaimSpace(tankProjectPath: string): Promise<void>;
    resolveBaseBranch(repoPath: string, preferred: string | null): Promise<string | null>;
    baseMeasureRef(repoPath: string, baseBranch: string): Promise<string | null>;
    baseDivergence(worktreePath: string, baseBranch: string): Promise<{ aheadOfBase: number | null; mergedIntoBase: boolean | null }>;
  };
  jobService?: {
    listByProject(projectId: string, options?: { includeArchived?: boolean }): Array<{ id: string; status: string; gitBranch?: string | null; gitWorktreePath?: string | null }>;
    setGitBranch(id: string, branch: string | null, worktreePath: string | null): void;
    get(id: string): unknown;
  };
  /** Stops a preview still serving OUT of a worktree about to be removed. */
  prPreviewService?: { stopForJob(jobId: string, reason: 'worktree_deleted', actor?: WorktreeRemovalActor): void };
  eventBus?: Pick<ServerEventBus, 'emit'>;
}

export interface WorktreeRemovalOutcome {
  deleted: string[];
  failed: Array<{ branch: string; error: string }>;
}

export interface WorktreePathRemovalOutcome {
  deleted: string[];
  failed: Array<{ worktreePath: string; error: string }>;
}

/** The project has no linked checkout the worktrees could belong to. */
export class ProjectHasNoRepoError extends Error {
  constructor(projectId: string) {
    super(`Project ${projectId} has no linked repo`);
    this.name = 'ProjectHasNoRepoError';
  }
}

/** A tree a removal was asked for, resolved against the live listing (or not). */
type Target<K> = { key: K; tree: { branch: string; worktreePath: string } | null };

export class ProjectWorktreeRemoval {
  constructor(private readonly deps: ProjectWorktreeRemovalDeps) {}

  /** Remove worktrees by the branch checked out in them (the Git tab). */
  async remove(
    projectId: string,
    branches: readonly string[],
    opts: { mode: WorktreeRemovalMode; actor?: WorktreeRemovalActor },
  ): Promise<WorktreeRemovalOutcome> {
    const out = await this.removeListed(projectId, opts, (infos) => {
      const byBranch = new Map(infos.filter((wt) => wt.branch).map((wt) => [wt.branch, wt]));
      return [...new Set(branches)].map((branch) => ({ key: branch, tree: byBranch.get(branch) ?? null }));
    });
    return { deleted: out.deleted, failed: out.failed.map(({ key, error }) => ({ branch: key, error })) };
  }

  /**
   * Remove worktrees by their path as `git worktree list` reports it (the
   * Storage page). The path is the one identity every linked worktree has: a
   * detached-HEAD tree has no branch to be addressed by.
   */
  async removeAt(
    projectId: string,
    worktreePaths: readonly string[],
    opts: { mode: WorktreeRemovalMode; actor?: WorktreeRemovalActor },
  ): Promise<WorktreePathRemovalOutcome> {
    const out = await this.removeListed(projectId, opts, (infos) => {
      const byPath = new Map(infos.map((wt) => [wt.worktreePath, wt]));
      return [...new Set(worktreePaths)].map((worktreePath) => ({ key: worktreePath, tree: byPath.get(worktreePath) ?? null }));
    });
    return { deleted: out.deleted, failed: out.failed.map(({ key, error }) => ({ worktreePath: key, error })) };
  }

  private async removeListed<K>(
    projectId: string,
    opts: { mode: WorktreeRemovalMode; actor?: WorktreeRemovalActor },
    resolve: (infos: Array<{ branch: string; worktreePath: string }>) => Array<Target<K>>,
  ): Promise<{ deleted: K[]; failed: Array<{ key: K; error: string }> }> {
    const { projectService, worktreeManager, jobService, prPreviewService, eventBus } = this.deps;
    const project = projectService.get(projectId);
    const startingFolder = project?.startingFolder;
    if (!startingFolder) throw new ProjectHasNoRepoError(projectId);

    // The authoritative set of removable worktrees: only the linked worktrees
    // the listing surfaces (the main checkout and bare entries are already
    // excluded there). Each request resolves to the real on-disk path, so the
    // actual worktree is deleted even when it lives outside RunHQ's
    // ~/worktrees/ layout.
    const targets = resolve(await worktreeManager.list(startingFolder));

    // Safe mode measures divergence against what ORIGIN holds for the base —
    // the same yardstick as the job header, the Git tab and End Session — so a
    // local base that lags origin can't keep a merged worktree reading as
    // unmerged. Resolved once per call; null means no verdict, no safe removal.
    let baseRef: string | null = null;
    if (opts.mode === 'safe') {
      const preferred = project?.baseBranch ?? project?.github?.defaultBranch ?? null;
      const baseBranch = await worktreeManager.resolveBaseBranch(startingFolder, preferred);
      baseRef = baseBranch ? await worktreeManager.baseMeasureRef(startingFolder, baseBranch) : null;
    }

    const deleted: K[] = [];
    const deletedBranches: string[] = [];
    const failed: Array<{ key: K; error: string }> = [];
    for (const { key, tree } of targets) {
      if (!tree) {
        failed.push({ key, error: 'Not a managed worktree' });
        continue;
      }
      const { branch, worktreePath } = tree;
      try {
        if (opts.mode === 'safe') {
          const refusal = await this.safeRefusal(projectId, worktreePath, baseRef);
          if (refusal) {
            failed.push({ key, error: refusal });
            continue;
          }
        }
        // Tear down any state tied to jobs that provisioned this tree before
        // it disappears from under them: stop PR previews, then clear the
        // now-dangling branch/worktree pointers so the job no longer refers to
        // a path about to be removed. A job is tied to the tree by its branch
        // or, for a detached tree, by its recorded path. Attributed to the
        // deleting user so their own "notify me when free" watch isn't
        // answered by their own deletion.
        const projectJobs = jobService?.listByProject(projectId) ?? [];
        const inTree = new Set(await jobsInWorktree(worktreePath, projectJobs));
        const jobsOnTree = projectJobs.filter((j) => inTree.has(j) || (!!branch && j.gitBranch === branch));
        for (const job of jobsOnTree) prPreviewService?.stopForJob(job.id, 'worktree_deleted', opts.actor);
        await worktreeManager.deleteAt(worktreePath, branch || null, startingFolder, { force: opts.mode === 'force' });
        for (const job of jobsOnTree) {
          jobService?.setGitBranch(job.id, null, null);
          const updated = jobService?.get(job.id);
          if (updated) eventBus?.emit('job:change', updated as never, 'updated');
        }
        deleted.push(key);
        if (branch) deletedBranches.push(branch);
      } catch (err) {
        if (err instanceof WorktreeDirtyError) {
          // Git's own check, at the moment of removal: the tree holds modified
          // or untracked files. Safe mode's last word, and the reason it is
          // unforced — the survey's reading and this refusal cannot disagree.
          failed.push({ key, error: 'The worktree has uncommitted changes' });
        } else {
          failed.push({ key, error: err instanceof Error ? err.message : 'Failed to delete worktree' });
        }
      }
    }

    // Reclaim the disk the deleted trees were holding in the shared object
    // store. Removing a worktree frees its checkout immediately, but the branch's
    // history isn't returned to the filesystem until a gc prunes it — so without
    // this the disk barely moves after a cleanup. Fire-and-forget (gc can repack
    // the whole repo and must not block the response — or risk a gateway
    // timeout); reclaimSpace swallows its own errors.
    if (deleted.length > 0) void worktreeManager.reclaimSpace(startingFolder);

    // Those branches are gone: evict their memoised statuses and tell clients to
    // stop trusting what they hold for them.
    if (deletedBranches.length > 0) eventBus?.emit('branch-status:invalidated', { projectId, branches: deletedBranches });

    return { deleted, failed };
  }

  /**
   * Why safe mode must not remove this tree, or null when nothing it can see
   * objects. Dirtiness is deliberately NOT checked here: the unforced removal
   * asks git, atomically, at the moment it matters.
   */
  private async safeRefusal(projectId: string, worktreePath: string, baseRef: string | null): Promise<string | null> {
    if (await this.inUse(projectId, worktreePath)) return 'A job is still working in this worktree';
    if (!baseRef) return 'The base branch could not be resolved';
    const { aheadOfBase, mergedIntoBase } = await this.deps.worktreeManager.baseDivergence(worktreePath, baseRef);
    if (mergedIntoBase === null && aheadOfBase === null) return 'Could not tell whether the branch was merged';
    if (mergedIntoBase !== true && aheadOfBase !== 0) return 'The branch has commits that are not in the base branch';
    return null;
  }

  /**
   * Is a job still live in this tree? The same rule as JobWorktreeCleanup and
   * the Storage survey — `holdsWorktree` (archived jobs included), identity by
   * realpath (`jobsInWorktree`).
   */
  private async inUse(projectId: string, worktreePath: string): Promise<boolean> {
    const holders = (this.deps.jobService?.listByProject(projectId, { includeArchived: true }) ?? []).filter(holdsWorktree);
    return (await jobsInWorktree(worktreePath, holders)).length > 0;
  }
}
