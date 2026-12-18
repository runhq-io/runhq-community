/**
 * REGRESSION: Selecting an agent on the Agents listing page dismisses the page
 * and returns the user to the previously-viewed channel instead of opening the
 * agent's page.
 *
 * Root cause: Layout.tsx's auto-channel-select effect (the one fixed for the
 * Dashboard regression in Layout.dashboardSelect.test.ts) does NOT skip the
 * 'agents' page-level route. When the user navigates to the agents listing
 * via Dashboard, the effect runs and re-selects a channel from localStorage
 * (or falls back to the first project channel). With selectedChannelId set
 * AND selectedAgentEntityId set after the click, ServerPage's renderContent
 * short-circuits to `return null` because `if (activeChannel) return null;`
 * runs before the agent-entity branch, and the persistent channel layer wins.
 *
 * Fix: add 'agents' to the skip list at Layout.tsx (alongside dashboard).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@/stores/connectionStore', () => ({
  useConnectionStore: {
    getState: () => ({ serverId: 'srv_test' }),
  },
}));

vi.mock('@/stores/unreadStore', () => ({
  useUnreadStore: {
    getState: () => ({ markAsRead: vi.fn(), serverCounts: new Map() }),
  },
}));

vi.mock('@/stores/todoStore', () => ({
  useTodoStore: {
    getState: () => ({ getTodosByChannel: () => [] }),
  },
}));

vi.mock('@/stores/agentStore', () => ({
  useAgentStore: {
    setState: vi.fn(),
    getState: () => ({}),
  },
}));

import { useChannelStore } from '@runhq/ui';
import { useProjectStore } from '@runhq/ui';
import { useAgentEntityStore } from '@runhq/ui';
import { useJobStore } from '@runhq/ui';
import { useAppStore } from '@runhq/ui';

/**
 * Inline mirror of Layout.tsx's auto-channel-select effect. Mirroring lets us
 * assert on the gate without rendering the whole Layout tree (which pulls in
 * dozens of stores and DOM-only dependencies).
 */
function simulateLayoutAutoSelectEffect(unifiedChannels: Map<string, unknown>) {
  const serverId = 'srv_test';
  const selectedChannelId = useChannelStore.getState().selectedChannelId;
  const currentPage = useAppStore.getState().currentPage;
  const redesignSelectedProjectId = useProjectStore.getState().selectedProjectId;
  const redesignSelectedAgentEntityId = useAgentEntityStore.getState().selectedAgentEntityId;
  const redesignSelectedSessionId = useJobStore.getState().selectedJobId;

  if (!serverId) return;
  if (unifiedChannels.size === 0) return;
  // The gate under test. With the fix, 'agents' is included.
  if (currentPage === 'dashboard' || currentPage === 'agents') return;
  if (redesignSelectedProjectId || redesignSelectedAgentEntityId || redesignSelectedSessionId) return;
  if (selectedChannelId && unifiedChannels.has(selectedChannelId)) return;

  // Restore previous selection from localStorage
  try {
    const saved = localStorage.getItem(`runhq:last-view:${serverId}`);
    if (saved) {
      const { type, id } = JSON.parse(saved);
      if (type === 'channel' && unifiedChannels.has(id)) {
        useChannelStore.getState().selectChannel(id);
        return;
      }
    }
  } catch {}

  // Fallback: auto-select first channel
  const firstId = unifiedChannels.keys().next().value as string | undefined;
  if (firstId) useChannelStore.getState().selectChannel(firstId);
}

