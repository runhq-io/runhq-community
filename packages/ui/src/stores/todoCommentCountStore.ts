/**
 * How many comments each task has, for the rows and job headers that show it.
 *
 * Tasks carry no comment count, so it comes from their activity feeds. Each task
 * is read once and the live `activityLog` event keeps it current after that:
 * re-reading whole feeds whenever a list changed was enough to overload the
 * cloud API. Requests are chunked to the server's batch cap.
 */
import { create } from 'zustand';
import { countCommentEntries } from '../utils/todoView';

const BATCH_MAX = 500;

interface TodoCommentCountState {
  counts: ReadonlyMap<string, number>;
  /** Count these tasks, skipping any already counted or being counted. */
  ensureCounts: (todoIds: readonly string[]) => Promise<void>;
  /** Follow new comments live. Returns the unsubscribe. */
  listen: () => () => void;
}

const requested = new Set<string>();

export const useTodoCommentCountStore = create<TodoCommentCountState>((set) => ({
  counts: new Map(),

  ensureCounts: async (todoIds) => {
    const fresh = todoIds.filter((id) => id && !requested.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) requested.add(id);
    for (let i = 0; i < fresh.length; i += BATCH_MAX) {
      const chunk = fresh.slice(i, i + BATCH_MAX);
      let feeds: Record<string, unknown[]> | undefined;
      try {
        feeds = await window.server?.todos?.listActivityBatch?.(chunk);
      } catch (err) {
        console.warn('[todoCommentCounts] read failed:', err);
      }
      if (!feeds) {
        // Not an answer: the next person to show these tasks may ask again.
        for (const id of fresh.slice(i)) requested.delete(id);
        return;
      }
      const answered = feeds;
      set((state) => {
        const counts = new Map(state.counts);
        for (const id of chunk) counts.set(id, countCommentEntries(answered[id] ?? []));
        return { counts };
      });
    }
  },

  listen: () => {
    const unsubscribe = window.server?.activityLog?.onCreated?.((data: { entry?: { todoId?: string; type?: string } }) => {
      const { todoId, type } = data.entry ?? {};
      if (!todoId || type !== 'comment') return;
      set((state) => {
        // Uncounted tasks stay absent: their first read will include this one.
        const current = state.counts.get(todoId);
        if (current === undefined) return state;
        return { counts: new Map(state.counts).set(todoId, current + 1) };
      });
    });
    return () => { unsubscribe?.(); };
  },
}));

/** One task's comment count; 0 until it has been read. */
export const useTodoCommentCount = (todoId: string | null | undefined): number =>
  useTodoCommentCountStore((s) => (todoId ? s.counts.get(todoId) ?? 0 : 0));

/** Test hook. */
export function resetTodoCommentCounts(): void {
  requested.clear();
  useTodoCommentCountStore.setState({ counts: new Map() });
}
