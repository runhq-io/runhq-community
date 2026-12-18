/**
 * Notifications Store - cross-server notification platform client state.
 *
 * Drives the bell, dropdown, and Settings preferences panel.
 *
 * Delivery: pushed in real-time over the existing per-server WebSocket. The
 * server's CanonicalTaskApiClient receives the emitted notification from BE
 * (returned on the updateTask response) and forwards via WS to the recipient
 * user's connected socket. Sub-second; no separate browser-to-BE connection.
 *
 * The store also runs an initial fetch on auth + a refresh on tab-focus so
 * notifications from servers the user is NOT currently connected to also
 * appear (only the server hosting the task has live WS push; the bell
 * aggregates cross-server).
 *
 * OS notifications: because the bell aggregates from THREE paths (live WS,
 * initial fetch, focus refresh), the store is the single point where every
 * notification converges. So OS-notification surfacing is driven from here via
 * onNewNotification(), not from any one delivery path — otherwise (as was the
 * case) only same-server live-WS events would notify and everything that
 * surfaced through the cross-server REST aggregation would be silent. The
 * initial load is treated as a baseline (history must not re-notify on every
 * launch); only ids seen for the first time AFTER the baseline fire.
 *
 * Platform: API base URL comes from platform().env.apiUrl; the auth token
 * comes from useAuthStore (relative import within the package). The only
 * browser-specific surface is the tab-focus refresh, which uses the
 * `visibilitychange` event guarded by a `typeof document` check — on platforms
 * without a `document` (React Native) startFocusRefresh is a safe no-op, and
 * those platforms drive refresh from their own app-state listeners instead.
 */
import { create } from 'zustand';
import type { NotificationWire } from '@runhq/server-protocol';
import { platform } from '../platform';
import { authedFetch } from '../lib/authedFetch';
import { eventTypesOfFilter, matchesNotificationFilter, type NotificationFilter } from '../lib/notificationFilters';

/** One page of the inbox: the first load, each refresh, and each older page. */
const PAGE_SIZE = 200;

/** What a clear covers: the bell's server scope and/or the inbox filter. Neither = everything. */
export interface InboxScope {
  serverId?: string | null;
  filter?: NotificationFilter;
}

interface NotificationsState {
  items: NotificationWire[];
  /** Unread across every server — what the bell shows. */
  unreadCount: number;
  /**
   * Unread per `server_id` — what the server rail's badges show. A projection
   * of the same `items` as `unreadCount`, so the badges always sum to the
   * bell; servers with nothing unread have NO entry (the rail treats a
   * missing key as 0). Always derived via `unreadFrom`, never hand-adjusted.
   */
  unreadByServer: ReadonlyMap<string, number>;
  loaded: boolean;
  /** Older notifications exist on the server beyond the oldest one held. */
  hasOlder: boolean;
  loadingOlder: boolean;
  /**
   * The last older-page load failed. Automatic paging (scroll, a short
   * filtered list) stops on it — otherwise each failure re-arms the trigger
   * and an offline or failing API is hit in a tight loop. A person's own
   * retry (`loadOlder`) or the next successful refresh clears it.
   */
  olderFailed: boolean;
  focusListenerActive: boolean;

  fetchInitial: () => Promise<void>;
  refresh: () => Promise<void>;
  /**
   * Appends the next page of older notifications. No-op while one loads or
   * when none remain. Always tries — it is also the retry after a failure;
   * automatic callers must check `olderFailed` first.
   */
  loadOlder: () => Promise<void>;
  /** Begin listening for tab-focus refresh. WS push is wired separately. */
  startFocusRefresh: () => void;
  stopFocusRefresh: () => void;

  markRead: (id: string) => Promise<void>;
  markAllRead: () => Promise<void>;
  /** Marks these read in one request. A failure unmarks only these, keeping whatever arrived meanwhile. */
  markManyRead: (ids: readonly string[]) => Promise<void>;
  archive: (id: string) => Promise<void>;
  /**
   * Clears every notification in `scope` on the server — the older ones not
   * loaded yet too — up to the newest one held in scope, so one arriving
   * meanwhile is not cleared unseen. A failure brings back the held ones.
   */
  clearInbox: (scope?: InboxScope) => Promise<void>;

  /** WS-driven external state update (future-proofing). Called by future BE WS dispatcher. */
  applyExternal: (msg: any) => void;

