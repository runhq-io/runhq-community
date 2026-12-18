/**
 * Keep a job's recorded branch on the branch its worktree is actually on.
 *
 * `jobs.git_branch` is how everything outside the worktree finds a job's work:
 * the deploy pipeline's merged-branch net turns "Merge branch 'X'" in a deploy
 * range into the ticket to promote (`DeployService.ticketsMergedInRange` →
 * `getByGitBranch`), the job header reads its PR/merge state from it, preview
 * and auto-close look it up, and a vanished worktree is restored onto it. It is
 * written once, when the worktree is provisioned.
 *
 * The coder is free to move its worktree, though, and does: asked for a
 * different change on a job whose first PR already merged, it starts a fresh
 * branch off `main` for the new work. From then on the record pointed at the
 * branch that already shipped, so when the new branch was merged — straight to
 * `main`, as "Merge branch 'tools-download-names'" — the deploy net could not
 * name its ticket, the ticket sat at `done` below the `merged` floor every
 * promotion starts from, and no number of deploys moved it. The header kept
 * showing the first PR's "Merged" the whole time.
 *
 * So the record follows the worktree, observed while the session runs and at
 * every turn end. Not every branch a worktree can sit on is the job's work,
 * though — see {@link branchToAdopt}.
 */

/** Why a worktree's branch was not adopted (for logs and tests). */
export type BranchFollowSkip =
  | 'detached'
  | 'unchanged'
  | 'shared'
  | 'held_by_other_job';

export type BranchFollowDecision =
  | { adopt: true; branch: string }
  | { adopt: false; reason: BranchFollowSkip };

/**
 * Should the job's record move to the branch its worktree is on?
 *
 * - **detached** (`HEAD`): there is no branch to name. A coder that detaches to
 *   merge its branch into base (`git switch --detach origin/main && git merge
 *   …`) is exactly the moment the record must NOT be dropped: the branch it
 *   just merged is the one a deploy will need to find. The record stays.
 * - **shared**: the project's base branch or a deploy environment's branch.
 *   Those belong to everyone; naming one job's ticket after them would make
 *   every merge of base into anything read as that ticket's work.
 * - **held by another job**: someone else's branch, which a coder may check out
 *   to look at. Pointing this job at it would split one branch's PR, deploy and
 *   cleanup between two jobs.
 */
export function branchToAdopt(input: {
  /** `git rev-parse --abbrev-ref HEAD` in the worktree; `HEAD` when detached. */
  worktreeBranch: string;
  /** What the job currently records. */
  recordedBranch: string | null;
  /** Branches no single job owns: the project's base and its deploy environments'. */
  sharedBranches: ReadonlySet<string>;
  /** Other jobs that record `worktreeBranch` (this job excluded by the caller or not). */
  jobIdsOnBranch: readonly string[];
  jobId: string;
}): BranchFollowDecision {
  const branch = input.worktreeBranch.trim();
  if (!branch || branch === 'HEAD') return { adopt: false, reason: 'detached' };
  if (branch === input.recordedBranch) return { adopt: false, reason: 'unchanged' };
  if (input.sharedBranches.has(branch)) return { adopt: false, reason: 'shared' };
  if (input.jobIdsOnBranch.some((id) => id !== input.jobId)) return { adopt: false, reason: 'held_by_other_job' };
  return { adopt: true, branch };
}

export interface FollowJobBranchJob {
  id: string;
  projectId: string;
  gitBranch?: string | null;
  gitWorktreePath?: string | null;
  todoId?: string | null;
}

export interface FollowJobBranchDeps {
  /** The worktree's checked-out branch (`HEAD` when detached). */
  readWorktreeBranch: (worktreePath: string) => Promise<string>;
  /** The project's base branch and its deploy environments' branches. */
  sharedBranches: (projectId: string) => ReadonlySet<string>;
  jobIdsOnBranch: (branch: string) => string[];
  /** Persist the job's branch (keeps its worktree path). Returns the updated job, or null if refused. */
  setJobBranch: (jobId: string, branch: string, worktreePath: string) => { gitBranch?: string | null } | null;
  /**
   * Mirror onto the ticket's durable execution state — the job-independent link
   * a PR keeps to its ticket once the job is gone (`getTodoIdByBranch`).
   */
  setTicketBranch: (todoId: string, branch: string) => void;
  /** Tell listeners the job changed. */
  onChanged: (jobId: string) => void;
}

/**
 * Observe the job's worktree and adopt its branch when {@link branchToAdopt}
 * says so. Returns the adopted branch, or null. Never throws: an unreadable
 * worktree is no evidence of where the work is, so the record stays.
 */
export async function followJobBranch(job: FollowJobBranchJob, deps: FollowJobBranchDeps): Promise<string | null> {
  const worktreePath = job.gitWorktreePath;
  // A job without its own worktree works in the project's shared checkout,
  // whose branch is not this job's to claim.
  if (!worktreePath) return null;
  let worktreeBranch: string;
  try {
    worktreeBranch = await deps.readWorktreeBranch(worktreePath);
  } catch (err) {
    console.warn(`[jobBranchFollow] could not read the branch of job ${job.id}'s worktree:`, (err as Error)?.message ?? err);
    return null;
  }
  const decision = branchToAdopt({
    worktreeBranch,
    recordedBranch: job.gitBranch ?? null,
    sharedBranches: deps.sharedBranches(job.projectId),
    jobIdsOnBranch: deps.jobIdsOnBranch(worktreeBranch.trim()),
    jobId: job.id,
  });
  if (!decision.adopt) {
    if (decision.reason === 'shared' || decision.reason === 'held_by_other_job') {
      console.log(`[jobBranchFollow] job ${job.id} worktree is on ${worktreeBranch.trim()} (${decision.reason}); keeping ${job.gitBranch ?? 'no branch'}`);
    }
    return null;
  }
  const previous = job.gitBranch ?? null;
  const updated = deps.setJobBranch(job.id, decision.branch, worktreePath);
  // setGitBranch refuses some moves (a private browser job's branch); it then
  // returns the job unchanged, which is not an adoption.
  if (!updated || updated.gitBranch !== decision.branch) return null;
  if (job.todoId) deps.setTicketBranch(job.todoId, decision.branch);
  console.log(`[jobBranchFollow] job ${job.id} moved from ${previous ?? 'no branch'} to ${decision.branch}`);
  deps.onChanged(job.id);
  return decision.branch;
}
