import type { Todo } from '@runhq/server-protocol';
import { isDeployedStatus, isOpenStatus, isTodoAwaitingHuman } from '@runhq/server-protocol';

/** Base lifecycle phases (deploy statuses are env-qualified `deployed:<id>`). */
export type TodoStatus =
  | 'pending' | 'planned' | 'in_progress'
  | 'done' | 'reviewed' | 'merged' | 'deployed' | 'cancelled';

export const TODO_STATUSES: TodoStatus[] = [
  'pending', 'planned', 'in_progress', 'done', 'reviewed', 'merged', 'deployed', 'cancelled',
];

export const TODO_STATUS_LABELS: Record<TodoStatus, string> = {
  pending: 'Pending', planned: 'Planned', in_progress: 'In Progress',
  done: 'Done', reviewed: 'Reviewed', merged: 'Merged', deployed: 'Deployed', cancelled: 'Cancelled',
};

/** Open/in-flight = not terminal (terminal = cancelled or any deployed:<env>). */
export function isOpenTodoStatus(status: string): boolean {
  return isOpenStatus(status);
}

/**
 * "Awaiting a human" is defined in the protocol (`projectFigures`) so the
 * workspace server counts the same tickets the pane's Todo badge, the
 * Dashboard's "in review" and the "Awaiting review" view show; re-exported
 * here so every existing importer keeps its path.
 */
export { isTodoAwaitingHuman } from '@runhq/server-protocol';

/**
 * Landed in base and waiting to ship — what the Workbench's "queued for
 * deploy" figure counts. A sibling of {@link isTodoAwaitingHuman}: the two
 * are disjoint, and together they are the tail of a ticket's life.
 */
export function isTodoAwaitingDeploy(todo: Pick<Todo, 'status' | 'isArchived'>): boolean {
  return !todo.isArchived && todo.status === 'merged';
}

export type SortMode = 'created' | 'updated' | 'manual' | 'votes';
export const VALID_SORTS: readonly SortMode[] = ['created', 'updated', 'manual', 'votes'];

export type StatusFilter =
  | 'all' | 'pending' | 'planned' | 'in_progress'
  | 'done' | 'reviewed' | 'merged' | 'deployed' | 'cancelled' | 'archived' | 'kanban' | 'not_done'
  /** Exactly the tickets the pane's Todo badge counts — see {@link isTodoAwaitingHuman}. */
  | 'in_review';
export const VALID_FILTERS: readonly StatusFilter[] = [
  'all', 'pending', 'planned', 'in_progress',
  'done', 'reviewed', 'merged', 'deployed', 'cancelled', 'archived', 'kanban', 'not_done', 'in_review',
];

export const getSortPrefKey = (userId: string, channelId: string) => `runhq:todoSort:${userId}:${channelId}`;
export const getFilterPrefKey = (userId: string, channelId: string) => `runhq:todoFilter:${userId}:${channelId}`;
export const getCreatorPrefKey = (userId: string | undefined, channelId: string) => `runhq:todoCreator:${userId ?? 'anon'}:${channelId}`;

export function parseSortPref(val: string | null | undefined): SortMode {
  if (val === 'newest') return 'created'; // legacy label
  if (val && (VALID_SORTS as readonly string[]).includes(val)) return val as SortMode;
  return 'created';
}
export function parseFilterPref(val: string | null | undefined): StatusFilter {
  if (val && (VALID_FILTERS as readonly string[]).includes(val)) return val as StatusFilter;
  return 'not_done';
}
export function parseCreatorPref(val: string | null | undefined): string {
  return val || 'all';
}

export function countCommentEntries(entries: unknown): number {
  if (!Array.isArray(entries)) return 0;
  let n = 0;
  for (const e of entries) {
    if (e && typeof e === 'object' && (e as { type?: unknown }).type === 'comment') n++;
  }
  return n;
}
export function formatCommentCount(n: number): string | null {
  if (n <= 0) return null;
  return n === 1 ? '1 comment' : `${n} comments`;
}

export function sortTodos<T extends Pick<Todo, 'createdAt' | 'updatedAt' | 'upvotes' | 'sortOrder' | 'isPinned'>>(
  todos: readonly T[], mode: SortMode,
): T[] {
  return [...todos].sort((a, b) => {
    const pinA = a.isPinned ? 1 : 0;
    const pinB = b.isPinned ? 1 : 0;
    if (pinA !== pinB) return pinB - pinA;
    switch (mode) {
      case 'created': return b.createdAt - a.createdAt;
      case 'updated': return b.updatedAt - a.updatedAt;
      case 'votes': return b.upvotes - a.upvotes;
      case 'manual': return a.sortOrder - b.sortOrder;
    }
  });
}

export function applyStatusFilter<T extends Pick<Todo, 'status' | 'isArchived' | 'isDeleted' | 'gitBranch'>>(
  todos: readonly T[], filter: StatusFilter,
): T[] {
  const notDeleted = (t: T) => !t.isDeleted;
  // Deleted items are excluded even in the archive view.
  if (filter === 'archived') return todos.filter(t => t.isArchived && notDeleted(t));
  const active = (t: T) => !t.isArchived && notDeleted(t);
  if (filter === 'all' || filter === 'kanban') return todos.filter(active);
  // 'not_done' deliberately shows only pending/planned/in_progress to match the
  // web product's "Open" view — needs_review is treated as a separate column.
  if (filter === 'not_done') {
    return todos.filter(t => active(t) && (t.status === 'pending' || t.status === 'planned' || t.status === 'in_progress'));
  }
  // The 'deployed' filter matches any environment-qualified deploy status.
  if (filter === 'deployed') return todos.filter(t => active(t) && isDeployedStatus(t.status));
  if (filter === 'in_review') return todos.filter(t => notDeleted(t) && isTodoAwaitingHuman(t));
  return todos.filter(t => active(t) && t.status === filter);
}