  /**
   * Subscribe to genuinely-new notifications as they surface through ANY
   * delivery path (live WS, focus refresh). The initial load does not fire.
   * Returns an unsubscribe function. Used by the desktop shell to render a
   * native OS notification; a no-op consumer on web (web gets its OS popup
   * from the push service worker instead).
   */
  onNewNotification: (listener: (n: NotificationWire) => void) => () => void;

  clearAll: () => void;
}

/**
 * Pure: of `incoming`, return the notifications that should fire an OS
 * notification, and record every id into `surfaced` (mutated) so it never
 * fires twice. A baseline pass records without surfacing (initial load /
 * history). Already-read or archived items are recorded but never surfaced.
 */
export function selectNewlySurfaced(
  incoming: NotificationWire[],
  surfaced: Set<string>,
  opts: { baseline: boolean },
): NotificationWire[] {
  const fresh: NotificationWire[] = [];
  for (const n of incoming) {
    if (surfaced.has(n.id)) continue;
    surfaced.add(n.id);
    if (!opts.baseline && !n.read_at && !n.archived_at) fresh.push(n);
  }
  return fresh;
}

function authHeaders(): HeadersInit {
  // Authorization is injected by authedFetch (which also refreshes on 401);
  // keep only content negotiation here.
  return { 'Content-Type': 'application/json' };
}

/** Pure: unread notifications grouped by `server_id`; no entry for a server with none. */
export function countUnreadByServer(items: readonly NotificationWire[]): Map<string, number> {
  const byServer = new Map<string, number>();
  for (const item of items) {
    if (item.read_at || item.archived_at) continue;
    byServer.set(item.server_id, (byServer.get(item.server_id) ?? 0) + 1);
  }
  return byServer;
}

/**
 * Both unread counters, derived from one list in one pass. Every `set` that
 * touches `items` spreads this in so the bell and the rail can never disagree
 * — the previous rail badge counted a different feed and drifted to "99+".
 */
function unreadFrom(items: readonly NotificationWire[]): Pick<NotificationsState, 'unreadCount' | 'unreadByServer'> {
  const unreadByServer = countUnreadByServer(items);
  let unreadCount = 0;
  for (const n of unreadByServer.values()) unreadCount += n;
  return { unreadCount, unreadByServer };
}

/** The server's order: newest first, ties by id descending. Negative when `a` comes first. */
function inboxOrder(a: NotificationWire, b: NotificationWire): number {
  if (a.created_at !== b.created_at) return a.created_at > b.created_at ? -1 : 1;
  return a.id === b.id ? 0 : a.id > b.id ? -1 : 1;
}

