/**
 * jobWorktree — small helpers for the Worktree workflow node.
 *
 * Worktree+branch provisioning is a first-class, visible workflow node
 * (`server/src/workflow/executors/worktree.ts`): an agent's graph that contains
 * a Worktree node runs each job on an isolated per-ticket branch. This module
 * holds the pure branch-slug helper shared by the node executor (and any
 * caller that needs to compute the same deterministic slug).
 */

/**
 * Deterministic worktree branch slug: `ticket-<first 8 chars of the canonical
 * task id>` (falls back to the job id when there is no canonical task). The
 * `ticket-<8hex>` shape is what the BE pull_request webhook auto-links PRs by,
 * so changing it breaks auto-linking.
 */
export function strictCoderWorktreeSlug(jobId: string, canonicalTaskId?: string | null): string {
  return `ticket-${(canonicalTaskId ?? jobId).slice(0, 8)}`;
}

export interface ProvisionWorktreeDeps {
  jobService: { setGitBranch(id: string, branch: string, worktreePath?: string): unknown };
  projectService:
    | {
        get(id: string): {
          startingFolder?: string | null;
          /** Computed effective base branch (override ?? github default mirror ?? null). */
          baseBranch?: string | null;
          github?: { defaultBranch?: string | null } | null;
        } | null | undefined;
      }
    | undefined;
  worktreeManager:
    | { create(key: string, tankProjectPath: string, baseBranch: string): Promise<{ branch: string; worktreePath: string }> }
    | undefined;
  /**
   * Optional: durable task-state store. When present, the provisioned branch is
   * also recorded on the TASK (keyed by canonical task id) so it survives the
   * job being hard-deleted — letting a PR be resolved back to its task by branch.
   */
  canonicalTaskExecutionStateService?: {
    setGitBranchByCanonicalTaskId(canonicalTaskId: string, gitBranch: string): void;
  };
}

/**
 * Provision an isolated git worktree+branch for a job and record it
 * (gitBranch/gitWorktreePath) so the terminal runs inside it via
 * `defaultCwdForJob`. Shared by BOTH job-creation entry points — the
 * interactive `POST /api/jobs` handler and the scheduled `JobCreator` — so the
 * per-task `useWorktree` flag behaves identically on either path.
 *
 * ALWAYS non-fatal: returns `false` (and logs) when there is no project, the
 * project is not a git checkout (no `startingFolder`), or git fails. The job
 * then simply runs in the shared checkout. It never throws.
 *
 * Uses the deterministic `ticket-<8hex>` slug (`strictCoderWorktreeSlug`) so
 * the BE pull_request webhook auto-links PRs.
 */
/**
 * Decide whether a job should run on an isolated worktree+branch.
 *
 * `createBranch` is the caller's stated intent for THIS run — it carries the
 * "Run on an isolated branch" checkbox the user just saw, so when it is a real
 * boolean it decides, in both directions. `todoUseWorktree` is the linked task's
 * stored default, consulted only when the caller expressed no intent (e.g. the
 * scheduled path, or a client that omits the field).
 *
 * The two used to be OR'd, which meant unchecking the box on a task whose stored
 * flag was `true` still provisioned a branch.
 */
export function shouldProvisionWorktree(
  createBranch: boolean | undefined,
  todoUseWorktree: boolean | undefined,
): boolean {
  if (typeof createBranch === 'boolean') return createBranch;
  return todoUseWorktree === true;
}

export async function provisionWorktreeForJob(
  deps: ProvisionWorktreeDeps,
  args: { jobId: string; projectId: string | null | undefined; canonicalTaskId: string | null | undefined },
): Promise<boolean> {
  const { jobService, projectService, worktreeManager, canonicalTaskExecutionStateService } = deps;
  if (!args.projectId || !projectService || !worktreeManager) return false;

  const project = projectService.get(args.projectId);
  const startingFolder = project?.startingFolder;
  if (!startingFolder) {
    console.warn(`[jobWorktree] job ${args.jobId}: project has no working folder — running in shared checkout`);
    return false;
  }

  const baseBranch = project?.baseBranch || project?.github?.defaultBranch || 'main';
  // Key the worktree by TICKET (canonical task id), not job — a second job on
  // the same ticket reuses the same worktree+branch.
  const key = strictCoderWorktreeSlug(args.jobId, args.canonicalTaskId);
  try {
    const worktree = await worktreeManager.create(key, startingFolder, baseBranch);
    jobService.setGitBranch(args.jobId, worktree.branch, worktree.worktreePath);
    // Mirror the branch onto the durable task state so a PR can be resolved back
    // to its task even after the job is deleted. Keyed by canonical task id.
    if (args.canonicalTaskId && canonicalTaskExecutionStateService) {
      canonicalTaskExecutionStateService.setGitBranchByCanonicalTaskId(args.canonicalTaskId, worktree.branch);
    }
    console.log(`[jobWorktree] job ${args.jobId}: provisioned worktree on ${worktree.branch} at ${worktree.worktreePath}`);
    return true;
  } catch (err: any) {
    console.error(
      `[jobWorktree] job ${args.jobId}: worktree provisioning failed — running in shared checkout:`,
      err?.message ?? err,
    );
    return false;
  }
}
