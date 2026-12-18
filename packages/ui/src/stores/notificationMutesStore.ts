/**
 * Notification Mutes Store — Discord-style per-server / per-project mute.
 *
 * Mute durations: 15m / 1h / 8h / 24h / Until I turn it back on (null expires_at).
 *
 * Source of truth: BE table `notification_mutes` (rows keyed by user_id +
 * scope_type + scope_id). The store mirrors that into a Map for O(1) lookup
 * from sidebar rows asking "is this scope currently muted?".
 *
 * Other devices that mute/unmute the same scope will push a
 * `notification:mute-updated` WS message; `applyExternal()` keeps this store
 * in sync. Polling is not implemented because mute state changes are rare and
 * the consequences of staleness are mild (you might briefly see a notification
 * for a freshly-muted scope, never the other way around).
 *
 * Platform: API base URL comes from platform().env.apiUrl; the auth token
 * comes from useAuthStore (relative import within the package). No browser-
 * only APIs are used, so this store runs unchanged on web and mobile.
 */
import { create } from 'zustand';
import { platform } from '../platform';
import { authedFetch } from '../lib/authedFetch';

export type MuteScope = 'server' | 'project';

interface MuteEntry {
  scope_type: MuteScope;
  scope_id: string;
  expires_at: string | null;  // ISO 8601, or null = mute forever
}

interface NotificationMutesState {
  mutes: Map<string, MuteEntry>;  // key: `${scope_type}:${scope_id}`
  loaded: boolean;

  fetchInitial: () => Promise<void>;
  isMuted: (scopeType: MuteScope, scopeId: string) => boolean;
  mute: (scopeType: MuteScope, scopeId: string, durationMs: number | null) => Promise<void>;
  unmute: (scopeType: MuteScope, scopeId: string) => Promise<void>;

  /** Future browser→BE WS message handler. */
  applyExternal: (msg: any) => void;

  clearAll: () => void;
}

function authHeaders(): HeadersInit {
  // Authorization is injected by authedFetch (which also refreshes on 401);
  // keep only content negotiation here.
  return { 'Content-Type': 'application/json' };
}

function muteKey(scopeType: MuteScope, scopeId: string): string {
  return `${scopeType}:${scopeId}`;
}

function isEntryActive(m: MuteEntry | undefined): boolean {
  if (!m) return false;
  if (m.expires_at === null) return true;
  return new Date(m.expires_at) > new Date();
}

export const useNotificationMutesStore = create<NotificationMutesState>((set, get) => ({
  mutes: new Map(),
  loaded: false,

  fetchInitial: async () => {
    if (get().loaded) return;
    try {
      const res = await authedFetch(`${platform().env.apiUrl}/api/notifications/mutes`, {
        headers: authHeaders(),
      });
      if (!res.ok) return;
      const data = await res.json();
      const next = new Map<string, MuteEntry>();
      for (const m of (data.mutes ?? [])) {
        next.set(muteKey(m.scope_type, m.scope_id), m);
      }
      set({ mutes: next, loaded: true });
    } catch { /* silently retry on next call */ }
  },

  isMuted: (scopeType, scopeId) => isEntryActive(get().mutes.get(muteKey(scopeType, scopeId))),

  mute: async (scopeType, scopeId, durationMs) => {
    const expiresAt = durationMs === null ? null : new Date(Date.now() + durationMs).toISOString();
    const entry: MuteEntry = { scope_type: scopeType, scope_id: scopeId, expires_at: expiresAt };
    const before = get().mutes;

    // Optimistic
    const next = new Map(before);
    next.set(muteKey(scopeType, scopeId), entry);
    set({ mutes: next });

    try {
      const res = await authedFetch(`${platform().env.apiUrl}/api/notifications/mutes`, {
        method: 'POST', headers: authHeaders(),
        body: JSON.stringify({ scope_type: scopeType, scope_id: scopeId, duration_ms: durationMs }),
      });
      if (!res.ok) set({ mutes: before });
    } catch {
      set({ mutes: before });
    }
  },

  unmute: async (scopeType, scopeId) => {
    const before = get().mutes;
    const next = new Map(before);
    next.delete(muteKey(scopeType, scopeId));
    set({ mutes: next });

    try {
      const res = await authedFetch(
        `${platform().env.apiUrl}/api/notifications/mutes/${scopeType}/${scopeId}`,
        { method: 'DELETE', headers: authHeaders() },
      );
      if (!res.ok) set({ mutes: before });
    } catch {
      set({ mutes: before });
    }
  },

  applyExternal: (msg) => {
    if (!msg || msg.type !== 'notification:mute-updated') return;
    const key = muteKey(msg.scope_type, msg.scope_id);
    set(state => {
      const next = new Map(state.mutes);
      if (msg.expires_at === 'unmute') {
        // Sentinel `'unmute'` is used by the BE delete handler; null is a mute with no end.
        next.delete(key);
      } else {
        next.set(key, {
          scope_type: msg.scope_type,
          scope_id: msg.scope_id,
          expires_at: msg.expires_at,
        });
      }
      return { mutes: next };
    });
  },

  clearAll: () => set({ mutes: new Map(), loaded: false }),
}));
