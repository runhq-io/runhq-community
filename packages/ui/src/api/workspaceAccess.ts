/**
 * How requests reach a workspace's host.
 *
 * Out of the box, directly: the URL is the URL. An edition whose hosts sit
 * behind a gate registers what passing it takes at boot — the cloud edition's
 * members-only edge, which wants a short-lived token on every URL
 * (packages/ui/src/ee/edge). The connection (api/serverApi.ts) and everything
 * that builds a URL to the workspace ask this module, never the gate itself,
 * so an edition without one carries none of it.
 */
export interface WorkspaceAccess {
  /** Before connecting to the workspace `serverId` (its cloud id): get what its host requires. Never throws. */
  prepare(serverId: string): Promise<unknown>;
  /** The app is done with `serverId` (left it, or switched away): stop keeping what `prepare` got. */
  forget(serverId: string): void;
  /** `url`, to the workspace's host, carrying what the host requires; any other URL unchanged. */
  authorize(url: string): string;
}

const DIRECT: WorkspaceAccess = {
  prepare: async () => undefined,
  forget: () => {},
  authorize: (url) => url,
};

let current: WorkspaceAccess = DIRECT;

/** The edition's gate, registered once at boot, before the first connect. */
export function registerWorkspaceAccess(access: WorkspaceAccess): void {
  current = access;
}

/** What reaching a workspace host takes in this app. */
export function workspaceAccess(): WorkspaceAccess {
  return current;
}

/** Back to direct access (tests). */
export function resetWorkspaceAccessForTests(): void {
  current = DIRECT;
}
