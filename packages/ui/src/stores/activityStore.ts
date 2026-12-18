/**
 * Activity Notification Store - Tracks per-user unseen activity counts.
 *
 * Per-user: Each user has their own "last seen" timestamps persisted via
 * Platform.Storage (web-storage on web, AsyncStorage on RN).
 * Counts are per-todo (for task-level badges) and aggregated per-server.
 *
 * Activity events arrive via WebSocket and increment counters in real-time.
 */

import { create } from 'zustand';
import { platform } from '../platform';

const STORAGE_KEY_PREFIX = 'runhq:activity:';

interface ActivityState {
  /** Per-todo activity count (from server, total count) */
  todoActivityCounts: Map<string, number>;
  /** Per-todo "last seen" count for the current user */
  todoLastSeen: Map<string, number>;
  /** Total unseen activity count for the current server */
  serverUnseenCount: number;
  /** Timestamp of the last seen activity for the current server */
  serverLastSeenAt: number;

  // Actions
  setTodoActivityCounts: (counts: Record<string, number>) => void;
  incrementTodoActivity: (todoId: string) => void;
  markTodoAsRead: (todoId: string) => void;
  markServerAsRead: () => void;
  incrementServerUnseen: () => void;
  setServerUnseenCount: (count: number) => void;
  loadFromStorage: (serverId: string, userId: string) => Promise<void>;
  persistToStorage: (serverId: string, userId: string) => void;
  clearAll: () => void;
}

let _serverId: string | null = null;
let _userId: string | null = null;

export const useActivityStore = create<ActivityState>()((set, get) => ({
  todoActivityCounts: new Map(),
  todoLastSeen: new Map(),
  serverUnseenCount: 0,
  serverLastSeenAt: 0,

  setTodoActivityCounts: (counts) => {
    const map = new Map<string, number>();
    for (const [k, v] of Object.entries(counts)) {
      map.set(k, v);
    }
    set({ todoActivityCounts: map });
  },

  incrementTodoActivity: (todoId) => {
    set((state) => {
      const todoActivityCounts = new Map(state.todoActivityCounts);
      todoActivityCounts.set(todoId, (todoActivityCounts.get(todoId) ?? 0) + 1);
      return { todoActivityCounts };
    });
  },

  markTodoAsRead: (todoId) => {
    set((state) => {
      const todoLastSeen = new Map(state.todoLastSeen);
      const currentCount = state.todoActivityCounts.get(todoId) ?? 0;
      todoLastSeen.set(todoId, currentCount);
      return { todoLastSeen };
    });
    if (_serverId && _userId) get().persistToStorage(_serverId, _userId);
  },

  markServerAsRead: () => {
    set({ serverUnseenCount: 0, serverLastSeenAt: Date.now() });
    if (_serverId && _userId) get().persistToStorage(_serverId, _userId);
  },

  incrementServerUnseen: () => {
    set((state) => ({ serverUnseenCount: state.serverUnseenCount + 1 }));
  },

  setServerUnseenCount: (count) => {
    set({ serverUnseenCount: count });
  },

  loadFromStorage: async (serverId, userId) => {
    _serverId = serverId;
    _userId = userId;
    try {
      const raw = await platform().storage.get(`${STORAGE_KEY_PREFIX}${serverId}:${userId}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        const todoLastSeen = new Map<string, number>();
        if (parsed.todoLastSeen) {
          for (const [k, v] of Object.entries(parsed.todoLastSeen)) {
            if (typeof v === 'number') todoLastSeen.set(k, v);
          }
        }
        set({
          todoLastSeen,
          serverLastSeenAt: parsed.serverLastSeenAt ?? 0,
          serverUnseenCount: 0, // Will be computed from server data
        });
        return;
      }
    } catch {
      // Ignore: corrupt JSON, storage unavailable, etc.
    }
    set({ todoLastSeen: new Map(), serverLastSeenAt: 0, serverUnseenCount: 0 });
  },

  persistToStorage: (serverId, userId) => {
    const state = get();
    const todoLastSeen: Record<string, number> = {};
    for (const [k, v] of state.todoLastSeen) {
      todoLastSeen[k] = v;
    }
    // Fire-and-forget: callers (markTodoAsRead/markServerAsRead) run on the
    // same call stack as user actions and must stay synchronous so the set()
    // reflects immediately. Errors swallowed — in-memory state is the source
    // of truth; storage is for cross-session continuity only.
    void platform()
      .storage.set(
        `${STORAGE_KEY_PREFIX}${serverId}:${userId}`,
        JSON.stringify({
          todoLastSeen,
          serverLastSeenAt: state.serverLastSeenAt,
        }),
      )
      .catch(() => {});
  },

  clearAll: () => {
    _serverId = null;
    _userId = null;
    set({
      todoActivityCounts: new Map(),
      todoLastSeen: new Map(),
      serverUnseenCount: 0,
      serverLastSeenAt: 0,
    });
  },
}));

/**
 * Hook: returns unseen activity count for a specific todo.
 * This is the total activity count minus the last seen count for this user.
 */
export function useTodoUnseenCount(todoId: string): number {
  const totalCount = useActivityStore((s) => s.todoActivityCounts.get(todoId) ?? 0);
  const lastSeen = useActivityStore((s) => s.todoLastSeen.get(todoId) ?? 0);
  return Math.max(0, totalCount - lastSeen);
}
