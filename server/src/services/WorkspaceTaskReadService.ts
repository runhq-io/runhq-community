import * as path from 'path';
import type { CanonicalTask, CanonicalTaskActivityEntry, CanonicalTaskAttachment, CanonicalTaskComment, Todo, TodoIndexEntry } from '@runhq/server-protocol';
import { isActiveTodoStatus, parseTicketCategory, toTodoIndexEntry, toTodoSummary, todoSourceTypeOf, workOriginOf } from '@runhq/server-protocol';
import type { Config } from '../config.js';
import type { CanonicalTaskExecutionState, TodoService } from './CanonicalTaskExecutionStateService.js';
import type { JobService } from './JobService.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';
import type { SimilarTicketsSearchResult, TaskStore } from '../edition/contracts.js';

type TodoListFilters = {
  projectId?: string | null;
  channelId?: string | null;
  serverId?: string;
  includeArchived?: boolean;
  userId?: string;
};

/** A cached BE answer for one read key (see `listForClients`). */
type CanonicalSnapshot = {
  tasks: CanonicalTask[];
  fetchedAt: number;
  /** The invalidation generation this answer belongs to; older = stale. */
  generation: number;
};

/** A snapshot older than this is re-fetched behind the read it just served. */
export const SNAPSHOT_REFRESH_AFTER_MS = 5_000;

/**
 * How many settled todos (done or beyond, cancelled) the lean init carries as
 * rows, newest first, beside every active one; the rest are paged in.
 */
export const RECENT_SETTLED_TODOS = 200;

/**
 * Reads tasks by sourcing canonical task data from BE and merging it with
 * workspace-local execution state (sortOrder, isPinned, assignedAgentId, jobId).
 *
 * All task reads in the workspace route through this service — the legacy
 * `todos` SQLite table is no longer queried. Callers should treat this as the
 * sole read authority for task data.
 */
export class WorkspaceTaskReadService {
  /**
   * Stranded rows already announced as deleted. A row kept because a job is
   * still active stays stranded across every later `list()`; announcing it
   * again each time was 28–87 `todo:deleted` frames to every client on every
   * connect (measured on the dogfood workspace), for todos no client had.
   */
  private readonly announcedStranded = new Set<string>();
  /**
   * The last BE answer per read key, for `listForClients`. A local mutation —
   * any todo:change this service did not emit itself — bumps the generation,
   * which makes every snapshot stale at once.
   */
  private readonly snapshots = new Map<string, CanonicalSnapshot>();
  private readonly refreshes = new Map<string, Promise<CanonicalTask[]>>();
  private snapshotGeneration = 0;
  private emittingSyncEvents = false;

  constructor(
    private config: Config,
    private readonly canonicalTaskApi: TaskStore,
    private todoService: TodoService,
    private jobService?: JobService,
    private eventBus?: ServerEventBus,
  ) {
    this.eventBus?.on('todo:change', () => {
      if (!this.emittingSyncEvents) this.snapshotGeneration++;
    });
  }

  private canonicalAttachmentToTodoAttachment(
    attachment: CanonicalTaskAttachment,
    localAttachment?: Todo['attachments'] extends (infer U)[] | null | undefined ? U | null : never,
  ) {
    const fallbackFilename = path.basename(attachment.storageKey) || attachment.id;
    return {
      filename: localAttachment?.filename ?? fallbackFilename,
      mimeType: attachment.mimeType,
      originalName: attachment.originalName ?? localAttachment?.originalName ?? undefined,
      storageProvider: attachment.storageProvider,
      storageKey: attachment.storageKey,
      canonicalAttachmentId: attachment.id,
      url: attachment.url ?? null,
    };
  }

  private mapCanonicalAttachments(
    canonicalAttachments: CanonicalTaskAttachment[] | null | undefined,
  ): Todo['attachments'] {
    if (!canonicalAttachments?.length) return null;
    return canonicalAttachments.map((attachment) =>
      this.canonicalAttachmentToTodoAttachment(attachment),
    );
  }