/** `GET /api/notifications`, one page; `before` = the oldest one held. Null on any failure. */
async function fetchPage(before?: string): Promise<{ items: NotificationWire[]; hasMore: boolean } | null> {
  try {
    const cursor = before ? `&before=${encodeURIComponent(before)}` : '';
    const res = await authedFetch(`${platform().env.apiUrl}/api/notifications?limit=${PAGE_SIZE}${cursor}`, {
      headers: authHeaders(),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const items = (data.notifications ?? []) as NotificationWire[];
    // An API from before paging sends no has_more: a full page may have more.
    return { items, hasMore: typeof data.has_more === 'boolean' ? data.has_more : items.length >= PAGE_SIZE };
  } catch {
    return null;
  }
}

/**
 * A refresh brings the newest page; the older pages the person already
 * scrolled to stay, so the list does not shrink back to one page under them.
 * Held ones that sort after the page's last are that loaded tail; held ones
 * within the page's range but missing from it were cleared elsewhere and go.
 * A page with nothing after it is the whole inbox: no tail survives it.
 */
export function mergeRefreshedPage(
  held: readonly NotificationWire[],
  page: readonly NotificationWire[],
  hasMore: boolean,
): { items: NotificationWire[]; keptTail: boolean } {
  if (page.length === 0 || !hasMore) return { items: [...page], keptTail: false };
  const last = page[page.length - 1];
  const inPage = new Set(page.map(i => i.id));
  const tail = held.filter(i => !inPage.has(i.id) && inboxOrder(i, last) > 0);
  return { items: [...page, ...tail], keptTail: tail.length > 0 };
}

function inScope(n: NotificationWire, scope: InboxScope): boolean {
  if (scope.serverId && n.server_id !== scope.serverId) return false;
  return matchesNotificationFilter(n, scope.filter ?? 'all');
}

let visibilityHandler: (() => void) | null = null;

// OS-notification surfacing state (module-level, app-lifetime). `surfacedIds`
// is every notification id we've already considered; `baselined` flips true
// after the first full load so we don't notify for pre-existing history.
const surfacedIds = new Set<string>();
let baselined = false;
const newNotificationListeners = new Set<(n: NotificationWire) => void>();

function emitNewlySurfaced(incoming: NotificationWire[], baseline: boolean): void {
  const fresh = selectNewlySurfaced(incoming, surfacedIds, { baseline });
  for (const n of fresh) {
    for (const listener of newNotificationListeners) {
      try { listener(n); } catch { /* a listener must never break store updates */ }
    }
  }
}

export const useNotificationsStore = create<NotificationsState>((set, get) => ({
  items: [],
  unreadCount: 0,
  unreadByServer: new Map(),
  loaded: false,
  hasOlder: false,
  loadingOlder: false,
  olderFailed: false,
  focusListenerActive: false,

  fetchInitial: async () => {
    if (get().loaded) return;
    const page = await fetchPage();
    // Don't poison `loaded` on failure — let the next focus retry.
    if (!page) return;
    set({ items: page.items, ...unreadFrom(page.items), loaded: true, hasOlder: page.hasMore, olderFailed: false });
    // Baseline: record the whole history so it never re-notifies on launch.
    emitNewlySurfaced(page.items, true);
    baselined = true;
  },

  refresh: async () => {
    const page = await fetchPage();
    if (!page) return;  // next tick will retry
    const { items, keptTail } = mergeRefreshedPage(get().items, page.items, page.hasMore);
    // The API answered again: automatic paging may resume.
    set({ items, ...unreadFrom(items), loaded: true, hasOlder: keptTail ? get().hasOlder : page.hasMore, olderFailed: false });
    // If we haven't baselined yet (refresh raced ahead of fetchInitial), this
    // pass IS the baseline — don't notify for history. Otherwise surface any
    // newly-arrived unread items (e.g. cross-server, or events that landed
    // while the app was backgrounded).
    emitNewlySurfaced(page.items, !baselined);
    baselined = true;
  },

  loadOlder: async () => {
    const { hasOlder, loadingOlder, items } = get();
    if (!hasOlder || loadingOlder) return;
    set({ loadingOlder: true, olderFailed: false });
    const page = await fetchPage(items[items.length - 1]?.id);
    if (!page) { set({ loadingOlder: false, olderFailed: true }); return; }
    const current = get().items;
    const known = new Set(current.map(i => i.id));
    const next = [...current, ...page.items.filter(i => !known.has(i.id))];
    set({ items: next, ...unreadFrom(next), hasOlder: page.hasMore, loadingOlder: false });
    // History, not news: never an OS notification for a page scrolled back to.
    emitNewlySurfaced(page.items, true);
  },

  startFocusRefresh: () => {
    if (get().focusListenerActive) return;
    // Tab-focus refresh is a browser concept. Platforms without a `document`
    // (React Native) drive refresh from their own app-state listeners.
    if (typeof document === 'undefined') return;
    visibilityHandler = () => {
      if (document.visibilityState === 'visible') void get().refresh();
    };
    document.addEventListener('visibilitychange', visibilityHandler);
    // RunHQ desktop keeps one page per server: coming back to one is a focus,
    // and its counts must show what was read in the others meanwhile.
    window.addEventListener('focus', visibilityHandler);
    set({ focusListenerActive: true });
  },

  stopFocusRefresh: () => {
    if (visibilityHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', visibilityHandler);
      window.removeEventListener('focus', visibilityHandler);
    }
    visibilityHandler = null;
    set({ focusListenerActive: false });
  },

  markRead: async (id) => {
    const before = get().items;
    const optimistic = before.map(i => i.id === id && !i.read_at ? { ...i, read_at: new Date().toISOString() } : i);
    set({ items: optimistic, ...unreadFrom(optimistic) });
    try {
      const res = await authedFetch(`${platform().env.apiUrl}/api/notifications/${id}`, {
        method: 'PATCH', headers: authHeaders(), body: JSON.stringify({ read: true }),
      });
      if (!res.ok) set({ items: before, ...unreadFrom(before) });
    } catch {
      set({ items: before, ...unreadFrom(before) });
    }
  },

  markAllRead: async () => {
    const before = get().items;
    const stamp = new Date().toISOString();
    const optimistic = before.map(i => i.read_at ? i : { ...i, read_at: stamp });
    set({ items: optimistic, ...unreadFrom(optimistic) });
    try {
      const res = await authedFetch(`${platform().env.apiUrl}/api/notifications/mark-all-read`, {
        method: 'POST', headers: authHeaders(),
      });
      if (!res.ok) set({ items: before, ...unreadFrom(before) });
    } catch {
      set({ items: before, ...unreadFrom(before) });
    }
  },

  markManyRead: async (ids) => {
    const wanted = new Set(ids);
    const marked = new Set(get().items.filter(i => wanted.has(i.id) && !i.read_at).map(i => i.id));
    if (marked.size === 0) return;
    const stamp = new Date().toISOString();
    const stamped = get().items.map(i => marked.has(i.id) ? { ...i, read_at: stamp } : i);
    set({ items: stamped, ...unreadFrom(stamped) });
    const undo = () => {
      const items = get().items.map(i => marked.has(i.id) ? { ...i, read_at: null } : i);
      set({ items, ...unreadFrom(items) });
    };
    try {
      const res = await authedFetch(`${platform().env.apiUrl}/api/notifications/mark-read`, {
        method: 'POST', headers: authHeaders(), body: JSON.stringify({ ids: [...marked] }),
      });
      if (!res.ok) undo();
    } catch {
      undo();
    }
  },

  archive: async (id) => {
    const before = get().items;
    const optimistic = before.filter(i => i.id !== id);
    set({ items: optimistic, ...unreadFrom(optimistic) });
    try {
      const res = await authedFetch(`${platform().env.apiUrl}/api/notifications/${id}`, {
        method: 'PATCH', headers: authHeaders(), body: JSON.stringify({ archived: true }),
      });
      if (!res.ok) set({ items: before, ...unreadFrom(before) });
    } catch {
      set({ items: before, ...unreadFrom(before) });
    }
  },

  clearInbox: async (scope = {}) => {
    const removed = get().items.filter(i => inScope(i, scope));
    if (removed.length === 0) return;
    const newest = removed.reduce((max, i) => (inboxOrder(i, max) < 0 ? i : max));
    const gone = new Set(removed.map(i => i.id));
    const kept = get().items.filter(i => !gone.has(i.id));
    const everything = !scope.serverId && (scope.filter ?? 'all') === 'all';
    const hadOlder = get().hasOlder;
    // Everything through the newest is cleared on the server: nothing older is left to page to.
    set({ items: kept, ...unreadFrom(kept), hasOlder: everything ? false : hadOlder });
    const undo = () => {
      const current = get().items;
      const present = new Set(current.map(i => i.id));
      const back = [...current, ...removed.filter(i => !present.has(i.id))].sort(inboxOrder);
      set({ items: back, ...unreadFrom(back), hasOlder: hadOlder || get().hasOlder });
    };
    const body: Record<string, unknown> = { through: newest.id };
    if (scope.serverId) body.server_id = scope.serverId;
    if (scope.filter === 'unread') body.unread_only = true;
    else if (scope.filter && scope.filter !== 'all') body.event_types = eventTypesOfFilter(scope.filter, removed);
    try {
      const res = await authedFetch(`${platform().env.apiUrl}/api/notifications/archive`, {
        method: 'POST', headers: authHeaders(), body: JSON.stringify(body),
      });
      if (!res.ok) undo();
    } catch {
      undo();
    }
  },

  applyExternal: (msg) => {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'notification:new') {
      const n = msg.notification as NotificationWire;
      const items = get().items;
      if (items.find(i => i.id === n.id)) return;  // already known
      const next = [n, ...items];
      set({ items: next, ...unreadFrom(next) });
      // A live WS push is always a real-time event — surface it (baseline:false)
      // regardless of whether the initial fetch has completed yet.
      emitNewlySurfaced([n], false);
    } else if (msg.type === 'notification:read') {
      set(state => {
        const items = state.items.map(i => i.id === msg.id ? { ...i, read_at: msg.read_at } : i);
        return { items, ...unreadFrom(items) };
      });
    } else if (msg.type === 'notification:archived') {
      set(state => {
        const items = state.items.filter(i => i.id !== msg.id);
        return { items, ...unreadFrom(items) };
      });
    }
  },

  onNewNotification: (listener) => {
    newNotificationListeners.add(listener);
    return () => { newNotificationListeners.delete(listener); };
  },

  clearAll: () => {
    set({ items: [], ...unreadFrom([]), loaded: false, hasOlder: false, loadingOlder: false, olderFailed: false });
    // Re-baseline on next load (e.g. after logout/login as another user) so we
    // never replay a fresh user's history as OS notifications. Listeners are
    // app-lifetime subscriptions and intentionally kept.
    surfacedIds.clear();
    baselined = false;
    get().stopFocusRefresh();
  },
}));
