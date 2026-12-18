import { eq, and, isNull, isNotNull } from 'drizzle-orm';
import type { CanonicalTask } from '@runhq/server-protocol';
import type { DrizzleDb } from '../db/index.js';
import { canonicalTaskExecutionStates } from '../db/schema.js';

type CanonicalTaskExecutionStateRow = typeof canonicalTaskExecutionStates.$inferSelect;

export type CanonicalTaskExecutionState = {
  todoId: string;
  canonicalTaskId: string;
  serverId: string;
  projectId: string;
  channelId: string | null;
  assignedAgentId: string | null;
  jobId: string | null;
  gitBranch: string | null;
  /** Epoch ms the task first entered a deployed status, or null. */
  deployedAt: number | null;
  sortOrder: number;
  isPinned: boolean;
  createdAt: number;
  updatedAt: number;
};

/**
 * Workspace-local execution-state for BE-owned canonical tasks. Stores only the
 * presentation/assignment fields that make sense locally (sortOrder, isPinned,
 * assignedAgentId, jobId). Everything else about the task (title, description,
 * status, comments, activity, visibility, etc.) lives on BE canonical tasks.
 */
export class CanonicalTaskExecutionStateService {
  constructor(private db: DrizzleDb, private _dataDir?: string) {
    // Clean up orphaned job references on startup
    this.db.run(/*sql*/`
      UPDATE canonical_task_execution_states SET assigned_agent_id = NULL, job_id = NULL, updated_at = ${Date.now()}
      WHERE job_id IS NOT NULL AND job_id NOT IN (SELECT id FROM jobs)
    `);
    // Tasks from before the task-level branch existed know their branch only
    // through the job that ran on it; copy it up so it outlives that job like
    // every newer task's does. Rows that already carry a branch are untouched.
    this.db.run(/*sql*/`
      UPDATE canonical_task_execution_states
      SET git_branch = (SELECT git_branch FROM jobs WHERE jobs.id = canonical_task_execution_states.job_id)
      WHERE git_branch IS NULL
        AND job_id IN (SELECT id FROM jobs WHERE git_branch IS NOT NULL)
    `);
  }