  private mergeCanonicalTaskWithExecutionState(
    canonicalTask: CanonicalTask,
    executionState: CanonicalTaskExecutionState,
  ): Todo {
    return {
      id: executionState.todoId,
      serverId: canonicalTask.serverId,
      canonicalTaskId: canonicalTask.id,
      canonicalTaskSyncedAt: Date.parse(canonicalTask.updatedAt),
      visibility: canonicalTask.visibility,
      isPublished: canonicalTask.isPublished ?? true,
      channelId: canonicalTask.workspaceChannelId ?? executionState.channelId ?? '',
      projectId: canonicalTask.workspaceProjectId ?? executionState.projectId,
      title: canonicalTask.title,
      description: canonicalTask.description ?? null,
      // Carried so the widget chat agent's ticket search can show OTHER visitors the
      // redacted title rather than the reporter's personal data (see widgetChatToolHandlers).
      publicTitle: canonicalTask.publicTitle ?? null,
      sensitivityStatus: canonicalTask.sensitivityStatus,
      status: canonicalTask.status,
      upvotes: canonicalTask.upvoteCount,
      upvotedByMe: canonicalTask.upvotedByMe ?? false,
      sortOrder: executionState.sortOrder,
      assignedAgentId: executionState.assignedAgentId ?? null,
      jobId: executionState.jobId ?? null,
      gitBranch: executionState.gitBranch ?? null,
      commentsDisabled: canonicalTask.commentsDisabled,
      useWorktree: canonicalTask.useWorktree ?? false,
      type: canonicalTask.type,
      schedule: canonicalTask.schedule ?? null,
      scheduledAt: canonicalTask.scheduledAt ?? null,
      timezone: canonicalTask.timezone ?? null,
      completedAt: canonicalTask.completedAt ? Date.parse(canonicalTask.completedAt) : null,
      isArchived: !!canonicalTask.archivedAt,
      isDeleted: !!canonicalTask.deletedAt,
      isPinned: executionState.isPinned,
      updatedAt: Math.max(Date.parse(canonicalTask.updatedAt) || 0, executionState.updatedAt),
      createdAt: Date.parse(canonicalTask.createdAt) || executionState.createdAt,
      createdBy: canonicalTask.createdById ?? null,
      createdByName: canonicalTask.createdByName ?? null,
      createdByType: canonicalTask.createdByType,
      attachments: this.mapCanonicalAttachments(canonicalTask.attachments),
      sourceType: todoSourceTypeOf(canonicalTask.sourceType),
      origin: workOriginOf(canonicalTask.origin),
      category: parseTicketCategory(canonicalTask.category),
      moderationStatus: canonicalTask.moderationStatus ?? null,
      metadata: canonicalTask.metadata ?? null,
    };
  }

  private listExecutionStates(filters: TodoListFilters): CanonicalTaskExecutionState[] {
    if (filters.channelId) return this.todoService.listCanonicalTaskExecutionStatesByChannel(filters.channelId);
    if (filters.projectId) return this.todoService.listCanonicalTaskExecutionStatesByProject(filters.projectId);
    return this.todoService.listCanonicalTaskExecutionStatesByServer(filters.serverId || this.config.serverId);
  }

  /** The ids of the still-active jobs among those the given rows point at — one read for the batch. */
  private activeJobIds(states: CanonicalTaskExecutionState[]): Set<string> {
    const jobIds = [...new Set(states.map((s) => s.jobId).filter((id): id is string => !!id))];
    if (jobIds.length === 0 || !this.jobService) return new Set();
    return new Set(this.jobService.getMany(jobIds).filter((job) => job.status !== 'completed').map((job) => job.id));
  }

