import type { WorkflowNode } from '@runhq/server-protocol';
import type { NodeExecutor, ExecutionContext } from './base.js';
import { resolveString } from '../templating.js';
import { memoryTemplateValue } from '../memoryTools.js';
import { strictCoderWorktreeSlug } from '../jobWorktree.js';

type WorktreeNode = Extract<WorkflowNode, { type: 'worktree' }>;

/** Minimal slices of the services the executor needs (structural — easy to test). */
export interface WorktreeNodeJobService {
  get(id: string): { projectId?: string | null; todoId?: string | null; gitBranch?: string | null; gitWorktreePath?: string | null } | null | undefined;
  setGitBranch(id: string, branch: string, worktreePath?: string): unknown;
}

export interface WorktreeNodeProjectService {
  get(id: string): {
    startingFolder?: string | null;
    /** Computed effective base branch (override ?? github default mirror ?? null). */
    baseBranch?: string | null;
    github?: { defaultBranch?: string | null } | null;
  } | null | undefined;
}

export interface WorktreeNodeManager {
  create(
    key: string,
    tankProjectPath: string,
    baseBranch: string,
  ): Promise<{ branch: string; worktreePath: string; headCommit: string }>;
}

export interface WorktreeNodeExecutorDeps {
  jobService: WorktreeNodeJobService;
  projectService: WorktreeNodeProjectService;
  worktreeManager: WorktreeNodeManager;
  /** Durable task-state store: mirrors the branch onto the task so a PR resolves to its task after the job is gone. */
  canonicalTaskExecutionStateService?: {
    setGitBranchByCanonicalTaskId(canonicalTaskId: string, gitBranch: string): void;
  };
}

/**
 * Worktree node — provisions an isolated git worktree + branch for the job and
 * records it on the job (gitBranch/gitWorktreePath). Downstream Terminal nodes
 * then run INSIDE the worktree because `defaultCwdForJob`
 * (wireWorkflowSubsystem.ts) reads the job's recorded worktree path live.
 *
 * It also sets `gitBranch` / `gitWorktreePath` on the in-run `$job` context so
 * later nodes can template them (`$job` is resolved once at run start, before
 * this node runs). That is the FULL extent of its effect on downstream nodes:
 * this node is pure environment provisioning. What the agent is told to do in
 * the worktree (e.g. the autonomous commit → push → `runhq ready-for-review`
 * finish-up) is prompt content and lives visibly in the Terminal node's
 * command — see AUTONOMOUS_FINISH_INSTRUCTIONS in workflow/templates.ts.
 *
 * Config (node.data):
 *   - baseBranch  — branch to fork from. Default: the project's computed base
 *                   branch (its override, else its GitHub default mirror),
 *                   else `main`. Supports `{{$job.*}}` templating.
 *   - branchName  — the branch slug (the part after `session/<jobId>/`).
 *                   Default: `ticket-<8hex of canonical task id>` (kept so the
 *                   BE auto-links PRs). Supports `{{$job.*}}` templating.
 */
export class WorktreeNodeExecutor implements NodeExecutor<WorktreeNode> {
  readonly type = 'worktree' as const;

  constructor(private deps: WorktreeNodeExecutorDeps) {}

  async execute(node: WorktreeNode, exec: ExecutionContext): Promise<unknown> {
    const job = this.deps.jobService.get(exec.jobId);
    if (!job) throw new Error('worktree: job not found');

    // Idempotent: if a worktree was already provisioned for this job (e.g. by
    // the shared job-creation helper provisionWorktreeForJob, which runs before
    // the graph), reuse it instead of creating a second one (which would error
    // on a branch-already-exists / worktree-already-exists conflict).
    if (job.gitBranch) {
      const job$existing = exec.ctx.$job as { gitBranch?: string; gitWorktreePath?: string } | undefined;
      if (job$existing) {
        job$existing.gitBranch = job.gitBranch;
        if (job.gitWorktreePath) job$existing.gitWorktreePath = job.gitWorktreePath;
      }
      exec.emit(`Worktree already provisioned on branch ${job.gitBranch}\n`);
      return { branch: job.gitBranch, worktreePath: job.gitWorktreePath ?? undefined, baseBranch: undefined };
    }

    if (!job.projectId) throw new Error('worktree: job has no project — cannot create a worktree');

    const project = this.deps.projectService.get(job.projectId);
    const startingFolder = project?.startingFolder;
    if (!startingFolder) {
      throw new Error('worktree: project has no working folder (not a git checkout) — cannot create a worktree');
    }

    const tplCtx = { ...exec.ctx, secret: exec.secrets ?? {}, memory: memoryTemplateValue(exec) };
    const job$ = exec.ctx.$job as { canonicalTaskId?: string; gitBranch?: string; gitWorktreePath?: string } | undefined;

    // Base branch: explicit config → project's computed base branch (override
    // → github default mirror) → 'main'.
    const baseBranch =
      resolveString((node.data.baseBranch ?? '').trim(), tplCtx).trim()
      || project?.baseBranch
      || project?.github?.defaultBranch
      || 'main';

    // Worktree key (branch name + path basename): explicit branchName config →
    // deterministic ticket-keyed default. Keyed by ticket, not job.
    const key =
      resolveString((node.data.branchName ?? '').trim(), tplCtx).trim()
      || strictCoderWorktreeSlug(exec.jobId, job$?.canonicalTaskId);

    const worktree = await this.deps.worktreeManager.create(key, startingFolder, baseBranch);

    // Record on the job FIRST so defaultCwdForJob resolves downstream terminals
    // into the worktree.
    this.deps.jobService.setGitBranch(exec.jobId, worktree.branch, worktree.worktreePath);
    // Mirror onto the durable task state (keyed by canonical task id) so a PR
    // resolves back to its task by branch even after the job is hard-deleted.
    if (job$?.canonicalTaskId && this.deps.canonicalTaskExecutionStateService) {
      this.deps.canonicalTaskExecutionStateService.setGitBranchByCanonicalTaskId(job$.canonicalTaskId, worktree.branch);
    }

    // Mutate the live $job ctx so subsequent nodes' templating sees the branch
    // ($job was resolved once at run start, before this node, with no worktree
    // set).
    if (job$) {
      job$.gitBranch = worktree.branch;
      job$.gitWorktreePath = worktree.worktreePath;
    }

    exec.emit(`Created worktree on branch ${worktree.branch}\n`);

    return { branch: worktree.branch, worktreePath: worktree.worktreePath, baseBranch };
  }
}
