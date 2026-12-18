/**
 * REGRESSION: Creating a new agent does not redirect to the new agent — the
 * page gets stuck on a loading spinner.
 *
 * Root cause: the create-agent submit handler (Layout.tsx) ran the mobile-only
 * navigation for BOTH shells: selectAgentEntity(id) + selectProject(null) +
 * setCurrentPage('home'). On the desktop navbar-tab shell, the agent editor is
 * hosted INSIDE the Agents tab of a project workspace — ServerPage only renders
 * TabContent when a project is selected. Clearing the project left no project
 * selected and not at server-home, so ServerPage.renderContent fell through to
 * the connect-seed loader (`<Loader2 .../>`) and stayed there forever. This is
 * the same class of bug already fixed for Ctrl+Arrow job nav (Layout.tsx ~951).
 *
 * Fix: routeToAgent() routes per shell — desktop selects the current (or
 * first) project, activates its Agents tab, and pushes the tab URL so the new
 * agent renders in-tab; mobile keeps the single-selection 'home' behavior.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

import {
  useChannelStore,
  useProjectStore,
  useAgentEntityStore,
  useAppStore,
  useTabStore,
  useConnectionStore,
  configurePlatform,
} from '@runhq/ui';
import { routeToAgent } from './routeToAgent';

const SERVER_ID = 'srv_test';

// The redesign selection stores persist a "last view" through the platform
// storage adapter; configure a no-op in-memory one so getState() mutators don't
// throw. configurePlatform is once-only per module registry — guard for re-runs.
try {
  configurePlatform({
    storage: { get: async () => null, set: async () => {}, remove: async () => {} },
    secureStorage: { isSecure: true, get: async () => null, set: async () => {}, remove: async () => {} },
    env: { apiUrl: '', consoleUrl: '', isDev: true },
    navigator: { open: async () => {}, currentUrl: () => '', origin: () => '' },
    timing: { now: () => 0, scheduleFrame: () => ({ cancel: () => {} }) },
  });
} catch {
  /* already configured */
}

function seedAgent(id: string) {
  useAgentEntityStore.setState(
    {
      selectedAgentEntityId: null,
      entities: new Map([[id, { id, name: id, sortOrder: 0 } as any]]),
    } as any,
    false,
  );
}

beforeEach(() => {
  // Connection store provides serverId for last-view persistence inside
  // selectAgentEntity; point it at the test server.
  useConnectionStore.setState({ serverId: SERVER_ID } as any, false);
  useChannelStore.setState({ selectedChannelId: null, previousChannelId: null } as any, false);
  useProjectStore.setState(
    {
      selectedProjectId: null,
      projects: new Map([
        ['proj_1', { id: 'proj_1', name: 'p1', sortOrder: 0 } as any],
        ['proj_2', { id: 'proj_2', name: 'p2', sortOrder: 1 } as any],
      ]),
    } as any,
    false,
  );
  useAppStore.setState({ currentPage: 'home' } as any, false);
  // Reset tab layouts so selectTab is observable from a known baseline.
  useTabStore.setState({ layouts: {} } as any, false);
  seedAgent('agent_new');
});

describe('routeToAgent — desktop', () => {
  it('selects the agent and opens Server settings › Agents, leaving the project alone', () => {
    useProjectStore.getState().selectProject('proj_2');
    useAppStore.getState().setServerSettingsTab('general');
    const navigate = vi.fn();

    routeToAgent({ agentId: 'agent_new', isMobile: false, serverId: SERVER_ID, navigate });

    // The new agent is selected so the Agents section swaps to its editor view.
    expect(useAgentEntityStore.getState().selectedAgentEntityId).toBe('agent_new');
    // Agents are the server's — the current project is neither needed nor touched.
    expect(useProjectStore.getState().selectedProjectId).toBe('proj_2');
    expect(navigate).toHaveBeenCalledWith(`/server/${SERVER_ID}/settings?section=agents`);
    // The in-memory settings tab would win over the URL on mount — it is cleared.
    expect(useAppStore.getState().serverSettingsTab).toBeNull();
    expect(useAppStore.getState().currentPage).toBe('home'); // unchanged, not re-set by us
  });

  it('needs no project at all — an empty server lands on the Agents section too', () => {
    useProjectStore.setState({ selectedProjectId: null, projects: new Map() } as any, false);
    const navigate = vi.fn();

    routeToAgent({ agentId: 'agent_new', isMobile: false, serverId: SERVER_ID, navigate });

    expect(useAgentEntityStore.getState().selectedAgentEntityId).toBe('agent_new');
    expect(navigate).toHaveBeenCalledWith(`/server/${SERVER_ID}/settings?section=agents`);
  });

  it('opens the editor on the tab asked for', () => {
    const navigate = vi.fn();

    routeToAgent({ agentId: 'agent_new', isMobile: false, serverId: SERVER_ID, navigate, tab: 'prompt' });

    expect(useAgentEntityStore.getState().selectedAgentEntityId).toBe('agent_new');
    expect(navigate).toHaveBeenCalledWith(`/server/${SERVER_ID}/settings?section=agents&tab=prompt`);
  });
});

describe('routeToAgent — mobile single-selection shell', () => {
  it('selects the agent and clears project/channel + page=home so AgentEntityView renders directly', () => {
    useProjectStore.getState().selectProject('proj_2');
    useChannelStore.getState().selectChannel('chan_x');
    useAppStore.getState().setCurrentPage('agents');
    const navigate = vi.fn();

    routeToAgent({ agentId: 'agent_new', isMobile: true, serverId: SERVER_ID, navigate });

    expect(useAgentEntityStore.getState().selectedAgentEntityId).toBe('agent_new');
    expect(useProjectStore.getState().selectedProjectId).toBeNull();
    expect(useChannelStore.getState().selectedChannelId).toBeNull();
    expect(useAppStore.getState().currentPage).toBe('home');
    // Mobile routing is driven by store selection, not navigate().
    expect(navigate).not.toHaveBeenCalled();
  });
});