  /**
   * A canonical task referenced by a local execution-state row no longer exists
   * on BE (deleted, moved, or BE state has diverged from local). Emit a
   * client-visible `deleted` event so UI can react, then drop the stranded
   * execution-state row (unless an active job is still pointing at it).
   */
  private cleanupMissingCanonicalTask(executionState: CanonicalTaskExecutionState, jobStillActive: boolean): void {
    const deletedTodo: Todo = {
      id: executionState.todoId,
      serverId: executionState.serverId,
      canonicalTaskId: executionState.canonicalTaskId,
      canonicalTaskSyncedAt: null,
      visibility: 'private',
      isPublished: false,
      channelId: executionState.channelId ?? '',
      projectId: executionState.projectId,
      title: '',
      description: null,
      status: 'pending',
      upvotes: 0,
      sortOrder: executionState.sortOrder,
      upvotedByMe: false,
      assignedAgentId: executionState.assignedAgentId,
      jobId: executionState.jobId,
      gitBranch: executionState.gitBranch,
      createdBy: null,
      createdByName: null,
      createdAt: executionState.createdAt,
      updatedAt: executionState.updatedAt,
      completedAt: null,
      isArchived: false,
      isDeleted: true,
      isPinned: executionState.isPinned,
      commentsDisabled: false,
      attachments: null,
      type: 'regular',
      schedule: null,
      scheduledAt: null,
      timezone: null,
      sourceType: 'native',
    };
    if (!this.announcedStranded.has(executionState.todoId)) {
      this.announcedStranded.add(executionState.todoId);
      this.eventBus?.emit('todo:change', deletedTodo, 'deleted');
    }
    if (jobStillActive) return;
    this.todoService.deleteCanonicalTaskExecutionState(executionState.todoId);
    this.announcedStranded.delete(executionState.todoId);
  }

  /**
   * List tasks for the given filters by fetching canonical tasks from BE and
   * merging each with its local execution-state row. Any local execution-state
   * whose canonical task is missing on BE is cleaned up.
   */
  async list(filters: TodoListFilters): Promise<Todo[]> {
    const remoteTasks = await this.fetchCanonical(filters);
    return this.mergeWithExecutionState(remoteTasks, filters);
  }

  /**
   * The read the UI hydrates from (/api/init, GET /api/todos): the last BE
   * answer for this key at once, when there is one, with local execution
   * state merged live. A snapshot older than SNAPSHOT_REFRESH_AFTER_MS is
   * re-fetched behind the read; what changed on the BE since is announced
   * as todo:created/updated/deleted, so clients converge without a reload.
   * Anything that must see the BE's current state uses `list()`.
   */
  async listForClients(filters: TodoListFilters): Promise<Todo[]> {
    const key = this.snapshotKey(filters);
    const snapshot = this.snapshots.get(key);
    if (snapshot && snapshot.generation === this.snapshotGeneration) {
      if (Date.now() - snapshot.fetchedAt >= SNAPSHOT_REFRESH_AFTER_MS) {
        void this.refreshSnapshot(key, filters).catch((err) => {
          console.warn('[WorkspaceTaskReadService] background task refresh failed:', err instanceof Error ? err.message : err);
        });
      }
      return this.mergeWithExecutionState(snapshot.tasks, filters);
    }
    return this.mergeWithExecutionState(await this.refreshSnapshot(key, filters), filters);
  }

  /**
   * What the web client hydrates from: list-shaped rows for every active todo
   * and the RECENT_SETTLED_TODOS most recently updated settled ones, plus an
   * index entry for every todo the viewer can see (counts, "what exists").
   * Bodies come from `get()` on open; older settled rows from `listPage()`.
   */
  async listForHydration(filters: TodoListFilters): Promise<{ todos: ReturnType<typeof toTodoSummary<Todo>>[]; todoIndex: TodoIndexEntry[] }> {
    const all = await this.listForClients(filters);
    const active: Todo[] = [];
    const settled: Todo[] = [];
    for (const todo of all) (isActiveTodoStatus(todo.status) ? active : settled).push(todo);
    settled.sort((a, b) => b.updatedAt - a.updatedAt);
    return {
      todos: [...active, ...settled.slice(0, RECENT_SETTLED_TODOS)].map(toTodoSummary),
      todoIndex: all.map(toTodoIndexEntry),
    };
  }

