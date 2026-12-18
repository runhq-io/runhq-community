/**
 * Unread Store - Tracks unread message/todo counts per channel.
 *
 * Persists "last seen count" per channel in platform.storage.
 * Unread count = serverCount - lastSeenCount.
 *
 * serverCounts are initialized from the /init response and incremented
 * as new WebSocket messages arrive — so they stay accurate even before
 * chat history is lazy-loaded into memory.
 *
 * Cross-store dependencies:
 *   * channelStore — in-package sibling, direct import for selected-channel
 *     selector inside `useUnreadCount`.
 *   * todoStore — still in client/ (extraction deferred). Accessed via the
 *     `TodoStoreAdapter` registered by the host in jobStore.ts. We share the
 *     same registration as jobStore/channelStore so the host wires it once.
 */

import { useMemo, useSyncExternalStore } from 'react';
import { create } from 'zustand';
import { platform } from '../platform';
import { useChannelStore } from './channelStore';
import { useChatDockStore } from './chatDockStore';
import { todoAdapter } from './jobStore';

// Note: platform() must NOT be called at module top level — it throws if
// the host has not yet configured an adapter. All storage access happens
// lazily inside action handlers.

const STORAGE_KEY_PREFIX = 'runhq:unread:';

interface UnreadState {
  lastSeenCounts: Map<string, number>;
  /** Server-side total message counts per chat channel, kept in sync via WS */
  serverCounts: Map<string, number>;

  markAsRead: (channelId: string, currentCount: number) => void;
  initChannel: (channelId: string, currentCount: number) => void;
  /**
   * Baseline every channel the user has not visited yet, in one store update
   * and one storage write. A workspace connect hands over every channel at
   * once; baselining them one `initChannel` at a time cost a Map copy, a
   * subscriber notification and a synchronous platform-storage write PER channel
   * (1.5 s of a 3.7 s hydration on the dogfood workspace's 481 channels).
   * Call after `loadFromStorage` has resolved, so a channel the user has
   * already seen keeps its own baseline.
   */
  initChannels: (entries: Iterable<readonly [channelId: string, currentCount: number]>) => void;
  setServerCounts: (counts: Record<string, number>) => void;
  incrementServerCount: (channelId: string) => void;
  loadFromStorage: (serverId: string) => Promise<void>;
  persistToStorage: (serverId: string) => void;
  clearAll: () => void;
}

let _serverId: string | null = null;

export const useUnreadStore = create<UnreadState>()((set, get) => ({
  lastSeenCounts: new Map(),
  serverCounts: new Map(),

  markAsRead: (channelId, currentCount) => {
    set((state) => {
      const lastSeenCounts = new Map(state.lastSeenCounts);
      lastSeenCounts.set(channelId, currentCount);
      return { lastSeenCounts };
    });
    if (_serverId) get().persistToStorage(_serverId);
  },

  initChannel: (channelId, currentCount) => {
    // Only set baseline if channel is not already tracked (first visit)
    if (get().lastSeenCounts.has(channelId)) return;
    set((state) => {
      const lastSeenCounts = new Map(state.lastSeenCounts);
      lastSeenCounts.set(channelId, currentCount);
      return { lastSeenCounts };
    });
    if (_serverId) get().persistToStorage(_serverId);
  },

  initChannels: (entries) => {
    const current = get().lastSeenCounts;
    let next: Map<string, number> | null = null;
    for (const [channelId, currentCount] of entries) {
      if (current.has(channelId)) continue;
      (next ??= new Map(current)).set(channelId, currentCount);
    }
    if (!next) return;
    set({ lastSeenCounts: next });
    if (_serverId) get().persistToStorage(_serverId);
  },

  setServerCounts: (counts) => {
    const map = new Map<string, number>();
    for (const [k, v] of Object.entries(counts)) {
      map.set(k, v);
    }
    set({ serverCounts: map });
  },

  incrementServerCount: (channelId) => {
    set((state) => {
      const serverCounts = new Map(state.serverCounts);
      serverCounts.set(channelId, (serverCounts.get(channelId) ?? 0) + 1);
      return { serverCounts };
    });
  },

  loadFromStorage: async (serverId) => {
    _serverId = serverId;
    try {
      const raw = await platform().storage.get(STORAGE_KEY_PREFIX + serverId);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, number>;
        const map = new Map<string, number>();
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'number') map.set(k, v);
        }
        set({ lastSeenCounts: map });
        return;
      }
    } catch {
      // Ignore storage errors (corrupt JSON, storage unavailable, etc.)
    }
    set({ lastSeenCounts: new Map() });
  },

  persistToStorage: (serverId) => {
    const obj: Record<string, number> = {};
    for (const [k, v] of get().lastSeenCounts) {
      obj[k] = v;
    }
    // Fire-and-forget: persistence runs on the same call stack as user
    // actions (markAsRead/initChannel) which must stay synchronous so the
    // store-set is reflected immediately. Errors are swallowed because
    // the in-memory state is the source of truth — storage is only used
    // for cross-session continuity.
    void platform()
      .storage.set(STORAGE_KEY_PREFIX + serverId, JSON.stringify(obj))
      .catch(() => {});
  },

  clearAll: () => {
    _serverId = null;
    set({ lastSeenCounts: new Map(), serverCounts: new Map() });
  },
}));

