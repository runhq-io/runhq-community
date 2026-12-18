/**
 * Which agent chats are ACTIVE right now — a turn running in them, or
 * automations armed (`ChatActivity`) — for the Agent Chat button's count.
 *
 * The workspace is the authority: the turn lock and the automation rows live
 * there, and it says when either moves (`chat:activity`, to the chat's
 * viewers only). This store is the client's copy of that, started from
 * `GET /api/chat/activity` on every (re)connect — a socket that was down
 * missed the news, so the read replaces whatever was held — and kept by the
 * events after.
 *
 * The read and the events race: a turn can end while the read is in flight,
 * and the read's answer is then OLDER than the event that already landed.
 * Any chat heard about live since the read was sent keeps its live value.
 *
 * Only active chats are held; a chat that goes idle is dropped, so the map's
 * keys are the active set.
 */
import { useMemo } from 'react';
import { create } from 'zustand';
import type { ChatActivity } from '@runhq/server-protocol';
import { isChatActive } from '@runhq/server-protocol';

interface ChatActivityState {
  /** Active chats by channel id. An idle chat is absent. */
  active: ReadonlyMap<string, ChatActivity>;
  /** One chat's activity, as the workspace announced it. */
  apply: (channelId: string, activity: ChatActivity) => void;
  /** Re-read every active chat from the workspace (connect / reconnect). */
  refresh: () => Promise<void>;
  /** Subscribe to `chat:activity` and read the current set. Returns the teardown. */
  setupListeners: () => () => void;
  /** Forget everything — a different workspace's chats are not these. */
  clearAll: () => void;
}

const EMPTY: ReadonlyMap<string, ChatActivity> = new Map();

/**
 * Chats announced live while a `refresh` is in flight, by the refresh that
 * was in flight then. Bookkeeping, not render state.
 */
let readGeneration = 0;
let heardLive = new Set<string>();

export const useChatActivityStore = create<ChatActivityState>((set, get) => ({
  active: EMPTY,

  apply: (channelId, activity) => {
    heardLive.add(channelId);
    const held = get().active.get(channelId);
    if (!isChatActive(activity)) {
      if (!held) return;
      set((s) => {
        const active = new Map(s.active);
        active.delete(channelId);
        return { active };
      });
      return;
    }
    if (held && held.working === activity.working && held.armed === activity.armed) return;
    set((s) => ({ active: new Map(s.active).set(channelId, activity) }));
  },

  refresh: async () => {
    const generation = ++readGeneration;
    heardLive = new Set();
    let read: Record<string, ChatActivity>;
    try {
      read = await window.server.assistant.getActivity();
    } catch (err) {
      // A server without the route (older build) or a dropped request: keep
      // what live events have said rather than claim nothing is active.
      console.warn('[ChatActivity] could not read active chats:', err);
      return;
    }
    // A newer read (another reconnect) or a clear superseded this one.
    if (generation !== readGeneration) return;
    set((s) => {
      const active = new Map<string, ChatActivity>();
      for (const [channelId, activity] of Object.entries(read)) {
        if (!heardLive.has(channelId) && isChatActive(activity)) active.set(channelId, activity);
      }
      for (const channelId of heardLive) {
        const live = s.active.get(channelId);
        if (live) active.set(channelId, live);
      }
      return { active };
    });
  },

  setupListeners: () => {
    const off = window.server.assistant.onActivity(({ channelId, activity }) => {
      if (typeof channelId === 'string' && activity) get().apply(channelId, activity);
    });
    void get().refresh();
    return off;
  },

  clearAll: () => {
    readGeneration++;
    heardLive = new Set();
    set({ active: EMPTY });
  },
}));

/**
 * How many of these chats are active — the Agent Chat button's count, and
 * whether any of them is WORKING right now (rather than only waiting on
 * something it armed). Scoped to the chats the caller lists, so a chat the
 * viewer no longer has (deleted, moved out of reach) never counts.
 */
export function useActiveChatCount(channelIds: readonly string[]): { active: number; working: number } {
  const active = useChatActivityStore((s) => s.active);
  return useMemo(() => {
    let count = 0;
    let working = 0;
    for (const id of new Set(channelIds)) {
      const activity = active.get(id);
      if (!activity) continue;
      count++;
      if (activity.working) working++;
    }
    return { active: count, working };
  }, [active, channelIds]);
}
