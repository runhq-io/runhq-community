/**
 * Server Store - Manages cloud server instances
 *
 * Cloud servers are fetched from the RunHQ cloud API.
 * Each cloud server is a remote machine instance.
 */

import type { EditionWire } from '../types/editionBridge';
import { create } from 'zustand';
import { useConnectionStore } from './connectionStore';
import { platform } from '../platform';
// Note: platform() must NOT be called at module top level — it throws if
// configurePlatform() hasn't run yet. Call it inside function bodies only.

/**
 * A delete the cloud API refused, carrying the STRUCTURED refusal next to the
 * message: `code: 'server_busy'` + `busyOp` (the op holding the server's lock)
 * are what a caller localises. The message is the API's English prose, or a
 * transport string (`HTTP 504`, `TypeError: Failed to fetch`); it is for logs,
 * not for display.
 */
export class CloudServerDeleteError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
    readonly busyOp: string | null | undefined,
  ) {
    super(message);
    this.name = 'CloudServerDeleteError';
  }
}

export interface CloudServer {
  id: string;
  name: string;
  description?: string;
  serverUrl?: string;
  /** The row's lifecycle status as the cloud API lists it ('online', 'offline', 'provisioning', …). */
  status?: string;
  serverStatus?: string;
  serverToken?: string;
  role?: string;
  createdAt?: number;
  updatedAt?: number;
  // Machine ID for remote server routing
  machineId?: string;
  /** Hosting provider of the machine ('fly', 'docker', …), as the cloud API lists it. */
  provider?: string;
  // Live machine state, in the provider layer's words (running, stopped, suspended, etc.)
  machineState?: string | null;
  autoSuspendEnabled?: boolean;
  deploymentType?: string;
  memberCount?: number;
  iconUrl?: string | null;
  sortOrder?: number | null;
  ownerId?: string;
  /**
   * The member's computer this workspace runs on, with what its host last reported; null for
   * every other workspace, including one set up with the pasted line.
   */
  computer?: EditionWire<'serverComputer'> | null;
  /**
   * The RunHQ desktop install a retired "This computer" workspace is (the caller's own rows only; null otherwise).
   * The desktop moves such a row onto its computer once (client/src/components/computers/thisComputerMove.ts).
   */
  byodDeviceId?: string | null;
}

/**
 * A server list as the cloud API returned it, stamped with when it was read
 * (`readAt`, ms epoch, taken when the request was sent). Every copy of the app
 * on a device (each desktop server view is its own renderer, each browser tab
 * one more) shares the lists it fetches (client/src/lib/serverListSync.ts),
 * so the rail's icons, names and order are the account's, whichever server is
 * on screen. `readAt` is what decides which of two lists is newer.
 */
export interface ServerListSnapshot {
  servers: CloudServer[];
  limits: ServerLimits | null;
  readAt: number;
}

type ServerListListener = (snapshot: ServerListSnapshot) => void;
const fetchedListListeners = new Set<ServerListListener>();

/**
 * Called with every list this copy of the app fetches from the cloud API (not
 * with lists adopted from other copies). Returns the unsubscribe.
 */
export function onServerListFetched(listener: ServerListListener): () => void {
  fetchedListListeners.add(listener);
  return () => { fetchedListListeners.delete(listener); };
}

export interface ServerLimits {
  maxServers: number;
  currentCount: number;
  planId: string;
  /** Creating a workspace would be refused for having no plan. */
  planRequired?: boolean;
}

interface ServerStoreState {
  // State
  cloudServers: Map<string, CloudServer>;
  serverLimits: ServerLimits | null;
  currentServerId: string | null;
  isLoading: boolean;
  error: string | null;

  /** When the list was last fetched successfully (ms epoch), for throttled refreshes. */
  cloudServersFetchedAt: number | null;

  // Actions
  /**
   * Fetch the rail's server list. `ifOlderThanMs` skips the call when the
   * held list is younger than that — the post-connect refresh used to
   * re-fetch it on every switch (0.85 s on the cloud API, 71 KB) for a list
   * that a switch does not change.
   */
  fetchCloudServers: (opts?: { ifOlderThanMs?: number }) => Promise<void>;
  /**
   * A list another copy of the app fetched. Taken unless the list held here
   * was read after it.
   */
  adoptServerList: (snapshot: ServerListSnapshot) => void;
  /** The machine we just connected to is running: reflect it without a list round trip. */
  markMachineRunning: (serverId: string) => void;
  /**
   * The member's server order changed (dragged in this copy of the app, or in
   * another one: client/src/lib/serverOrder.ts). `serverIds` is the new order;
   * each listed server's `sortOrder` becomes its index, exactly what
   * `PUT /api/servers/order` stores. Servers not listed keep theirs.
   */
  applyServerOrder: (serverIds: readonly string[]) => void;
  selectServer: (serverId: string) => void;
  setCurrentServerId: (serverId: string | null) => void;
  createCloudServer: (name: string) => Promise<string | null>;
  renameCloudServer: (serverId: string, name: string) => Promise<void>;
  deleteCloudServer: (serverId: string, workspaceName: string) => Promise<void>;
}