/**
 * Hook: returns unread count for a channel.
 * Returns 0 if the channel is currently selected.
 *
 * For todo-type channels the "current count" is the number of todos in the
 * channel; for chat channels it's the server-side message count. The todo
 * subscription goes through the TodoStoreAdapter (todoStore still lives in
 * client/) so this package never imports todoStore directly.
 */
export function useUnreadCount(channelId: string, channelType: string): number {
  const inView = useChannelInView(channelId);
  const lastSeen = useUnreadStore((s) => s.lastSeenCounts.get(channelId) ?? 0);
  const serverCount = useUnreadStore((s) => s.serverCounts.get(channelId) ?? 0);

  // Subscribe reactively to todo changes via the adapter — todoStore is
  // not in this package, so we can't `useTodoStore(...)` directly. The
  // adapter exposes a zustand-style subscribe() that fires on any todo
  // mutation; useSyncExternalStore re-renders this component when it does.
  const todoCount = useSyncExternalStore(
    todoSubscribe,
    () => (channelType === 'todo' ? todoAdapter()?.getTodoCountByChannel(channelId) ?? 0 : 0),
    () => 0,
  );

  const currentCount = channelType === 'todo' ? todoCount : serverCount;

  return unreadDelta(currentCount, lastSeen, inView);
}

/**
 * The one definition of "how many unread". Shared by {@link useUnreadCount} and
 * {@link useChatUnreadCounts} so the single-row and whole-list readings of the
 * same channel can never disagree.
 */
function unreadDelta(currentCount: number, lastSeen: number, inView: boolean): number {
  if (inView) return 0;
  return Math.max(0, currentCount - lastSeen);
}

/**
 * Whether a channel is on screen and therefore being read: it is the channel
 * layer's selection, OR the room the chat dock is open on. The two never
 * disagree with the channel store's own listeners, which advance the read
 * cursor on the same rule ({@link isChannelInView}).
 */
function useChannelInView(channelId: string): boolean {
  const selected = useChannelStore((s) => s.selectedChannelId === channelId);
  const docked = useChatDockStore((s) => s.open && s.view.kind === 'channel' && s.view.channelId === channelId);
  return selected || docked;
}

/**
 * Unread counts for MANY chat channels at once, keyed by channel id and
 * containing only the positive ones.
 *
 * The channel pane renders a whole list of chat rows, and a hook cannot be
 * called once per row from a list of runtime length — so this is the batched
 * form of {@link useUnreadCount}'s chat branch, sharing `unreadDelta` with it
 * rather than restating the arithmetic.
 *
 * Chat only — a todo channel's "current count" comes from the todo store and is
 * not a pane row.
 */
export function useChatUnreadCounts(channelIds: readonly string[]): Map<string, number> {
  const selectedChannelId = useChannelStore((s) => s.selectedChannelId);
  const dockedChannelId = useChatDockStore((s) => (s.open && s.view.kind === 'channel' ? s.view.channelId : null));
  // These are the store's own Map instances — stable between unrelated
  // renders, so the memo below only recomputes when counts actually change.
  const lastSeenCounts = useUnreadStore((s) => s.lastSeenCounts);
  const serverCounts = useUnreadStore((s) => s.serverCounts);
  const key = channelIds.join(',');
  return useMemo(() => {
    const out = new Map<string, number>();
    for (const id of channelIds) {
      const n = unreadDelta(
        serverCounts.get(id) ?? 0,
        lastSeenCounts.get(id) ?? 0,
        id === selectedChannelId || id === dockedChannelId,
      );
      if (n > 0) out.set(id, n);
    }
    return out;
    // `key` stands in for the array, which callers rebuild on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, selectedChannelId, dockedChannelId, serverCounts, lastSeenCounts]);
}

/**
 * Bridges the adapter's `subscribe` to useSyncExternalStore. If the adapter
 * is not yet registered at subscribe time we return a no-op unsubscribe and
 * the snapshot will stay 0 — once the adapter is registered, subsequent
 * renders (e.g. after the host wires it at boot) will pick it up because
 * React re-subscribes whenever the component re-mounts. In practice the
 * host wires the adapter before React renders, so this branch is defensive.
 */
function todoSubscribe(notify: () => void): () => void {
  const adapter = todoAdapter();
  if (!adapter?.subscribeChange) return () => {};
  return adapter.subscribeChange(notify);
}
