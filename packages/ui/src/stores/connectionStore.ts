/**
 * Connection Store - Manages server connection state
 *
 * No local persistence - purely runtime state.
 */

import { create } from 'zustand';
import { NetworkBlockedError } from '../lib/networkBlock';

/**
 * This connect() was overtaken by a connect() to another server before it
 * finished (a server switch mid-connect). Not a failure — the newer attempt
 * owns the connection state — so it leaves the store alone; the caller just
 * stops.
 */
export class ConnectSupersededError extends Error {
  constructor() {
    super('Superseded by a connection to another server');
    this.name = 'ConnectSupersededError';
  }
}

export interface ConnectionState {
  // Connection state
  serverUrl: string | null;
  serverId: string | null;
  serverName: string | null;
  connected: boolean;
  authenticated: boolean;
  connecting: boolean;
  reconnecting: boolean;
  reconnectAttempt: number;
  switching: boolean; // True when switching servers - keeps UI visible
  switchingStatus: string | null; // Status message during switch (e.g. "Starting server...")
  error: string | null;
  isLocalDev: boolean; // True when connected to local development server
  /**
   * Connected to the Community edition's one server: this page's own origin,
   * signed in by its own local accounts. It has no cloud record — no machine,
   * region, cloud members or billing — and the person's role is the server's
   * word (WS `auth:result`, the local account), never assumed.
   */
  isSingleServer: boolean;
  wsUserId: string | null; // User ID assigned by the server's WS auth (may differ from cloud user ID)
  isOwner: boolean; // True if user is the server owner (god-mode)
  myPermissions: Record<string, boolean> | null; // Resolved permissions from server

  // Actions
  /** `serverId`: the workspace's cloud id — with it, a members-only computer workspace's edge token is in hand first. */
  connect: (serverUrl: string, token?: string, machineId?: string, wsUrlOverride?: string, serverId?: string) => Promise<void>;
  connectToServer: (serverId: string, token: string) => Promise<void>;
  disconnect: () => Promise<void>;
  reset: () => void;
  setSwitching: (switching: boolean, status?: string) => void;
  setSwitchingStatus: (status: string | null) => void;
  setError: (error: string | null) => void;
  setServerName: (name: string | null) => void;
  setServerId: (serverId: string | null) => void;
  setIsLocalDev: (isLocalDev: boolean) => void;
  setIsSingleServer: (isSingleServer: boolean) => void;
  setMyPermissions: (perms: Record<string, boolean> | null) => void;
  setupListeners: () => () => void;
}

