/**
 * Listing mechanics every module's list tools share: the one page size, the
 * one cursor shape, the one "newest first" paging — so `list_tasks`,
 * `list_jobs` and the rest page identically and the model learns the
 * convention once. A cursor is the epoch-ms `createdAt` of the last row
 * seen; rows strictly older than it form the next page.
 */

import type { Todo } from '@runhq/server-protocol';
import type { AssistantWorkspaceReads } from '../AssistantToolRegistry.js';

/** Every list tool returns at most this many rows and a cursor when more exist. */
export const MAX_LIST = 100;
/** A non-empty string input, or nothing — the model may omit or blank a field. */
export function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** A page size within [1, max]; anything unusable means "the maximum". */
export function clampLimit(value: unknown, max: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : max;
  return Math.max(1, Math.min(max, n));
}

/** A cursor is the epoch-ms `createdAt` of the last row seen; anything else means "from the top". */
export function cursorOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export interface Page<T> {
  rows: T[];
  /** The `createdAt` of the last row when more remain; null on the last page. */
  cursor: number | null;
}

/** Newest first, rows strictly older than `cursor`, at most `limit` of them, and the cursor for the rest. */
export function pageNewestFirst<T>(items: readonly T[], createdAt: (item: T) => number, opts: { limit: number; cursor?: number }): Page<T> {
  const ordered = [...items].sort((a, b) => createdAt(b) - createdAt(a));
  const after = opts.cursor === undefined ? ordered : ordered.filter((item) => createdAt(item) < opts.cursor!);
  const rows = after.slice(0, opts.limit);
  const cursor = after.length > rows.length && rows.length > 0 ? createdAt(rows[rows.length - 1]) : null;
  return { rows, cursor };
}

/** `Todo.projectId` is deprecated; the channel a todo lives in is the authority. */
export function projectOfTodo(reads: AssistantWorkspaceReads, todo: Todo): string | null {
  return todo.projectId ?? reads.getChannel(todo.channelId)?.projectId ?? null;
}