  /**
   * One page of settled todos, newest first, as list-shaped rows — the
   * continuation of `listForHydration`. `q` narrows by title/body/public
   * title, case-insensitively, over the full rows (the body is searched here
   * precisely because list rows no longer carry it).
   */
  async listPage(filters: TodoListFilters, page: { q?: string; settledOnly?: boolean; archivedOnly?: boolean; limit: number; offset: number }): Promise<{ todos: ReturnType<typeof toTodoSummary<Todo>>[]; total: number }> {
    let rows = await this.listForClients(page.archivedOnly ? { ...filters, includeArchived: true } : filters);
    if (page.settledOnly) rows = rows.filter((t) => !isActiveTodoStatus(t.status));
    if (page.archivedOnly) rows = rows.filter((t) => t.isArchived);
    const q = page.q?.trim().toLowerCase();
    if (q) rows = rows.filter((t) => t.title.toLowerCase().includes(q) || (t.description ?? '').toLowerCase().includes(q) || (t.publicTitle ?? '').toLowerCase().includes(q));
    rows.sort((a, b) => b.updatedAt - a.updatedAt);
    return { todos: rows.slice(page.offset, page.offset + page.limit).map(toTodoSummary), total: rows.length };
  }

  /**
   * One task from the viewer's server-wide snapshot when it holds it — no
   * round trip — else the authoritative `get()`. For paths that need the
   * task as the client just saw it (job creation reads its title, body and
   * flags): the client that asks has just hydrated from that very snapshot.
   */
  async getFromSnapshotOrRemote(todoId: string, userId?: string): Promise<Todo | null> {
    const key = this.snapshotKey({ serverId: this.config.serverId, userId });
    const snapshot = this.snapshots.get(key);
    if (snapshot && snapshot.generation === this.snapshotGeneration) {
      const state = this.todoService.getCanonicalTaskExecutionState(todoId)
        ?? this.todoService.getCanonicalTaskExecutionStateByCanonicalTaskId(todoId);
      const canonicalId = state?.canonicalTaskId ?? todoId;
      const task = snapshot.tasks.find((t) => t.id === canonicalId);
      // One task, not the BE's answer for the server: merge it alone. Through
      // mergeWithExecutionState every OTHER row would read as gone from the BE.
      if (task) return this.mergeOne(task, state);
    }
    return this.get(todoId, userId);
  }

  private snapshotKey(filters: TodoListFilters): string {
    return JSON.stringify([
      filters.serverId ?? this.config.serverId,
      filters.projectId ?? null,
      filters.channelId ?? null,
      !!filters.includeArchived,
      filters.userId ?? null,
    ]);
  }

  /** One BE round trip per key at a time; the answer becomes the key's snapshot. */
  private refreshSnapshot(key: string, filters: TodoListFilters): Promise<CanonicalTask[]> {
    const inFlight = this.refreshes.get(key);
    if (inFlight) return inFlight;
    const generation = this.snapshotGeneration;
    const previous = this.snapshots.get(key);
    const run = this.fetchCanonical(filters).then((tasks) => {
      if (previous && previous.generation === generation) this.announceSnapshotChanges(previous.tasks, tasks, filters);
      return tasks;
    });
    this.refreshes.set(key, run);
    run.finally(() => { if (this.refreshes.get(key) === run) this.refreshes.delete(key); }).catch(() => {});
    return run;
  }

  private async fetchCanonical(filters: TodoListFilters): Promise<CanonicalTask[]> {
    const generation = this.snapshotGeneration;
    const tasks = await this.canonicalTaskApi.listTasks({
      includeDeleted: !!filters.includeArchived,
      workspaceProjectId: filters.projectId ?? null,
      workspaceChannelId: filters.channelId ?? null,
      includeAttachments: true,
      viewerId: filters.userId ?? null,
      viewerType: filters.userId ? 'member' : undefined,
    });
    // A mutation that landed while this was in flight outranks this answer.
    if (generation === this.snapshotGeneration) {
      this.snapshots.set(this.snapshotKey(filters), { tasks, fetchedAt: Date.now(), generation });
    }
    return tasks;
  }

