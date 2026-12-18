/**
 * Operator-channel cooperation store (M8).
 *
 * Tracks per-channel cross-turn state surfaced by the Operator runtime —
 * currently just the Active Goal (M8 D20). Future M8 work (D14, D15, D17)
 * will extend this with `summary`, `plan`, and `userQuestion` slices keyed
 * by channelId in the same shape.
 *
 * Data flow:
 *   1. `fetchInitialState(channelId)` hydrates from
 *      `GET /operator/channels/:id/state`; results land in
 *      `activeGoals[channelId]` (or `null` when unset).
 *   2. The WS bridge dispatches `applyActiveGoalEvent` whenever the server
 *      emits `agent:active_goal`. The reducer overwrites the slot — set or
 *      clear, the wire payload is the canonical row (or null).
 *
 * Reads happen through the Zustand selector pattern so React components
 * subscribe only to the slot they need, avoiding rerenders when an
 * unrelated channel's state changes.
 */
import { create } from 'zustand';

/**
 * Wire shape of an Active Goal as broadcast by the server bus + REST
 * hydration endpoint. Mirrors `ActiveGoalRow` on the server side; we keep
 * a local declaration here so the client compiles without a hard
 * dependency on `@runhq/server-protocol` (which doesn't re-export DB row
 * types).
 */
export interface ActiveGoal {
  id: string;
  channelId: string;
  goal: string;
  status: 'in_progress' | 'paused' | 'done';
  setByActorKind: 'user' | 'operator';
  setByActorId: string;
  startedAt: number;
  lastUpdatedAt: number;
}

const buildUrl = (path: string): string =>
  (window as unknown as { server?: { connection?: { buildUrl?: (p: string) => string } } })
    .server?.connection?.buildUrl?.(path) ?? path;
const getHeaders = (): HeadersInit =>
  (window as unknown as { server?: { connection?: { getHeaders?: () => HeadersInit } } })
    .server?.connection?.getHeaders?.() ?? {};

interface OperatorChannelState {
  /** Active goal per channel; `null` means explicitly known to be unset. */
  activeGoals: Record<string, ActiveGoal | null>;

  /**
   * Apply an `agent:active_goal` event from the WS bridge. `goal === null`
   * clears the slot (a `clear_active_goal` tool call); otherwise the slot
   * is overwritten with the freshly-written row.
   */
  applyActiveGoalEvent: (channelId: string, goal: ActiveGoal | null) => void;

  /**
   * Hydrate `activeGoals[channelId]` from the server. Idempotent — safe to
   * call repeatedly (e.g. on channel remount). Network failures leave the
   * slot in its current state and surface as `console.error` so callers
   * don't have to thread an error path through the banner. The banner
   * simply renders nothing when the slot is `undefined`.
   */
  fetchInitialState: (channelId: string) => Promise<void>;

  /** Selector helper — returns `undefined` if we haven't fetched yet. */
  getActiveGoal: (channelId: string) => ActiveGoal | null | undefined;
}

export const useOperatorChannelStore = create<OperatorChannelState>((set, get) => ({
  activeGoals: {},

  applyActiveGoalEvent: (channelId, goal) =>
    set((s) => ({
      activeGoals: { ...s.activeGoals, [channelId]: goal },
    })),

  fetchInitialState: async (channelId) => {
    try {
      const res = await fetch(
        buildUrl(`/api/operator/channels/${encodeURIComponent(channelId)}/state`),
        { headers: getHeaders() },
      );
      if (!res.ok) {
        // 403 = the channel isn't an operator channel for this caller; that's
        // not an error worth logging loudly. Other codes (5xx) we surface.
        if (res.status !== 403 && res.status !== 404) {
          console.warn(
            `[operatorChannelStore] hydrate failed: ${res.status} ${res.statusText}`,
          );
        }
        return;
      }
      const body = (await res.json()) as { activeGoal?: ActiveGoal | null };
      set((s) => ({
        activeGoals: { ...s.activeGoals, [channelId]: body.activeGoal ?? null },
      }));
    } catch (err) {
      console.warn('[operatorChannelStore] hydrate error:', err);
    }
  },

  getActiveGoal: (channelId) => get().activeGoals[channelId],
}));

/**
 * Lifecycle subscription helper — call once at boot to forward incoming
 * `server:agent:active_goal` WS frames into the store. Returns the
 * unsubscribe function. The frame shape mirrors what the server bridge
 * broadcasts: `{ channelId, goal: ActiveGoal | null }`.
 */
export function subscribeToActiveGoalEvents(
  ws: {
    on: (event: string, handler: (payload: unknown) => void) => () => void;
  },
): () => void {
  return ws.on('server:agent:active_goal', (payload) => {
    if (!payload || typeof payload !== 'object') return;
    const p = payload as { channelId?: unknown; goal?: ActiveGoal | null };
    if (typeof p.channelId !== 'string') return;
    useOperatorChannelStore
      .getState()
      .applyActiveGoalEvent(p.channelId, p.goal ?? null);
  });
}