  private toState(row: CanonicalTaskExecutionStateRow): CanonicalTaskExecutionState {
    return {
      todoId: row.todoId,
      canonicalTaskId: row.canonicalTaskId,
      serverId: row.serverId,
      projectId: row.projectId,
      channelId: row.channelId ?? null,
      assignedAgentId: row.assignedAgentId ?? null,
      jobId: row.jobId ?? null,
      gitBranch: row.gitBranch ?? null,
      deployedAt: row.deployedAt ?? null,
      sortOrder: row.sortOrder ?? 0,
      isPinned: !!row.isPinned,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private getNextSortOrder(serverId: string, channelId?: string | null): number {
    const row = channelId
      ? this.db.select({ max: canonicalTaskExecutionStates.sortOrder })
        .from(canonicalTaskExecutionStates)
        .where(eq(canonicalTaskExecutionStates.channelId, channelId))
        .get()
      : this.db.select({ max: canonicalTaskExecutionStates.sortOrder })
        .from(canonicalTaskExecutionStates)
        .where(eq(canonicalTaskExecutionStates.serverId, serverId))
        .get();
    return (row?.max ?? -1) + 1;
  }

  getCanonicalTaskExecutionState(todoIdOrCanonicalTaskId: string): CanonicalTaskExecutionState | null {
    return this.getCanonicalTaskExecutionStateByTodoId(todoIdOrCanonicalTaskId)
      ?? this.getCanonicalTaskExecutionStateByCanonicalTaskId(todoIdOrCanonicalTaskId);
  }

  getCanonicalTaskExecutionStateByTodoId(todoId: string): CanonicalTaskExecutionState | null {
    const row = this.db.select().from(canonicalTaskExecutionStates)
      .where(eq(canonicalTaskExecutionStates.todoId, todoId))
      .get();
    return row ? this.toState(row) : null;
  }

  getCanonicalTaskExecutionStateByCanonicalTaskId(canonicalTaskId: string): CanonicalTaskExecutionState | null {
    const row = this.db.select().from(canonicalTaskExecutionStates)
      .where(eq(canonicalTaskExecutionStates.canonicalTaskId, canonicalTaskId))
      .get();
    return row ? this.toState(row) : null;
  }

  /**
   * Record the task's isolated worktree branch (called at worktree-provision
   * time). Keyed by canonical task id because the branch belongs to the TASK,
   * not the job — it's reused across jobs and outlives any one of them. No-op
   * when no state row exists for the task yet.
   */
  setGitBranchByCanonicalTaskId(canonicalTaskId: string, gitBranch: string): void {
    this.db.update(canonicalTaskExecutionStates)
      .set({ gitBranch, updatedAt: Date.now() })
      .where(eq(canonicalTaskExecutionStates.canonicalTaskId, canonicalTaskId))
      .run();
  }

  /**
   * Move the task's recorded branch to the one its job's worktree has moved to
   * (see jobBranchFollow.ts). Keyed by todo id, like the other job-driven
   * writes here. No-op when no state row exists for the task.
   */
  setGitBranchByTodoId(todoId: string, gitBranch: string): void {
    this.db.update(canonicalTaskExecutionStates)
      .set({ gitBranch, updatedAt: Date.now() })
      .where(eq(canonicalTaskExecutionStates.todoId, todoId))
      .run();
  }

  /**
   * Stamp the deploy anchor for the auto-close-deployed-jobs timer. Set-once:
   * preserves the EARLIEST deploy time so staging→prod re-promotion does not
   * reset the clock. Keyed by todo id. No-op when no state row exists yet or the
   * row already carries a `deployedAt`.
   */
  markDeployed(todoId: string, at: number): void {
    this.db.update(canonicalTaskExecutionStates)
      .set({ deployedAt: at, updatedAt: Date.now() })
      .where(and(
        eq(canonicalTaskExecutionStates.todoId, todoId),
        // IS NULL — set-once. drizzle's `isNull` keeps this a single statement.
        isNull(canonicalTaskExecutionStates.deployedAt),
      ))
      .run();
  }

  /**
   * Clear the deploy anchor when a task leaves a deployed status (reopened,
   * moved back to `merged` by a follow-up PR, dragged back on the board).
   * Keeps the invariant `deployedAt != null ⟺ task is currently deployed`.
   * Only touches a row that actually carries an anchor — this runs on every
   * status observation (see deployedAnchorSync), and an unconditional write
   * would bump `updatedAt` on every already-consistent row. No-op when no
   * state row exists.
   */
  clearDeployed(todoId: string): void {
    this.db.update(canonicalTaskExecutionStates)
      .set({ deployedAt: null, updatedAt: Date.now() })
      .where(and(
        eq(canonicalTaskExecutionStates.todoId, todoId),
        isNotNull(canonicalTaskExecutionStates.deployedAt),
      ))
      .run();
  }

  /**
   * Resolve a task's local todo id from its worktree branch — the durable,
   * job-independent link a PR keeps to its task (the producing job is
   * hard-deleted on unassign). Returns null when no task owns that branch.
   */
  getTodoIdByBranch(serverId: string, gitBranch: string): string | null {
    const row = this.db.select({ todoId: canonicalTaskExecutionStates.todoId })
      .from(canonicalTaskExecutionStates)
      .where(and(
        eq(canonicalTaskExecutionStates.serverId, serverId),
        eq(canonicalTaskExecutionStates.gitBranch, gitBranch),
      ))
      .get();
    return row?.todoId ?? null;
  }

  listCanonicalTaskExecutionStatesByServer(serverId: string): CanonicalTaskExecutionState[] {
    const rows = this.db.select().from(canonicalTaskExecutionStates)
      .where(eq(canonicalTaskExecutionStates.serverId, serverId))
      .all();
    return rows.map((row) => this.toState(row));
  }

  listCanonicalTaskExecutionStatesByProject(projectId: string): CanonicalTaskExecutionState[] {
    const rows = this.db.select().from(canonicalTaskExecutionStates)
      .where(eq(canonicalTaskExecutionStates.projectId, projectId))
      .all();
    return rows.map((row) => this.toState(row));
  }

  listCanonicalTaskExecutionStatesByChannel(channelId: string): CanonicalTaskExecutionState[] {
    const rows = this.db.select().from(canonicalTaskExecutionStates)
      .where(eq(canonicalTaskExecutionStates.channelId, channelId))
      .all();
    return rows.map((row) => this.toState(row));
  }

  ensureCanonicalTaskExecutionState(task: CanonicalTask): CanonicalTaskExecutionState {
    const existing = this.getCanonicalTaskExecutionStateByCanonicalTaskId(task.id);
    if (existing) {
      return this.syncCanonicalTaskExecutionState(existing.todoId, task) ?? existing;
    }

    const todoId = task.id;
    const now = Date.now();
    const createdAt = Date.parse(task.createdAt) || now;
    // Materializing the local row is not a change to the task: seeding
    // updatedAt with the read time would make every "newest first" sort
    // order tasks by when this server first saw them (see the sync note below).
    const canonicalUpdatedAt = Date.parse(task.updatedAt);
    const updatedAt = Number.isNaN(canonicalUpdatedAt) ? now : canonicalUpdatedAt;
    const nextOrder = this.getNextSortOrder(task.serverId, task.workspaceChannelId ?? null);

    this.db.insert(canonicalTaskExecutionStates).values({
      todoId,
      canonicalTaskId: task.id,
      serverId: task.serverId,
      projectId: task.workspaceProjectId ?? '',
      channelId: task.workspaceChannelId ?? null,
      assignedAgentId: null,
      jobId: null,
      sortOrder: nextOrder,
      isPinned: 0,
      createdAt,
      updatedAt,
    }).onConflictDoNothing().run();

    const ensured = this.getCanonicalTaskExecutionStateByTodoId(todoId);
    if (!ensured) {
      throw new Error(`Failed to ensure canonical task execution state for ${task.id}`);
    }
    return ensured;
  }

  syncCanonicalTaskExecutionState(todoId: string, task: CanonicalTask): CanonicalTaskExecutionState | null {
    const existing = this.getCanonicalTaskExecutionStateByTodoId(todoId)
      ?? this.getCanonicalTaskExecutionStateByCanonicalTaskId(task.id);
    if (!existing) return null;
    return this.syncLoadedCanonicalTaskExecutionState(existing, task);
  }

  /**
   * {@link syncCanonicalTaskExecutionState} for a row the caller has already
   * loaded — the list path, which reads every row of the server once and then
   * syncs each against its canonical task. Comparing the row in hand costs
   * nothing; re-reading it by todoId first was one SELECT per task per list
   * (1,492 per /api/init on the dogfood workspace, ~600 ms, for a no-op).
   */
  syncLoadedCanonicalTaskExecutionState(existing: CanonicalTaskExecutionState, task: CanonicalTask): CanonicalTaskExecutionState {
    const nextCanonicalTaskId = task.id;
    const nextServerId = task.serverId;
    const nextProjectId = task.workspaceProjectId ?? '';
    const nextChannelId = task.workspaceChannelId ?? null;

    // Sync must be a no-op when nothing has changed. Bumping updatedAt on every
    // read is what surfaced as the "Last updated" sort looking inverted: every
    // list() pass would rewrite every row's updatedAt in iteration order, and
    // mergeCanonicalTaskWithExecutionState's Math.max(canonical, exec) then
    // collapses real "last touched" timestamps into the latest read time.
    if (
      existing.canonicalTaskId === nextCanonicalTaskId
      && existing.serverId === nextServerId
      && existing.projectId === nextProjectId
      && existing.channelId === nextChannelId
    ) {
      return existing;
    }

    this.db.update(canonicalTaskExecutionStates).set({
      canonicalTaskId: nextCanonicalTaskId,
      serverId: nextServerId,
      projectId: nextProjectId,
      channelId: nextChannelId,
      updatedAt: Date.now(),
    }).where(eq(canonicalTaskExecutionStates.todoId, existing.todoId)).run();

    return this.getCanonicalTaskExecutionStateByTodoId(existing.todoId) ?? existing;
  }

  updateCanonicalTaskExecutionState(
    todoIdOrCanonicalTaskId: string,
    input: {
      assignedAgentId?: string | null;
      jobId?: string | null;
      sortOrder?: number;
      isPinned?: boolean;
      projectId?: string;
      channelId?: string | null;
    },
  ): CanonicalTaskExecutionState | null {
    const existing = this.getCanonicalTaskExecutionState(todoIdOrCanonicalTaskId);
    if (!existing) return null;

    const updates: Record<string, unknown> = { updatedAt: Date.now() };
    if (input.assignedAgentId !== undefined) updates.assignedAgentId = input.assignedAgentId;
    if (input.jobId !== undefined) updates.jobId = input.jobId;
    if (input.sortOrder !== undefined) updates.sortOrder = input.sortOrder;
    if (input.isPinned !== undefined) updates.isPinned = input.isPinned ? 1 : 0;
    if (input.projectId !== undefined) updates.projectId = input.projectId;
    if (input.channelId !== undefined) updates.channelId = input.channelId;

    this.db.update(canonicalTaskExecutionStates).set(updates)
      .where(eq(canonicalTaskExecutionStates.todoId, existing.todoId)).run();
    return this.getCanonicalTaskExecutionStateByTodoId(existing.todoId);
  }

  assignCanonicalTask(todoIdOrCanonicalTaskId: string, agentId: string | null, jobId?: string): CanonicalTaskExecutionState | null {
    return this.updateCanonicalTaskExecutionState(todoIdOrCanonicalTaskId, {
      assignedAgentId: agentId,
      jobId: jobId || null,
    });
  }

  unassignCanonicalTask(todoIdOrCanonicalTaskId: string): CanonicalTaskExecutionState | null {
    return this.updateCanonicalTaskExecutionState(todoIdOrCanonicalTaskId, {
      assignedAgentId: null,
      jobId: null,
    });
  }

  deleteCanonicalTaskExecutionState(todoIdOrCanonicalTaskId: string): boolean {
    const existing = this.getCanonicalTaskExecutionState(todoIdOrCanonicalTaskId);
    if (!existing) return false;
    const result = this.db.delete(canonicalTaskExecutionStates)
      .where(eq(canonicalTaskExecutionStates.todoId, existing.todoId))
      .run();
    return result.changes > 0;
  }

  reorder(todoIds: string[]): void {
    for (let i = 0; i < todoIds.length; i++) {
      this.db.update(canonicalTaskExecutionStates)
        .set({ sortOrder: i, updatedAt: Date.now() })
        .where(eq(canonicalTaskExecutionStates.todoId, todoIds[i]))
        .run();
    }
  }
}

/** Deprecated alias — use CanonicalTaskExecutionStateService. Kept to minimize diff churn. */
export { CanonicalTaskExecutionStateService as TodoService };