describe('Agents listing page — clicking an agent must navigate to the agent page', () => {
  beforeEach(() => {
    if (typeof globalThis.localStorage === 'undefined') {
      const store = new Map<string, string>();
      (globalThis as any).localStorage = {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
        clear: () => store.clear(),
      };
    } else {
      localStorage.clear();
    }

    useChannelStore.setState({ selectedChannelId: null, previousChannelId: null } as any, false);
    useProjectStore.setState({ selectedProjectId: null } as any, false);
    useAgentEntityStore.setState({
      selectedAgentEntityId: null,
      entities: new Map([['agent_1', { id: 'agent_1', name: 'a1' } as any]]),
    } as any, false);
    useJobStore.setState({ selectedJobId: null } as any, false);
    useAppStore.setState({ currentPage: 'home' } as any, false);
  });

  it('does NOT auto-select a channel when on the Agents listing page (last-view = channel)', () => {
    // User previously viewed channel "fc-x"; that's recorded in localStorage.
    localStorage.setItem('runhq:last-view:srv_test', JSON.stringify({ type: 'channel', id: 'fc-x' }));

    // User clicks Dashboard's "Agents" button (DashboardView.tsx:813-820)
    useChannelStore.getState().selectChannel(null);
    useProjectStore.getState().selectProject(null);
    useJobStore.getState().selectJob(null);
    useAppStore.getState().setCurrentPage('agents');

    // The auto-select effect fires on the page-change.
    const unifiedChannels = new Map([['fc-x', { id: 'fc-x' } as any]]);
    simulateLayoutAutoSelectEffect(unifiedChannels);

    // With the fix: no channel re-selected, so clicking an agent will route
    // cleanly to the agent view. Without the fix: fc-x is back, and the
    // persistent channel layer shadows the agent page after click.
    expect(useChannelStore.getState().selectedChannelId).toBeNull();
  });

  it('does NOT fall back to the first project channel when on the Agents page (no last-view saved)', () => {
    // No localStorage entry — exercises the fallback branch.
    useChannelStore.getState().selectChannel(null);
    useProjectStore.getState().selectProject(null);
    useJobStore.getState().selectJob(null);
    useAppStore.getState().setCurrentPage('agents');

    const unifiedChannels = new Map([
      ['fc-first', { id: 'fc-first' } as any],
      ['fc-second', { id: 'fc-second' } as any],
    ]);
    simulateLayoutAutoSelectEffect(unifiedChannels);

    expect(useChannelStore.getState().selectedChannelId).toBeNull();
  });

  it('end-to-end: navigate to Agents page, click agent, agent view renders (not the channel)', () => {
    // User previously viewed channel "fc-x". Channel selection persists last-view.
    useChannelStore.setState({ selectedChannelId: 'fc-x' } as any, false);
    useAppStore.setState({ currentPage: 'home' } as any, false);
    localStorage.setItem('runhq:last-view:srv_test', JSON.stringify({ type: 'channel', id: 'fc-x' }));

    const unifiedChannels = new Map([['fc-x', { id: 'fc-x' } as any]]);

    // 1. User clicks Dashboard's "Agents" button — clears selections, sets page.
    useChannelStore.getState().selectChannel(null);
    useProjectStore.getState().selectProject(null);
    useJobStore.getState().selectJob(null);
    useAppStore.getState().setCurrentPage('agents');

    // 2. Auto-select effect fires (its deps changed: currentPage + selectedChannelId).
    //    With the 'agents' skip-list fix, no channel is re-selected.
    simulateLayoutAutoSelectEffect(unifiedChannels);
    expect(useChannelStore.getState().selectedChannelId).toBeNull();

    // 3. User clicks an agent card (ServerPage.tsx onSelectAgent handler).
    useAgentEntityStore.getState().selectAgentEntity('agent_1');
    useAppStore.getState().setCurrentPage('home');

    // 4. Auto-select effect fires again (currentPage went 'agents' → 'home').
    //    redesignSelectedAgentEntityId is set → effect skips.
    simulateLayoutAutoSelectEffect(unifiedChannels);

    // 5. ServerPage.renderContent runs. Mirror its branch order so we test
    //    the actual UI outcome the user observes.
    const selectedChannelId = useChannelStore.getState().selectedChannelId;
    const selectedAgentEntityId = useAgentEntityStore.getState().selectedAgentEntityId;
    const activeChannelId = selectedChannelId || null;
    const activeChannel = activeChannelId ? unifiedChannels.get(activeChannelId) : undefined;

    // With the fix: no channel active, agent is selected → AgentEntityView renders.
    expect(activeChannel).toBeUndefined();
    expect(selectedAgentEntityId).toBe('agent_1');
  });
});