export const useServerStore = create<ServerStoreState>()((set, get) => {
  /** When the list held here was read from the API (ms epoch); a list read earlier is older and is dropped. */
  let heldListReadAt = Number.NEGATIVE_INFINITY;
  /**
   * When the order last changed in this copy (ms epoch). A list read before
   * it was read before the change reached the API, so its `sortOrder`s are
   * older than the ones held here and must not replace them.
   */
  let orderChangedAt = Number.NEGATIVE_INFINITY;
  /** Bumped by every applyServerOrder: the same test, exact within this copy. */
  let orderVersion = 0;

  /**
   * Hold `snapshot` as the server list, unless the one held was read later.
   * `keepHeldOrder`: the order changed here after the list was read.
   */
  const takeServerList = (snapshot: ServerListSnapshot, keepHeldOrder: boolean): boolean => {
    if (snapshot.readAt < heldListReadAt) return false;
    heldListReadAt = snapshot.readAt;
    const cloudServers = new Map<string, CloudServer>();
    for (const server of snapshot.servers) cloudServers.set(server.id, server);
    if (keepHeldOrder) {
      for (const [id, held] of get().cloudServers) {
        const taken = cloudServers.get(id);
        if (taken) cloudServers.set(id, { ...taken, sortOrder: held.sortOrder ?? null });
      }
    }
    set({ cloudServers, serverLimits: snapshot.limits, isLoading: false, cloudServersFetchedAt: Date.now() });
    return true;
  };

  const fetchCloudServers = async (opts?: { ifOlderThanMs?: number }) => {
    const fetchedAt = get().cloudServersFetchedAt;
    if (opts?.ifOlderThanMs !== undefined && fetchedAt !== null && Date.now() - fetchedAt < opts.ifOlderThanMs) return;
    const orderVersionAtStart = orderVersion;
    const readAt = Date.now();
    set({ isLoading: true, error: null });
    try {
      const result = await window.server?.cloud?.getServers?.();
      // A failed load keeps the list already held and records why: replacing
      // it with the empty one that came back would read as "no workspaces".
      if (result?.error) {
        set({ isLoading: false, error: result.error });
        return;
      }
      const servers = result?.servers;
      const serverLimits = result?.limits || null;

      if (servers && Array.isArray(servers)) {
        const list: CloudServer[] = servers.map((server) => ({
          id: server.id,
          name: server.name,
          description: server.description,
          serverUrl: server.serverUrl,
          status: server.status ?? server.serverStatus,
          serverStatus: server.serverStatus,
          serverToken: server.serverToken,
          role: server.role,
          machineId: server.machineId,
          provider: server.provider ?? undefined,
          machineState: server.machineState,
          autoSuspendEnabled: server.autoSuspendEnabled,
          deploymentType: server.deploymentType,
          computer: server.computer ?? null,
          byodDeviceId: server.byodDeviceId ?? null,
          memberCount: server.memberCount,
          iconUrl: server.iconUrl,
          sortOrder: server.sortOrder ?? null,
          ownerId: server.ownerId,
        }));
        const snapshot: ServerListSnapshot = { servers: list, limits: serverLimits, readAt };
        // A slower request answering after a newer list arrived (from this
        // copy or another) is older news: keep the newer one.
        if (!takeServerList(snapshot, orderVersion !== orderVersionAtStart)) {
          set({ isLoading: false });
          return;
        }
        for (const listener of fetchedListListeners) listener(snapshot);

        // Select first server if none selected
        const state = get();
        if (!state.currentServerId && servers.length > 0) {
          set({ currentServerId: servers[0].id });
        }
      } else {
        set({ isLoading: false });
      }
    } catch (error) {
      console.error('[ServerStore] Failed to fetch cloud servers:', error);
      set({ isLoading: false, error: String(error) });
    }
  };

  const createCloudServer = async (name: string) => {
    try {
      const result = await window.server?.cloud?.createServer?.(name);
      if (result?.success && result.server) {
        const server: CloudServer = {
          id: result.server.id,
          name: result.server.name,
        };
        set((state) => {
          const cloudServers = new Map(state.cloudServers);
          cloudServers.set(server.id, server);
          return { cloudServers, currentServerId: server.id };
        });
        return server.id;
      }
      return null;
    } catch (error) {
      console.error('[ServerStore] Failed to create cloud server:', error);
      return null;
    }
  };

  const renameCloudServer = async (serverId: string, name: string) => {
    // Call cloud API to rename
    const result = await window.server?.cloud?.renameServer?.(serverId, name);
    if (result?.success) {
      // Update local state on success
      set((state) => {
        const cloudServers = new Map(state.cloudServers);
        const server = cloudServers.get(serverId);
        if (server) {
          cloudServers.set(serverId, { ...server, name });
        }
        return { cloudServers };
      });
      // Also update connectionStore if this is the currently-connected server
      const connStore = useConnectionStore.getState();
      if (connStore.serverId === serverId) {
        connStore.setServerName(name);
      }
      // Re-read the list so every other copy of the app gets the new name too.
      void fetchCloudServers();
    } else {
      console.error('[ServerStore] Failed to rename cloud server:', result?.error);
      throw new Error(result?.error || 'Failed to rename cloud server');
    }
  };

  const deleteCloudServer = async (serverId: string, workspaceName: string) => {
    if (!workspaceName) {
      throw new Error('Workspace name confirmation is required to delete a server');
    }

    // Call cloud API to delete the server (destroys the Fly machine + volume).
    const result = await window.server?.cloud?.deleteServer?.(serverId, workspaceName);

    if (result !== undefined) {
      // Bridge was present and returned a result.
      if (!result.success && !result.timedOut) {
        // Hard failure — do NOT touch local state; let the caller surface the error.
        console.error('[ServerStore] Failed to delete cloud server:', result.error);
        throw new CloudServerDeleteError(result.error || 'Failed to delete cloud server', result.code, result.busyOp);
      }
      // result.success === true  →  deletion confirmed.
      // result.timedOut === true →  deletion is still finishing in the background;
      //   treat as success-for-UI-purposes (server is gone from the user's perspective).
    }
    // else: bridge absent (non-connected / test env) — fall through to optimistic remove.

    set((state) => {
      const cloudServers = new Map(state.cloudServers);
      cloudServers.delete(serverId);

      // Select another server if deleted one was current
      let newCurrentId = state.currentServerId;
      if (state.currentServerId === serverId) {
        const remaining = Array.from(cloudServers.keys());
        newCurrentId = remaining.length > 0 ? remaining[0] : null;
      }

      return { cloudServers, currentServerId: newCurrentId };
    });
    // A confirmed delete: re-read the list so the other copies of the app drop
    // it too. (A timed-out one may still be listed for a while; not yet.)
    if (result?.success) void fetchCloudServers();
  };

  return {
    // Initial state
    cloudServers: new Map(),
    serverLimits: null,
    cloudServersFetchedAt: null,
    currentServerId: null,
    isLoading: false,
    error: null,

    // Actions
    fetchCloudServers,
    adoptServerList: (snapshot) => {
      takeServerList(snapshot, orderChangedAt >= snapshot.readAt);
    },
    applyServerOrder: (serverIds) => {
      orderVersion += 1;
      orderChangedAt = Date.now();
      set((state) => {
        const cloudServers = new Map(state.cloudServers);
        serverIds.forEach((id, sortOrder) => {
          const existing = cloudServers.get(id);
          if (existing) cloudServers.set(id, { ...existing, sortOrder });
        });
        return { cloudServers };
      });
    },
    markMachineRunning: (serverId) => {
      set((state) => {
        const existing = state.cloudServers.get(serverId);
        if (!existing || existing.machineState === 'running') return state;
        const cloudServers = new Map(state.cloudServers);
        cloudServers.set(serverId, { ...existing, machineState: 'running', status: 'online' });
        return { cloudServers };
      });
    },
    selectServer: (serverId) => {
      set({ currentServerId: serverId });
    },
    setCurrentServerId: (serverId) => {
      set({ currentServerId: serverId });
    },
    createCloudServer,
    renameCloudServer,
    deleteCloudServer,
  };
});

