/**
 * useRailServerSelect — what a click on a server rail square does.
 *
 * Two cases, one handler (a modified click — new tab/window — never reaches
 * it: the square is a real link and the browser handles those itself):
 *
 *  - another server: switch — record the visit and go to `/server/:id`, which
 *    the router resolves to that server's remembered project. In RunHQ
 *    desktop the server has a view of its own, kept loaded after a visit, and
 *    the desktop shows that instead (desktop/serverViews.ts).
 *  - the CONNECTED server, clicked from a hub page (Home): "take me back to my
 *    workspace". A bare `/server/:id` would NOT do here — once connected,
 *    nothing canonicalises it (the store→URL effect sees no store change and
 *    the legacy resolver ignores an empty sub-path), so the URL would just sit
 *    there. This goes through the hub's own leave-home path instead —
 *    `homeNav.onOpenProject` — which enters the project's remembered tab via
 *    its hydrated layout, exactly as clicking the project from the hub does.
 *
 * `ServerRail` itself only swallows a click on the connected server while its
 * workspace IS the view (a re-click that would change nothing); on Home it
 * lets the click through to land here.
 */
import { useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useProjectStore } from '@runhq/ui';
import { pushRecentServer } from '@/lib/recentServers';
import type { ServerHomeNav } from '@/pages/useServerHomeNav';
import { showServerView, usePendingServerView } from '@/desktop/serverViews';

export function useRailServerSelect(opts: {
  connectedServerId: string | undefined;
  homeNav: ServerHomeNav | undefined;
}): (id: string) => void {
  const { connectedServerId, homeNav } = opts;
  const pendingServerId = usePendingServerView();
  const navigate = useNavigate();
  return useCallback((id) => {
    // Back to this server while another loads beneath it: the desktop drops that load.
    if (id === connectedServerId && pendingServerId && showServerView(id)) return;
    if (id === connectedServerId && homeNav) {
      const { selectedProjectId, getProjectList } = useProjectStore.getState();
      const projectId = selectedProjectId ?? getProjectList()[0]?.id;
      if (projectId) {
        homeNav.onOpenProject(projectId);
        return;
      }
    }
    pushRecentServer(id);
    try { localStorage.setItem('last_server_id', id); } catch { /* best-effort */ }
    if (id !== connectedServerId && showServerView(id)) return;
    navigate(`/server/${id}`);
  }, [connectedServerId, homeNav, navigate, pendingServerId]);
}
