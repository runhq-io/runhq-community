/**
 * Per-project figures and activity, derived from the stores — the ONE
 * definition shared by the Server Dashboard's project tiles and a project's
 * Overview tab, so a card and the page behind it can never disagree.
 *
 * Pure: stores in (as plain arrays), figures out. This file only decides which
 * project a row belongs to; WHAT counts (open, awaiting review, active job) is
 * the protocol's `countProjectFigures`, the same function the workspace
 * server's assistant reports from — so the assistant and the screen agree.
 */
import type { Channel, Job, Todo, AppChannelType, ProjectFigures } from '@runhq/server-protocol';
import { countProjectFigures, isDeployedStatus } from '@runhq/server-protocol';

export interface ProjectStats extends ProjectFigures {
  todoChannels: Channel[];
  browserChannels: Channel[];
}

export const EMPTY_PROJECT_STATS: ProjectStats = {
  todoOpen: 0, todoTotal: 0, inReview: 0, jobsActive: 0, jobsNeedHelp: 0, todoChannels: [], browserChannels: [],
};

/** The fields a todo is counted by — satisfied by a full row and by an index entry. */
export type CountableTodo = Pick<Todo, 'channelId' | 'status' | 'isArchived' | 'gitBranch'> & {
  projectId?: string;
  isDeleted?: boolean;
};

export function resolveChannelType(ch: Channel): AppChannelType {
  if (ch.type && ch.type !== 'chat') return ch.type;
  if (ch.name === 'browser' || ch.enabledFeatures?.includes('preview') || ch.previewUrl) return 'browser';
  if (ch.name === 'todo') return 'todo';
  if (ch.name === 'files') return 'files';
  return ch.type || 'chat';
}

export function projectIdForChannel(ch: Channel): string | null {
  return ch.projectId || ch.categoryId || null;
}

export function projectIdForTodo(
  todo: Pick<Todo, 'channelId'> & { projectId?: string },
  channelToProject: Map<string, string>,
): string | null {
  // Trust the deprecated field if present (legacy data); fall back to the channel→project lookup.
  if (todo.projectId) return todo.projectId;
  return channelToProject.get(todo.channelId) ?? null;
}

/** channelId → projectId, for attributing todos (whose own projectId is deprecated) to a project. */
export function channelToProjectMap(channels: readonly Channel[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const c of channels) {
    const proj = projectIdForChannel(c);
    if (proj) m.set(c.id, proj);
  }
  return m;
}

/**
 * Every project's figures in one pass over the stores — the grid does not
 * re-iterate todos/jobs/channels per tile.
 */
export function computeProjectStats(
  projectIds: readonly string[],
  channels: readonly Channel[],
  countableTodos: readonly CountableTodo[],
  jobs: readonly Job[],
): Map<string, ProjectStats> {
  const stats = new Map<string, ProjectStats>();
  for (const id of projectIds) {
    stats.set(id, { ...EMPTY_PROJECT_STATS, todoChannels: [], browserChannels: [] });
  }
  const channelToProject = channelToProjectMap(channels);
  for (const ch of channels) {
    const projId = projectIdForChannel(ch);
    if (!projId) continue;
    const s = stats.get(projId);
    if (!s) continue;
    const t = resolveChannelType(ch);
    if (t === 'todo') s.todoChannels.push(ch);
    else if (t === 'browser') s.browserChannels.push(ch);
  }
  for (const s of stats.values()) {
    s.todoChannels.sort((a, b) => a.sortOrder - b.sortOrder);
    s.browserChannels.sort((a, b) => a.sortOrder - b.sortOrder);
  }
  // Bucket rows by project, then let the shared counter decide what counts —
  // one pass over the stores either way, and the figures come from the one
  // function the server's assistant reports from, never from an inline copy.
  const todosByProject = new Map<string, CountableTodo[]>();
  const jobsByProject = new Map<string, Job[]>();
  for (const id of projectIds) {
    todosByProject.set(id, []);
    jobsByProject.set(id, []);
  }
  for (const t of countableTodos) {
    const projId = projectIdForTodo(t, channelToProject);
    if (!projId) continue;
    todosByProject.get(projId)?.push(t);
  }
  for (const j of jobs) {
    jobsByProject.get(j.projectId)?.push(j);
  }
  for (const [id, s] of stats) {
    Object.assign(s, countProjectFigures(todosByProject.get(id) ?? [], jobsByProject.get(id) ?? []));
  }
  return stats;
}

/** A feed entry: what happened, when, and to what. */
export type ActivityEvent =
  | { kind: 'todo_created'; timestamp: number; todo: Todo }
  | { kind: 'todo_done'; timestamp: number; todo: Todo }
  | { kind: 'job_started'; timestamp: number; job: Job }
  | { kind: 'job_completed'; timestamp: number; job: Job };

/**
 * The activity feed: todo created, todo shipped, job started, job completed —
 * newest first, capped. "Completed" for a task means shipped: deployed to any
 * environment, not merely marked done.
 */
export function buildActivityFeed(todos: readonly Todo[], jobs: readonly Job[], limit: number): ActivityEvent[] {
  const events: ActivityEvent[] = [];
  for (const t of todos) {
    if (t.isArchived || t.isDeleted) continue;
    events.push({ kind: 'todo_created', timestamp: t.createdAt, todo: t });
    if (isDeployedStatus(t.status) && t.completedAt) {
      events.push({ kind: 'todo_done', timestamp: t.completedAt, todo: t });
    }
  }
  for (const j of jobs) {
    if (j.archivedAt) continue;
    events.push({ kind: 'job_started', timestamp: j.createdAt, job: j });
    if (j.status === 'completed' && j.closedAt) {
      events.push({ kind: 'job_completed', timestamp: j.closedAt, job: j });
    }
  }
  events.sort((a, b) => b.timestamp - a.timestamp);
  return events.slice(0, limit);
}

export function relativeTime(ms: number, now = Date.now()): string {
  const diff = now - ms;
  if (diff < 0) return 'just now';
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  const mo = Math.floor(d / 30);
  return `${mo}mo ago`;
}
