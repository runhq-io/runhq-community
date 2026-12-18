/**
 * shouldReuseLiveConnection — pure predicate deciding whether a (re)mounting
 * ServerPage can attach to the WebSocket that is ALREADY open instead of tearing
 * it down and reconnecting.
 *
 * Re-entering the current server (e.g. navigating back from a non-server route
 * like /settings, which unmounts ServerPage but leaves the connection store
 * connected) must NOT disconnect → reconnect → clear → re-hydrate: that flashes
 * the content out and back in (shown → blank → shown) and drops selections.
 * Reuse is safe ONLY when the live socket is already bound to the exact server
 * the route is asking for.
 *
 * Crucially this must compare against the connection store's `serverId` field —
 * NOT a component-local alias. A genuine A→B server switch reuses the same
 * ServerPage instance with only the route param changed while the store still
 * points at A, so `A === B` is false and the caller correctly falls through to a
 * full teardown.
 */
export interface LiveConnectionState {
  connected: boolean;
  /** The server the live socket is currently bound to (connectionStore.serverId). */
  serverId: string | null;
}

export function shouldReuseLiveConnection(
  conn: LiveConnectionState,
  routeServerId: string | undefined,
): boolean {
  return Boolean(conn.connected && routeServerId && conn.serverId === routeServerId);
}
