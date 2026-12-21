/**
 * The member's server list (each server's icon, name, status and the order
 * they put them in) is account data: it reads the same in every copy of the
 * app on this device, whichever server is on screen.
 *
 * The desktop app runs each opened server in its own copy of the app (its own
 * renderer: apps/desktop/src/main/serverViews.ts), and on the web every tab is
 * one too. Each copy holds its own store, so a change seen in one copy (an
 * icon set, a rename, a reorder, a fresh list from the API) has to reach the
 * others, or the rail shows whatever each copy happened to load last. A
 * BroadcastChannel reaches every same-origin copy, including desktop views in
 * the background, and never the sender.
 *
 * Two messages:
 * - `order`: the member dragged their servers into a new order. Applied at
 *   once everywhere, before the save reaches the API.
 * - `list`: a copy fetched the list from the API. Every other copy takes it
 *   unless it holds one read later (serverStore `adoptServerList`).
 */
import { onServerListFetched, useAuthStore, useServerStore, type ServerListSnapshot } from '@runhq/ui';
import { desktopBridge } from '@runhq/ui/platform/desktopBridge';
import { saveServerOrder } from '@/lib/serversApi';

const CHANNEL_NAME = 'runhq:server-list';

type ServerListMessage =
  | { kind: 'request-rail'; userId: string }
  | { kind: 'initial-rail'; userId: string; snapshot: ServerListSnapshot }
  | { kind: 'order'; serverIds: string[] }
  | { kind: 'list'; snapshot: ServerListSnapshot };

let channel: BroadcastChannel | null = null;
function listChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === 'undefined') return null;
  channel ??= new BroadcastChannel(CHANNEL_NAME);
  return channel;
}

function isOrder(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((id) => typeof id === 'string');
}

function isSnapshot(value: unknown): value is ServerListSnapshot {
  if (!value || typeof value !== 'object') return false;
  const { servers, readAt } = value as Partial<ServerListSnapshot>;
  return typeof readAt === 'number'
    && Array.isArray(servers)
    && servers.every((s) => !!s && typeof s === 'object' && typeof s.id === 'string' && typeof s.name === 'string');
}

function post(message: ServerListMessage): void {
  listChannel()?.postMessage(message);
}

/**
 * The member put their servers in this order: show it here, tell the other
 * copies, and persist it.
 */
export function reorderServers(serverIds: readonly string[]): Promise<void> {
  const order = [...serverIds];
  useServerStore.getState().applyServerOrder(order);
  post({ kind: 'order', serverIds: order });
  return saveServerOrder(order);
}

/**
 * Shares this copy's server lists with the other copies of the app and takes
 * theirs. Returns the stop.
 */
export function shareServerList(): () => void {
  const ch = listChannel();
  if (!ch) return () => undefined;
  const stopSharing = onServerListFetched((snapshot) => post({ kind: 'list', snapshot }));
  const onMessage = (e: MessageEvent) => {
    const message = e.data as Partial<ServerListMessage> | null;
    if (message?.kind === 'order' && isOrder(message.serverIds)) {
      useServerStore.getState().applyServerOrder(message.serverIds);
    } else if (message?.kind === 'list' && isSnapshot(message.snapshot)) {
      useServerStore.getState().adoptServerList(message.snapshot);
    } else if (message?.kind === 'request-rail' && message.userId) {
      const userId = message.userId;
      void desktopBridge()?.servers.isForeground().then((shown) => {
        if (!shown || useAuthStore.getState().user?.id !== userId) return;
        const { cloudServers, serverLimits } = useServerStore.getState();
        const servers = Array.from(cloudServers.values(), ({ serverToken, ...server }) => server);
        if (servers.length) post({ kind: 'initial-rail', userId, snapshot: { servers, limits: serverLimits, readAt: 0 } });
      });
    } else if (message?.kind === 'initial-rail' && message.userId && message.userId === useAuthStore.getState().user?.id
      && !useServerStore.getState().cloudServers.size && isSnapshot(message.snapshot)) {
      useServerStore.getState().adoptServerList({ ...message.snapshot, readAt: 0 });
    }
  };
  ch.addEventListener('message', onMessage);
  const userId = useAuthStore.getState().user?.id;
  if (userId && desktopBridge() && !useServerStore.getState().cloudServers.size) post({ kind: 'request-rail', userId });
  return () => {
    stopSharing();
    ch.removeEventListener('message', onMessage);
  };
}