  /**
   * What a background refresh found changed on the BE, as the events a local
   * edit would have produced. Rows whose task vanished are handled by the
   * merge (cleanupMissingCanonicalTask) when the new answer is merged.
   */
  private announceSnapshotChanges(before: CanonicalTask[], after: CanonicalTask[], filters: TodoListFilters): void {
    if (!this.eventBus) return;
    const beforeById = new Map(before.map((t) => [t.id, t]));
    const changed: Array<[CanonicalTask, 'created' | 'updated']> = [];
    for (const task of after) {
      const prev = beforeById.get(task.id);
      if (!prev) changed.push([task, 'created']);
      else if (prev.updatedAt !== task.updatedAt || JSON.stringify(prev) !== JSON.stringify(task)) changed.push([task, 'updated']);
    }
    const afterIds = new Set(after.map((t) => t.id));
    const anyGone = before.some((t) => !afterIds.has(t.id));
    if (changed.length === 0 && !anyGone) return;
    // The merge announces (and cleans up) the rows of vanished tasks itself.
    const merged = this.mergeWithExecutionState(after, filters);
    const byCanonicalId = new Map(merged.map((t) => [t.canonicalTaskId, t]));
    this.emittingSyncEvents = true;
    try {
      for (const [task, action] of changed) {
        const todo = byCanonicalId.get(task.id);
        if (todo) this.eventBus.emit('todo:change', todo, action, { fromSync: true });
      }
    } finally {
      this.emittingSyncEvents = false;
    }
  }

  /** One BE task with its local execution state (materialized when it has none yet). */
  private mergeOne(task: CanonicalTask, executionState?: CanonicalTaskExecutionState | null): Todo {
    const state = executionState ?? this.todoService.ensureCanonicalTaskExecutionState(task);
    return this.mergeCanonicalTaskWithExecutionState(task, this.todoService.syncLoadedCanonicalTaskExecutionState(state, task));
  }

  /**
   * Merge the BE's COMPLETE answer for `filters` with local execution state.
   * Completeness is what lets a local row absent from `remoteTasks` be read as
   * gone from the BE (and cleaned up) — never pass a subset; use `mergeOne`.
   */
  private mergeWithExecutionState(remoteTasks: CanonicalTask[], filters: TodoListFilters): Todo[] {
    // Everything this merge announces (stranded rows) is derived from a BE
    // answer, not a local mutation: it must not invalidate the snapshots.
    const wasEmitting = this.emittingSyncEvents;
    this.emittingSyncEvents = true;
    try {
      return this.mergeWithExecutionStateInner(remoteTasks, filters);
    } finally {
      this.emittingSyncEvents = wasEmitting;
    }
  }

  private mergeWithExecutionStateInner(remoteTasks: CanonicalTask[], filters: TodoListFilters): Todo[] {
    const remoteById = new Map(remoteTasks.map((task) => [task.id, task]));
    const executionStates = this.listExecutionStates(filters);
    const executionByCanonicalId = new Map<string, CanonicalTaskExecutionState>();
    for (const state of executionStates) {
      executionByCanonicalId.set(state.canonicalTaskId, state);
    }

    const merged = remoteTasks
      .map((task) => this.mergeOne(task, executionByCanonicalId.get(task.id)))
      .filter((todo) => {
        if (todo.isDeleted) return false;
        if (!filters.includeArchived && todo.isArchived) return false;
        return true;
      });

    const stranded = executionStates.filter((state) => !remoteById.has(state.canonicalTaskId));
    if (stranded.length > 0) {
      const active = this.activeJobIds(stranded);
      for (const state of stranded) {
        this.cleanupMissingCanonicalTask(state, !!state.jobId && active.has(state.jobId));
      }
    }

    return merged;
  }

