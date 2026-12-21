/**
 * RunHQ desktop keeps each recently visited server loaded in a view of its own
 * (apps/desktop src/main/serverViews.ts): this copy of the app is one of them.
 * Switching servers asks the desktop to show the server's view, so coming back
 * to one is instant; on the web every helper here is inert.
 */
import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useAuthStore } from '@runhq/ui';
import { desktopBridge } from '@runhq/ui/platform/desktopBridge';
import { callInProgress } from '@/lib/softphone/callInProgress';
import { rememberOnlineServer } from './serverOpenHint';

/**
 * Shows `serverId` in its own desktop view. False when the switch is this
 * view's to make in place: on the web, or while a call is up here (its call
 * bar must stay on screen, so the server changes under it instead).
 */
export function showServerView(serverId: string): boolean {
  const bridge = desktopBridge();
  if (!bridge) return false;
  if (callInProgress()) return false;
  rememberOnlineServer(serverId);
  void bridge.servers.show(serverId);
  return true;
}

let pending: string | null = null;
let pendingSubscribed = false;
const pendingListeners = new Set<() => void>();

function subscribePending(onChange: () => void): () => void {
  pendingListeners.add(onChange);
  const bridge = desktopBridge();
  if (bridge && !pendingSubscribed) {
    pendingSubscribed = true;
    bridge.servers.onPending((serverId) => {
      pending = serverId;
      for (const l of pendingListeners) l();
    });
  }
  return () => { pendingListeners.delete(onChange); };
}

/**
 * The server opened for the first time and still loading beneath this one
 * (the desktop shows it once its shell is drawn); null when none is, and on
 * the web. The rail marks it, and Ctrl+Tab steps on from it.
 */
export function usePendingServerView(): string | null {
  return useSyncExternalStore(subscribePending, () => pending, () => null);
}

let shellReadySent = false;
/** This copy of the app has drawn its shell (rail, title bar): the desktop may show it now. Once per load. */
export function signalShellReady(): void {
  if (shellReadySent) return;
  const bridge = desktopBridge();
  if (!bridge) return;
  shellReadySent = true;
  void bridge.servers.shellReady();
}

let foreground = true;
let subscribed = false;
const listeners = new Set<() => void>();

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  const bridge = desktopBridge();
  if (bridge && !subscribed) {
    subscribed = true;
    const set = (value: boolean): void => {
      if (value === foreground) return;
      foreground = value;
      for (const l of listeners) l();
    };
    bridge.servers.onForegroundChange(set);
    void bridge.servers.isForeground().then(set, () => {});
  }
  return () => { listeners.delete(onChange); };
}

/** Whether this copy of the app is the one on screen. Always true on the web. */
export function useIsForegroundView(): boolean {
  return useSyncExternalStore(subscribe, () => foreground, () => true);
}

/** Ctrl+Tab (1) / Ctrl+Shift+Tab (-1) in the desktop window. */
export function useServerCycle(onCycle: (direction: 1 | -1) => void): void {
  const handler = useRef(onCycle);
  handler.current = onCycle;
  useEffect(() => desktopBridge()?.servers.onCycle((d) => handler.current(d)), []);
}

/** Signed out here: the other kept views lost their session too, so they go. */
export function useCloseOtherViewsOnSignOut(): void {
  const authenticated = useAuthStore((s) => s.isAuthenticated);
  const wasAuthenticated = useRef(authenticated);
  useEffect(() => {
    if (wasAuthenticated.current && !authenticated) void desktopBridge()?.servers.closeOthers();
    wasAuthenticated.current = authenticated;
  }, [authenticated]);
}

/** The server after `current` in rail order, wrapping; the first (or last) when `current` is not in it. */
export function nextRailServerId(order: readonly string[], current: string | null | undefined, direction: 1 | -1): string | null {
  if (order.length === 0) return null;
  const at = current ? order.indexOf(current) : -1;
  if (at === -1) return direction === 1 ? order[0]! : order[order.length - 1]!;
  return order[(at + direction + order.length) % order.length]!;
}
