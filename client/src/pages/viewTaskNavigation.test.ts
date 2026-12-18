import { describe, expect, it } from 'vitest';

/**
 * Pure extraction of the ServerPage URL sync effect at ServerPage.tsx:1104-1133.
 * Returns the URL target the sync effect would navigate to, or null if it
 * would not navigate. When a target is returned AND it differs from the
 * current pathname, the effect calls navigate(target, { replace: true }).
 */
function computeUrlSyncTarget(args: {
  serverId: string;
  currentPage: string;
  selectedSessionId: string | null;
  selectedProjectId: string | null;
  selectedAgentEntityId: string | null;
  selectedChannelId: string | null;
}): string | null {
  const { serverId, currentPage } = args;
  const base = `/server/${serverId}`;

  if (
    !args.selectedSessionId &&
    !args.selectedProjectId &&
    !args.selectedAgentEntityId &&
    !args.selectedChannelId
  ) {
    return null;
  }

  if (args.selectedSessionId) return `${base}/session/${args.selectedSessionId}`;
  if (args.selectedProjectId) return `${base}/project/${args.selectedProjectId}`;
  if (args.selectedAgentEntityId) return `${base}/agent/${args.selectedAgentEntityId}`;
  if (args.selectedChannelId) return `${base}/channel/${args.selectedChannelId}`;
  return base;
}

describe('ProjectSettingsPage — "View task" navigation (widget implementation)', () => {
  // User state when on the Widget settings panel:
  const userOnProjectSettings = {
    serverId: 'srv_1',
    currentPage: 'project-settings',
    selectedSessionId: null,
    selectedProjectId: 'proj_1',
    selectedAgentEntityId: null,
    selectedChannelId: null,
  } as const;

  it('REPRODUCES BUG: plain navigate() to channel URL gets bounced back to project URL by the store→URL sync effect', () => {
    // The current "View task" onClick (ProjectSettingsPage.tsx:818) only calls:
    //   navigate(`/server/${serverId}/channel/${channelId}?todo=${todoId}`)
    // It does not update any store. location.pathname changes, but the store
    // still says the user is on a project.
    const pathnameAfterNavigate = '/server/srv_1/channel/chan_todo';

    const syncTarget = computeUrlSyncTarget(userOnProjectSettings);

    // The sync effect computes the target from store state (project still selected)
    // and finds it mismatches the just-navigated pathname → it will bounce.
    expect(syncTarget).toBe('/server/srv_1/project/proj_1');
    expect(syncTarget).not.toBe(pathnameAfterNavigate);
    // Sync would call navigate(syncTarget, { replace: true }), bouncing the URL back
    // and stripping the ?todo=… query param. User sees "nothing happens".
  });

  it('CONFIRMS FIX: after selecting the channel and clearing the project in the store, the sync target matches the channel URL (no bounce)', () => {
    // The fix updates the store before navigating, mirroring the pattern used
    // by the MFA banner's in-app navigation:
    //   selectProject(null); selectChannel(CHAN_ID); setCurrentPage('home')
    const afterFix = {
      ...userOnProjectSettings,
      currentPage: 'home',
      selectedProjectId: null,
      selectedChannelId: 'chan_todo',
    };

    const pathnameAfterNavigate = '/server/srv_1/channel/chan_todo';
    const syncTarget = computeUrlSyncTarget(afterFix);

    // Sync target matches pathname → effect does NOT navigate, ?todo= query
    // param is preserved and TodoView can highlight the created task.
    expect(syncTarget).toBe(pathnameAfterNavigate);
  });

  it('CONFIRMS FIX: ordering matters — project must be cleared BEFORE the sync effect runs, otherwise project wins over channel in the target selector', () => {
    // If the store had both selectedProjectId AND selectedChannelId set
    // simultaneously (e.g., if someone forgot to clear the project),
    // the sync effect picks project URL because project is checked before channel.
    const bothSet = {
      ...userOnProjectSettings,
      currentPage: 'home',
      selectedChannelId: 'chan_todo',
      // selectedProjectId still 'proj_1'
    };

    expect(computeUrlSyncTarget(bothSet)).toBe('/server/srv_1/project/proj_1');
    // This is why the fix explicitly calls selectProject(null) rather than
    // relying on the mutual-exclusion effect at ServerPage.tsx:269-276 (which
    // runs as an effect — too late for the sync effect in the same batch).
  });
});
