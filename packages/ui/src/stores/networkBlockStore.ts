/**
 * Network block: "RunHQ refused this device's IP address."
 *
 * Set by whichever request was refused first — `authedFetch`, the OAuth
 * refresh, `checkAuth`, a workspace session mint, or the workspace socket —
 * and read by ONE app-root blocked screen. A refusal is about the address, not
 * the session: the tokens are kept, nothing signs out, and the screen's
 * "Try again" (`retryNetworkAccess`) is the only way back. Flows that stopped
 * on a refusal (the socket's reconnect loop, the workspace page) resume when
 * the block clears.
 *
 * Holds no bypass offer: those exist only on the login surfaces, which keep
 * their single-use challenge in their own state.
 */
import { create } from 'zustand';
import type { IpBlockedWorkspace, IpNotAllowedBody } from '@runhq/server-protocol';

export type NetworkBlock = Omit<IpNotAllowedBody, 'bypass'>;

interface NetworkBlockState {
  block: NetworkBlock | null;
  /**
   * Bumped by every report, including one that repeats the current block — so
   * a retry can tell "refused again" from "got through".
   */
  reports: number;
  report: (body: IpNotAllowedBody | NetworkBlock) => void;
  clear: () => void;
}

/**
 * Different surfaces know different parts of a refusal (a socket closed with
 * 4403 and no frame knows nothing). Keep the most specific address seen and
 * every workspace named, so a later, thinner report never erases what the
 * screen is showing.
 */
function merge(prev: NetworkBlock | null, next: NetworkBlock): NetworkBlock {
  if (!prev) return { error: next.error, ip: next.ip, workspaces: next.workspaces };
  const workspaces = new Map<string, IpBlockedWorkspace>();
  for (const w of [...prev.workspaces, ...next.workspaces]) workspaces.set(w.id, w);
  return { error: next.error, ip: next.ip ?? prev.ip, workspaces: [...workspaces.values()] };
}

export const useNetworkBlockStore = create<NetworkBlockState>((set, get) => ({
  block: null,
  reports: 0,
  report: (body) => set({ block: merge(get().block, body), reports: get().reports + 1 }),
  clear: () => set({ block: null }),
}));
