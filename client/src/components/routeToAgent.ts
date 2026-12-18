import type { NavigateFunction } from 'react-router-dom';
import {
  useAgentEntityStore,
  useProjectStore,
  useChannelStore,
  useAppStore,
} from '@runhq/ui';
import { buildServerSettingsPath } from '../pages/serverPath';
import type { AgentTabId } from './agent/AgentTabs';

/**
 * Route the user to an agent's page — a freshly-created one, or the one a
 * setting points at ("Edit prompt").
 *
 * The two shells host the agent editor differently, so a single navigation
 * recipe strands one of them:
 *
 *  - **Desktop**: the agent editor lives in Server settings › Agents (agents
 *    are the server's, not a project's — the old Agents project tab is
 *    retired). Selecting the new agent and navigating to that section is all
 *    it takes; `ServerAgentsSection` renders the selected agent's editor in
 *    place of the list. No project needs to be selected, which is what made
 *    the earlier tab-based version strand on a loader for an empty server.
 *    The in-memory `serverSettingsTab` WINS over the URL section when the
 *    settings page mounts, so it is cleared first — otherwise a leftover tab
 *    could override the `?section=agents` being navigated to.
 *
 *  - **Mobile single-selection shell**: `AgentEntityView` renders directly off
 *    the selected agent once project/channel are cleared and the page is 'home'.
 *
 * `tab` opens the editor on that tab (desktop: `?tab=`, which AgentEntityView
 * reads); without it the agent opens on its own home tab.
 */
export function routeToAgent(opts: {
  agentId: string;
  isMobile: boolean;
  serverId: string | null | undefined;
  navigate: NavigateFunction;
  tab?: AgentTabId;
}): void {
  const { agentId, isMobile, serverId, navigate, tab } = opts;

  // Selecting the new agent is what makes both shells swap to its editor view.
  useAgentEntityStore.getState().selectAgentEntity(agentId);

  if (!isMobile) {
    if (serverId) {
      useAppStore.getState().setServerSettingsTab(null);
      const path = buildServerSettingsPath(serverId, 'agents');
      navigate(tab ? `${path}&tab=${tab}` : path);
    }
    return;
  }

  // Mobile: drive the single-selection shell — AgentEntityView renders off the
  // selected agent once project/channel are cleared and the page is 'home'.
  useProjectStore.getState().selectProject(null);
  useChannelStore.getState().selectChannel(null);
  useAppStore.getState().setCurrentPage('home');
}
