/**
 * The Community edition's one server.
 *
 * In the cloud edition the server list, each server's address and the
 * session token to reach it come from the cloud API. In Community there is
 * no cloud API: the workspace server serves this app, so the server is the
 * page's own origin, its id is what its `/info` says, and the session is the
 * cookie the browser already sends. This module is that list of one.
 */
import { create } from 'zustand';
import type { InfoResponse } from '@runhq/server-protocol';
import type { CloudServer } from '../stores/serverStore';
import { useServerStatusStore } from '../stores/serverStatusStore';

export interface SingleServer {
  id: string;
  name: string;
  /** Where it answers: this page's origin. */
  url: string;
  /** The release people see (`vX.Y.Z…`), else the build's version. */
  release: string;
}

interface SingleServerState {
  server: SingleServer | null;
  /** Why `/info` could not be read, when it could not. */
  error: string | null;
}

export const useSingleServerStore = create<SingleServerState>(() => ({
  server: null,
  error: null,
}));

export function singleServerOf(info: Pick<InfoResponse, 'serverId' | 'name' | 'version' | 'release'>, origin: string): SingleServer {
  return {
    id: info.serverId,
    name: info.name?.trim() || 'RunHQ',
    url: origin,
    release: info.release?.trim() || info.version,
  };
}

let inFlight: Promise<SingleServer> | null = null;

/**
 * Reads the server's `/info` (once; later calls share the answer). Rejects
 * when the server cannot be reached — the app has nothing else to talk to.
 */
export function loadSingleServer(origin: string = window.location.origin): Promise<SingleServer> {
  const held = useSingleServerStore.getState().server;
  if (held) return Promise.resolve(held);
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      const res = await fetch(`${origin}/info`, { credentials: 'same-origin' });
      if (!res.ok) throw new Error(`/info answered HTTP ${res.status}`);
      const info = (await res.json()) as InfoResponse;
      if (!info || typeof info.serverId !== 'string' || !info.serverId) throw new Error('/info has no serverId');
      const server = singleServerOf(info, origin);
      useSingleServerStore.setState({ server, error: null });
      // What the server is and can do, known before the socket is up: the
      // same store every capability check reads (useServerCapability).
      useServerStatusStore.getState().applyServerInfo(info);
      return server;
    } catch (err) {
      useSingleServerStore.setState({ error: err instanceof Error ? err.message : String(err) });
      throw err;
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** The server, once `/info` has been read. */
export function singleServer(): SingleServer | null {
  return useSingleServerStore.getState().server;
}

/** The server as the rail and switcher list servers. */
export function singleServerListing(server: SingleServer, role: string | null | undefined): CloudServer {
  return {
    id: server.id,
    name: server.name,
    serverUrl: server.url,
    status: 'online',
    serverStatus: 'online',
    ...(role ? { role } : {}),
    deploymentType: 'local',
  };
}