export const useConnectionStore = create<ConnectionState>((set, get) => ({
  serverUrl: null,
  serverId: null,
  serverName: null,
  connected: false,
  authenticated: false,
  connecting: false,
  reconnecting: false,
  reconnectAttempt: 0,
  switching: false,
  switchingStatus: null,
  error: null,
  isLocalDev: false,
  isSingleServer: false,
  wsUserId: null,
  isOwner: false,
  myPermissions: null,

  setSwitching: (switching: boolean, status?: string) => set({
    switching,
    switchingStatus: switching ? (status || null) : null
  }),
  setSwitchingStatus: (status: string | null) => set({ switchingStatus: status }),

  connect: async (serverUrl: string, token?: string, machineId?: string, wsUrlOverride?: string, serverId?: string) => {
    set({ connecting: true, error: null });
    try {
      const result = await window.server.connection.connect(serverUrl, token, machineId, wsUrlOverride, serverId);
      if (result.superseded) throw new ConnectSupersededError();
      if (!result.success) {
        const errorMsg = result.error || 'Connection failed';
        set({ connecting: false, error: errorMsg });
        // The workspace refused this device's address: typed, so callers stop
        // retrying instead of reading it as a transient connect failure.
        if (result.networkBlocked) throw new NetworkBlockedError(result.networkBlocked);
        throw new Error(errorMsg); // Throw so callers can catch and handle
      }

      const status = await window.server.connection.getStatus();
      set({
        serverUrl: status.serverUrl,
        serverId: status.serverId,
        wsUserId: status.userId || null,
        connected: status.connected,
        authenticated: status.authenticated,
        connecting: false,
      });

      // Subscribe to agents and chat channels
      await window.server.connection.subscribe(['agents', 'chat', 'todos', 'jobs', 'projects']);
    } catch (error) {
      if (!(error instanceof ConnectSupersededError)) set({ connecting: false, error: String(error) });
      throw error; // Re-throw so callers know connection failed
    }
  },

  connectToServer: async (serverId: string, token: string) => {
    set({ connecting: true, error: null });
    try {
      // Discover server URL from cloud
      const serverInfo = await window.server.cloud.discoverServer(serverId, token);
      if (!serverInfo) {
        set({ connecting: false, error: 'No server registered' });
        return;
      }

      if (serverInfo.status === 'offline') {
        set({ connecting: false, error: 'Server is offline' });
        return;
      }

      // Connect to the discovered server
      await get().connect(serverInfo.url, token);
    } catch (error) {
      set({ connecting: false, error: String(error) });
    }
  },

  disconnect: async () => {
    await window.server.connection.disconnect();
    // Clear saved session to prevent auto-reconnect
    await window.server.session.clear();
    set({
      serverUrl: null,
      serverId: null,
      serverName: null,
      connected: false,
      connecting: false,
      reconnecting: false,
      reconnectAttempt: 0,
      authenticated: false,
      wsUserId: null,
      isOwner: false,
      isLocalDev: false,
      isSingleServer: false,
      myPermissions: null,
      error: null,
    });
  },

  // Reset connection state (useful when switching servers or on mount)
  reset: () => {
    set({
      serverUrl: null,
      serverId: null,
      connected: false,
      connecting: false,
      reconnecting: false,
      reconnectAttempt: 0,
      authenticated: false,
      wsUserId: null,
      isOwner: false,
      myPermissions: null,
      error: null,
      isLocalDev: false,
      isSingleServer: false,
    });
  },

  setError: (error) => set({ error }),

  setServerName: (name) => set({ serverName: name }),

  setServerId: (serverId) => set({ serverId }),

  setIsLocalDev: (isLocalDev) => set({ isLocalDev }),

  setIsSingleServer: (isSingleServer) => set({ isSingleServer }),

  setMyPermissions: (perms) => set({ myPermissions: perms }),

  setupListeners: () => {
    const unsubConnected = window.server.connection.onConnected(async () => {
      // Fetch full status to ensure serverId is set (fixes race condition)
      const status = await window.server.connection.getStatus();
      set({
        serverUrl: status.serverUrl,
        serverId: status.serverId,
        connected: status.connected,
        authenticated: status.authenticated,
        connecting: false,
        reconnecting: false,
        reconnectAttempt: 0,
      });
      // Re-subscribe to channels after reconnect (WS reconnect bypasses connectionStore.connect)
      await window.server.connection.subscribe(['agents', 'chat', 'todos', 'jobs', 'projects']);
    });

    const unsubDisconnected = window.server.connection.onDisconnected(() => {
      set({ connected: false, authenticated: false });
      // Note: Agent clearing is handled explicitly in handleServerSelect (Layout.tsx)
      // to avoid race conditions. The async dynamic import here was causing agents
      // to be cleared AFTER they were fetched when switching servers quickly.
    });

    const unsubError = window.server.connection.onError((error) => {
      set({ error });
    });

    const unsubAuthResult = window.server.connection.onAuthResult((result) => {
      if (result.success) {
        // Only update if not already authenticated to avoid unnecessary re-renders
        const newIsOwner = result.isOwner ?? false;
        if (!get().authenticated || get().isOwner !== newIsOwner) {
          set({ authenticated: true, isOwner: newIsOwner });
        }
      } else {
        set({ authenticated: false, isOwner: false, error: result.error || 'Authentication failed' });
      }
    });

    const unsubReconnecting = window.server.connection.onReconnecting((info) => {
      set({ reconnecting: true, reconnectAttempt: info.attempt });
    });

    return () => {
      unsubConnected();
      unsubDisconnected();
      unsubError();
      unsubAuthResult();
      unsubReconnecting();
    };
  },
}));

/**
 * Whether the connected server has a record in RunHQ's cloud (its machine,
 * region, members, billing): every server but a local-dev one and Community's
 * single server.
 */
export function hasCloudRecord(state: Pick<ConnectionState, 'isLocalDev' | 'isSingleServer'>): boolean {
  return !state.isLocalDev && !state.isSingleServer;
}

/** Returns true if the current user is the server owner.
 * - Local dev: always true
 * - Owner: always true (god-mode)
 */
export function useIsOwner(): boolean {
  const isLocalDev = useConnectionStore((s) => s.isLocalDev);
  const isOwner = useConnectionStore((s) => s.isOwner);
  return isLocalDev || isOwner;
}

/** Returns true if the current user has management privileges.
 * Owner gets god-mode, others check resolved permissions.
 */
export function useIsAdmin(): boolean {
  const owner = useIsOwner();
  const myPermissions = useConnectionStore((s) => s.myPermissions);
  if (owner) return true;
  if (myPermissions === null) return true; // Not yet received, backend enforces
  return myPermissions.administrator === true;
}

/** Returns true if the current user has a specific permission */
export function useHasPermission(permission: string): boolean {
  const owner = useIsOwner();
  const myPermissions = useConnectionStore((s) => s.myPermissions);
  if (owner) return true;
  if (myPermissions === null) return true; // Not yet received, backend enforces
  return myPermissions[permission] === true;
}