  /**
   * Semantic similar-ticket search, delegated to the BE (the retrieval brain
   * shared with creation-time dedup). Returns BE canonical task ids — the id
   * space widget ticket_link events resolve against. Throws on any transport
   * failure; the widget chat tool handler owns the local-lexical fallback.
   */
  async searchSimilarTickets(params: {
    query: string;
    workspaceProjectId?: string;
    limit?: number;
  }): Promise<SimilarTicketsSearchResult> {
    return this.canonicalTaskApi.searchSimilarTickets(params);
  }

  /**
   * Load a single task by either its local exec-state todoId or its canonical
   * task id. Returns null only when BE reports the canonical task as missing
   * (404). Any other failure (network, 401/5xx, timeout) propagates to the
   * caller — callers must not treat a read error as "task not found" or they'll
   * respond 404 to the client for transient backend problems.
   */
  async get(todoId: string, userId?: string): Promise<Todo | null> {
    const executionState =
      this.todoService.getCanonicalTaskExecutionState(todoId)
      ?? this.todoService.getCanonicalTaskExecutionStateByCanonicalTaskId(todoId);
    const canonicalTaskId = executionState?.canonicalTaskId ?? todoId;

    // CanonicalTaskApiClient.getTask() already maps BE's 404 to `null` and
    // rethrows everything else. Propagate the throw; do NOT swallow into null.
    const canonicalTask = await this.canonicalTaskApi.getTask(canonicalTaskId, {
      viewerId: userId ?? null,
      viewerType: userId ? 'member' : undefined,
    });

    if (!canonicalTask) {
      if (executionState) this.cleanupMissingCanonicalTask(executionState, this.activeJobIds([executionState]).size > 0);
      return null;
    }

    const ensuredState = executionState
      ? (this.todoService.syncCanonicalTaskExecutionState(executionState.todoId, canonicalTask) ?? executionState)
      : this.todoService.ensureCanonicalTaskExecutionState(canonicalTask);
    return this.mergeCanonicalTaskWithExecutionState(canonicalTask, ensuredState);
  }

  /**
   * Many tasks with their comments and activity in ONE cloud request — the set
   * form of `get()` + comments + activity per task, which list views (activity
   * counts over a whole channel) used to fan out: ~12 cloud queries per task,
   * hundreds of tasks at once, and the cloud API ran out of memory.
   *
   * `ids` are todo ids or canonical task ids, as `get()` takes. Answers keyed by
   * the id asked; ids the cloud has no task for are absent. Each task's local
   * execution state is synced exactly as `get()` syncs it.
   */
  async getFeeds(
    ids: string[],
    userId?: string,
  ): Promise<Map<string, { todo: Todo; comments: CanonicalTaskComment[]; activity: CanonicalTaskActivityEntry[] }>> {
    const result = new Map<string, { todo: Todo; comments: CanonicalTaskComment[]; activity: CanonicalTaskActivityEntry[] }>();
    const asked = [...new Set(ids)];
    if (asked.length === 0) return result;

    const resolved = asked.map((id) => {
      const executionState =
        this.todoService.getCanonicalTaskExecutionState(id)
        ?? this.todoService.getCanonicalTaskExecutionStateByCanonicalTaskId(id);
      return { id, executionState, canonicalTaskId: executionState?.canonicalTaskId ?? id };
    });

    const feeds = await this.canonicalTaskApi.getTaskFeeds(
      [...new Set(resolved.map((r) => r.canonicalTaskId))],
      { viewerId: userId ?? null, viewerType: userId ? 'member' : undefined },
    );
    const byTaskId = new Map(feeds.map((feed) => [feed.task.id, feed]));

    for (const { id, executionState, canonicalTaskId } of resolved) {
      const feed = byTaskId.get(canonicalTaskId);
      if (!feed) continue;
      const ensuredState = executionState
        ? (this.todoService.syncCanonicalTaskExecutionState(executionState.todoId, feed.task) ?? executionState)
        : this.todoService.ensureCanonicalTaskExecutionState(feed.task);
      result.set(id, {
        todo: this.mergeCanonicalTaskWithExecutionState(feed.task, ensuredState),
        comments: feed.comments,
        activity: feed.activity,
      });
    }
    return result;
  }
}
