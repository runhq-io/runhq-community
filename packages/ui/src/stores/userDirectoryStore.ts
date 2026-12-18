import { create } from 'zustand';
import { useEffect } from 'react';
import { useConnectionStore } from './connectionStore';

export interface DirectoryUser {
  name: string;
  avatarUrl: string | null;
}

interface UserDirectoryState {
  /** serverId -> (userId -> DirectoryUser) */
  byServer: Map<string, Map<string, DirectoryUser>>;
  inFlight: Set<string>;
  /** Servers whose last member fetch failed. Distinct from an empty directory:
   *  "nobody is a member" and "we couldn't ask" must not read alike. Cleared
   *  when a fetch is retried. */
  failed: Set<string>;
  fetch: (serverId: string) => Promise<void>;
}

const EMPTY: Map<string, DirectoryUser> = new Map();

export const useUserDirectoryStore = create<UserDirectoryState>((set, get) => ({
  byServer: new Map(),
  inFlight: new Set(),
  failed: new Set(),
  fetch: async (serverId: string) => {
    if (!serverId) return;
    const { byServer, inFlight } = get();
    if (byServer.has(serverId) || inFlight.has(serverId)) return; // fetch once per server
    const failed = new Set(get().failed);
    failed.delete(serverId);
    set({ inFlight: new Set(inFlight).add(serverId), failed });
    try {
      const result: any = await window.server?.cloud?.getServerMembers(serverId);
      const map = new Map<string, DirectoryUser>();
      if (result?.success && Array.isArray(result.members)) {
        for (const m of result.members) {
          const u = m?.user;
          if (u?.id) {
            map.set(u.id, {
              name: u.name || u.username || u.email || 'Unknown',
              avatarUrl: u.avatarUrl || null,
            });
          }
        }
      }
      set((s) => {
        const nextByServer = new Map(s.byServer);
        nextByServer.set(serverId, map);
        const nextInFlight = new Set(s.inFlight);
        nextInFlight.delete(serverId);
        return { byServer: nextByServer, inFlight: nextInFlight };
      });
    } catch (err) {
      // Don't swallow silently: a failed member fetch makes every human-created
      // job render under "System", so leave a diagnostic trail.
      console.warn('[userDirectory] failed to fetch server members for', serverId, err);
      set((s) => {
        const nextInFlight = new Set(s.inFlight);
        nextInFlight.delete(serverId);
        return { inFlight: nextInFlight, failed: new Set(s.failed).add(serverId) };
      });
    }
  },
}));

/**
 * Returns the `userId -> DirectoryUser` map for an explicit server, triggering a
 * one-time fetch. Returns a stable empty map until loaded. Used by callers that
 * already know the server (e.g. the mobile drawer, which is scoped by prop).
 */
export function useUserDirectoryFor(serverId: string | null | undefined): Map<string, DirectoryUser> {
  const fetchDir = useUserDirectoryStore((s) => s.fetch);
  const map = useUserDirectoryStore((s) => (serverId ? s.byServer.get(serverId) : undefined));
  useEffect(() => {
    if (serverId) void fetchDir(serverId);
  }, [serverId, fetchDir]);
  return map ?? EMPTY;
}

/**
 * Returns the `userId -> DirectoryUser` map for the currently-connected server,
 * triggering a one-time fetch. Returns a stable empty map until loaded.
 */
export function useUserDirectory(): Map<string, DirectoryUser> {
  const serverId = useConnectionStore((s) => s.serverId);
  return useUserDirectoryFor(serverId);
}

/** Where the current server's member directory stands. */
export type UserDirectoryStatus = 'loading' | 'loaded' | 'failed';

/**
 * Whether the current server's directory has an ANSWER yet. A caller that must
 * tell "not a member" from "not loaded" (e.g. labelling an id the directory
 * doesn't hold as a former member) asks this rather than the map's size — an
 * empty or failed directory is not the same as one still loading.
 */
export function useUserDirectoryStatus(): UserDirectoryStatus {
  const serverId = useConnectionStore((s) => s.serverId);
  return useUserDirectoryStore((s) => {
    if (serverId && s.byServer.has(serverId)) return 'loaded';
    if (serverId && s.failed.has(serverId)) return 'failed';
    return 'loading';
  });
}
