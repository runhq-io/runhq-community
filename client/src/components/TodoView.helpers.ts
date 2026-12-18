// Shared helpers for TodoView. Kept in a sibling file so unit tests can
// import them without pulling in the full component tree.

// `Date.prototype.toLocaleDateString` constructs a fresh `Intl.DateTimeFormat`
// internally on every call — a multi-millisecond operation. `formatTime` is
// called once per rendered TodoItem, so on a workspace with hundreds of todos
// it ran hundreds of times per render and again on every WS-driven re-render,
// blocking the main thread for seconds (profiled at ~6.5s self-time / 44% of a
// job-creation freeze). Construct the formatter ONCE and reuse it; `.format()`
// on a cached instance is ~100x faster and produces byte-identical output.
const SHORT_DATE_FMT = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });

export function formatTime(ts: number): string {
  const now = Date.now();
  const diffMs = now - ts;
  if (diffMs < 60_000) return 'just now';
  if (diffMs < 3600_000) return `${Math.floor(diffMs / 60_000)}m ago`;
  if (diffMs < 86400_000) return `${Math.floor(diffMs / 3600_000)}h ago`;
  return SHORT_DATE_FMT.format(ts);
}

// inferAgentTask is shared with the app's New task (@runhq/ui utils/taskAssignment).
export { inferAgentTask } from '@runhq/ui';

// ---------------------------------------------------------------------------
// Re-export shared todo logic from @runhq/ui so existing importers of these
// names from './TodoView.helpers' continue to work without change.
// ---------------------------------------------------------------------------
import { sortTodos, countCommentEntries, formatCommentCount } from '@runhq/ui';
import type { SortMode } from '@runhq/ui';

export type { SortMode };
export { sortTodos, countCommentEntries, formatCommentCount };
