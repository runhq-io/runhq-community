/**
 * How long opening a workspace took, step by step: `[PERF]` lines in the
 * console, each the time since the server was chosen, ending when the
 * workspace is on screen. One timeline at a time — choosing another server
 * starts a new one, and marks for a server that is no longer being opened
 * (a late answer for the one just left) are dropped.
 */
let open: { serverId: string; startedAt: number } | null = null;

export function startWorkspaceOpen(serverId: string, desktopElapsedMs: number | null = null): void {
  open = { serverId, startedAt: performance.now() - (desktopElapsedMs ?? 0) };
  if (desktopElapsedMs !== null) markWorkspaceOpen(serverId, 'desktop server page mounted');
}

export function markWorkspaceOpen(serverId: string, step: string): void {
  if (open?.serverId !== serverId) return;
  console.log(`%c[PERF] ${step}: ${(performance.now() - open.startedAt).toFixed(0)}ms`, 'color: #f59e0b; font-weight: bold');
}

/** The workspace is on screen: the last mark of this opening. */
export function endWorkspaceOpen(serverId: string): void {
  markWorkspaceOpen(serverId, 'workspace shown');
  if (open?.serverId === serverId) open = null;
}
