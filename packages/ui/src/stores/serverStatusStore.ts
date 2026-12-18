import { create } from 'zustand';
import type { InfoResponse, ServerAiStatus, ServerFeatures } from '@runhq/server-protocol';
import { serverBridge } from '../api/bridge';
import { serverEditionOf, type EditionCapability, type ServerEdition } from '../edition/edition';

export interface SystemUsage {
  cpu: { percent: number; cores: number; processes?: number };
  memory: { totalBytes: number; usedBytes: number; usedPercent: number };
  disk: { totalBytes: number; usedBytes: number; usedPercent: number } | null;
}

/** The shape of a `GET /info` probe, or null when the probe failed. */
export interface ServerInfoProbe extends Partial<Pick<InfoResponse, 'edition' | 'capabilities'>> {
  version?: string;
  release?: string | null;
  features?: ServerFeatures;
  serverAi?: ServerAiStatus;
  projectBaseDir?: string;
}

interface ServerStatusState {
  systemUsage: SystemUsage | null;
  /** The build the server runs (git SHA) — what update detection compares. */
  serverVersion: string | null;
  /** The release that build was made as (`v0.2.57`); null when unknown. */
  serverRelease: string | null;
  serverProvider: string | null;
  isUpdatingServer: boolean;
  /** Server feature flags from GET /info. Default-off until /info resolves. */
  features: ServerFeatures;
  /**
   * What the server's own AI features run on, or why they can't (GET /info
   * `serverAi`); null until /info answers, or from a server that predates it.
   */
  serverAi: ServerAiStatus | null;
  /**
   * The server's edition and what it can do (GET /info `edition` +
   * `capabilities`); null until /info answers. Screens that exist only where
   * the server backs them read it through {@link useServerCapability}.
   */
  edition: ServerEdition | null;
  /** Where the server makes new projects' folders (GET /info `projectBaseDir`); null until /info answers, or from a server that predates it. */
  projectBaseDir: string | null;

  setSystemUsage: (usage: SystemUsage | null) => void;
  /** A build known without its /info (e.g. just updated to): its release is unknown until /info answers. */
  setServerVersion: (version: string | null) => void;
  setServerProvider: (provider: string | null) => void;
  setIsUpdatingServer: (updating: boolean) => void;
  /**
   * Fold a `/info` probe into the store.
   *
   * A **failed** probe (null) says nothing about the server, so it must leave
   * what we already know alone. `getServerInfo()` returns null for every
   * failure it has — no server URL yet, a non-2xx, a dropped connection — and
   * the fetch only re-runs on connect/server change. So writing `{}` on failure
   * did not merely blink a feature off; it removed it until the next reconnect
   * happened to succeed. That is how the Claude Code entry disappeared from a
   * job's "+" menu on a workspace whose server was reporting it enabled.
   *
   * A probe that ARRIVES without a `features` key is different: an older server
   * genuinely has none, and that is information worth believing.
   */
  applyServerInfo: (info: ServerInfoProbe | null) => void;
  /**
   * Ask the connected server's /info again and apply it — after a coder
   * sign-in, or when a route refused with `ai_sign_in_required`, so
   * `serverAi` (and the sign-in row it drives) follows the server's own state.
   */
  recheckServerInfo: () => Promise<void>;
  reset: () => void;
}

export const useServerStatusStore = create<ServerStatusState>((set, get) => ({
  systemUsage: null,
  serverVersion: null,
  serverRelease: null,
  serverProvider: null,
  isUpdatingServer: false,
  features: {},
  serverAi: null,
  edition: null,
  projectBaseDir: null,

  setSystemUsage: (usage) => set({ systemUsage: usage }),
  setServerVersion: (version) =>
    set((state) => (version === state.serverVersion ? {} : { serverVersion: version, serverRelease: null })),
  setServerProvider: (provider) => set({ serverProvider: provider }),
  setIsUpdatingServer: (updating) => set({ isUpdatingServer: updating }),
  applyServerInfo: (info) => {
    if (!info) return;
    set((state) => ({
      serverVersion: info.version ?? state.serverVersion,
      serverRelease: info.version ? (info.release || null) : state.serverRelease,
      features: info.features ?? {},
      serverAi: info.serverAi ?? null,
      edition: serverEditionOf(info),
      projectBaseDir: info.projectBaseDir ?? null,
    }));
  },
  recheckServerInfo: async () => {
    const probe = serverBridge()?.getServerInfo;
    if (!probe) return;
    get().applyServerInfo(await probe().catch(() => null));
  },
  reset: () =>
    set({
      systemUsage: null,
      serverVersion: null,
      serverRelease: null,
      serverProvider: null,
      isUpdatingServer: false,
      features: {},
      serverAi: null,
      edition: null,
      projectBaseDir: null,
    }),
}));

/**
 * Whether the connected server's edition backs `capability` (its `/info`
 * `capabilities`). False until /info answers, and from a server that predates
 * editions — a screen for something the server may not have stays away.
 */
export function useServerCapability(capability: EditionCapability): boolean {
  return useServerStatusStore((s) => s.edition?.capabilities.has(capability) ?? false);
}

/** How the server's version reads to people: its release (v0.2.57), else the build SHA. */
export const selectServerVersionLabel = (s: Pick<ServerStatusState, 'serverVersion' | 'serverRelease'>): string | null =>
  s.serverRelease ?? s.serverVersion;

/**
 * Where the connected server makes projects' folders (GET /info `projectBaseDir`). Servers from before /info
 * reported it (2026-12-17) are all cloud workspaces, whose base is their volume, `/app/data/home`.
 */
export const useProjectBaseDir = (): string => useServerStatusStore((s) => s.projectBaseDir ?? '/app/data/home');
