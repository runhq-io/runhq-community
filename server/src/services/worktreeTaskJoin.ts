import type { RepoWorktreeTask } from '@runhq/server-protocol';

/**
 * Branch → the task that owns it, for every worktree of a project — the join
 * both the Git tab's worktree list (`GET /repo/worktrees`) and the Storage
 * survey draw a worktree's title from. One implementation so the two lists
 * can never name the same worktree after different tasks.
 *
 * Three sources, in order:
 *
 * 1. A job LIVE on the branch right now. While one exists it is the freshest
 *    truth — the task it belongs to is the task working in that tree today,
 *    even if an older task's row still claims the same branch name.
 *    `listByProject` is ordered sortOrder asc, createdAt desc; first wins.
 *
 * 2. The task's own execution-state row. `gitBranch` is written there at
 *    worktree-provision time and keyed by canonical task id BECAUSE the branch
 *    belongs to the TASK, not to any one job — the same durable link a PR
 *    keeps (`getTodoIdByBranch`). This is what survives: ending a session
 *    hard-deletes the job row (JobLifecycleService.delete) while the worktree
 *    and its branch stay on disk, so a job-only join silently dropped the
 *    title — and with it the row's searchability — the moment a session
 *    ended. The link is deliberately NOT cleared when a worktree is deleted
 *    (the PR path still needs it), so a branch name reused by a later task
 *    can be claimed by two rows; the more recently updated one wins rather
 *    than whichever the DB returned first.
 *
 * 3. Task rows born WITHOUT a project. Web-created tasks start with
 *    workspace_project_id NULL, so their row carries `projectId: ''` and the
 *    project-scoped read above never sees them — yet their worktree sits in
 *    this repo like any other. Matched by branch, last, so a projectless row
 *    can never outrank a task that actually belongs to this project; rows
 *    scoped to OTHER projects are never consulted.
 *
 * Sources 1–3 give a canonical task id per branch; the local todo it resolves
 * to (id + title + channel — what the client deep-links on) comes from the
 * task read service, which reaches the BE and may fail. That failure is
 * tolerated: every branch then resolves to `null` and the caller's list still
 * renders with its branches, which is the degraded answer both lists want.
 */
export interface WorktreeTaskJoinDeps {
  serverId: string;
  jobService?: {
    listByProject(projectId: string): Array<{ gitBranch?: string | null; todoId?: string | null }>;
  };
  todoService?: {
    listCanonicalTaskExecutionStatesByProject(projectId: string): Array<{ canonicalTaskId: string; gitBranch: string | null; updatedAt: number }>;
    listCanonicalTaskExecutionStatesByServer(serverId: string): Array<{ canonicalTaskId: string; projectId: string; gitBranch: string | null; updatedAt: number }>;
  };
  taskReadService?: {
    list(filters: { projectId: string; userId?: string }): Promise<Array<{ id: string; title: string; channelId: string; canonicalTaskId?: string | null }>>;
  };
}

export interface WorktreeTaskJoin {
  /** The task the branch belongs to, or null when none resolves. */
  taskFor(branch: string): RepoWorktreeTask | null;
  /** True when the local-task read failed — every `taskFor` is null for that reason, not because nothing owns the branch. */
  degraded: boolean;
}

/**
 * Resolve the join for one project. `userId` scopes the task read the way the
 * asking user's own Todo tab would (the BE filters what they may see).
 */
export async function resolveWorktreeTasks(
  deps: WorktreeTaskJoinDeps,
  projectId: string,
  userId?: string,
): Promise<WorktreeTaskJoin> {
  // canonicalTaskId → the local task descriptor the client needs to deep-link.
  let degraded = false;
  const byCanonicalId = new Map<string, RepoWorktreeTask>();
  if (deps.taskReadService) {
    try {
      const todos = await deps.taskReadService.list({ projectId, userId });
      for (const todo of todos) {
        if (todo.canonicalTaskId) {
          byCanonicalId.set(todo.canonicalTaskId, { id: todo.id, title: todo.title, channelId: todo.channelId });
        }
      }
    } catch (err) {
      degraded = true;
      console.warn('[worktreeTaskJoin] task resolution failed — worktrees resolve without tasks:', err);
    }
  }

  const canonicalIdByBranch = new Map<string, string>();
  for (const job of deps.jobService?.listByProject(projectId) ?? []) {
    if (job.gitBranch && job.todoId && !canonicalIdByBranch.has(job.gitBranch)) {
      canonicalIdByBranch.set(job.gitBranch, job.todoId);
    }
  }
  const byRecency = (a: { updatedAt: number }, b: { updatedAt: number }) => b.updatedAt - a.updatedAt;
  const states = [...(deps.todoService?.listCanonicalTaskExecutionStatesByProject(projectId) ?? [])].sort(byRecency);
  for (const state of states) {
    if (state.gitBranch && !canonicalIdByBranch.has(state.gitBranch)) {
      canonicalIdByBranch.set(state.gitBranch, state.canonicalTaskId);
    }
  }
  const projectless = (deps.todoService?.listCanonicalTaskExecutionStatesByServer(deps.serverId) ?? [])
    .filter((state) => state.projectId === '')
    .sort(byRecency);
  for (const state of projectless) {
    if (state.gitBranch && !canonicalIdByBranch.has(state.gitBranch)) {
      canonicalIdByBranch.set(state.gitBranch, state.canonicalTaskId);
    }
  }

  return {
    degraded,
    taskFor(branch: string): RepoWorktreeTask | null {
      const canonicalId = canonicalIdByBranch.get(branch);
      return (canonicalId ? byCanonicalId.get(canonicalId) : undefined) ?? null;
    },
  };
}