// Selector hooks
export const useCurrentCloudServer = () =>
  useServerStore((state) =>
    state.currentServerId ? state.cloudServers.get(state.currentServerId) : undefined
  );

export const useCloudServerList = () =>
  useServerStore((state) => Array.from(state.cloudServers.values()));

export const useServerLimits = () =>
  useServerStore((state) => state.serverLimits);

// Setup cloud server event listeners for cache invalidation
let listenersSetup = false;
export const setupCloudServerListeners = () => {
  if (listenersSetup) return;
  listenersSetup = true;

  // Listen for server deletion events from main process
  window.server?.cloudServers?.onDeleted?.(async (serverId: string) => {
    console.log('[ServerStore] Cloud server deleted event received:', serverId);

    // Remove from store
    useServerStore.setState((state) => {
      const cloudServers = new Map(state.cloudServers);
      cloudServers.delete(serverId);

      // Select another server if deleted one was current
      let newCurrentId = state.currentServerId;
      if (state.currentServerId === serverId) {
        const remaining = Array.from(cloudServers.keys());
        newCurrentId = remaining.length > 0 ? remaining[0] : null;
      }

      return { cloudServers, currentServerId: newCurrentId };
    });

    // Clean up hidden server IDs in platform storage (non-sensitive UI state)
    try {
      const raw = await platform().storage.get('hiddenServerIds');
      const hidden: string[] = raw ? JSON.parse(raw) : [];
      const filtered = hidden.filter((id: string) => id !== serverId);
      await platform().storage.set('hiddenServerIds', JSON.stringify(filtered));
    } catch {
      // Ignore storage errors
    }
  });

  console.log('[ServerStore] Event listeners setup complete');
};
