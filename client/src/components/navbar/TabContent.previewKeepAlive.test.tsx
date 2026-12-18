// @vitest-environment jsdom
/**
 * Preview keep-alive: once the Preview tab has been visited, its workspace
 * (browser iframes / terminal sessions) must stay MOUNTED — merely hidden —
 * while other tabs are active, and returning must NOT remount it. Unmounting
 * destroys the iframe and the user's in-preview session (a running game, a
 * logged-in app) is lost. Mirrors ServerPage's persistent channel layer and
 * WorkspaceTabs' own mounted-but-hidden panes.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import {
  useProjectStore,
  useJobStore,
  useChannelStore,
  useAgentEntityStore,
} from '@runhq/ui';
import type { ToolId } from '@runhq/ui';
import { TabContent } from './TabContent';

const counters = vi.hoisted(() => ({ workspaceMounts: 0 }));

// Mount-counting workspace mock — counts real React mounts so a remount
// (unmount + mount) is distinguishable from a simple re-render.
vi.mock('../ProjectWorkspaceView', async () => {
  const { useEffect } = await import('react');
  const C = () => {
    useEffect(() => {
      counters.workspaceMounts += 1;
    }, []);
    return <div>PROJECT_WORKSPACE_VIEW</div>;
  };
  return { ProjectWorkspaceView: C, default: C };
});

// Remaining heavy views — same markers as TabContent.test.tsx.
vi.mock('../JobView', () => {
  const C = () => <div>JOB_VIEW</div>;
  return { JobView: C, default: C };
});
vi.mock('../TodoView', () => {
  const C = () => <div>TODO_VIEW</div>;
  return { TodoView: C, default: C };
});
vi.mock('../FilesChannelView', () => ({
  FilesChannelView: () => <div>FILES_VIEW</div>,
}));
vi.mock('../AgentsPage', () => ({
  AgentsPage: () => <div>AGENTS_PAGE</div>,
}));
vi.mock('../agent/AgentEntityView', () => ({
  AgentEntityView: () => <div>AGENT_ENTITY_VIEW</div>,
}));
vi.mock('../../pages/ProjectSettingsPage', () => ({
  ProjectSettingsPage: () => <div>PROJECT_SETTINGS</div>,
}));
vi.mock('./JobsSidebar', () => ({
  JobsSidebar: () => <div>JOBS_SIDEBAR</div>,
  default: () => <div>JOBS_SIDEBAR</div>,
}));
vi.mock('./GitView', () => {
  const C = () => <div>GIT_VIEW</div>;
  return { GitView: C, default: C };
});
vi.mock('../ChannelView', () => {
  const C = ({ channel }: { channel: { id: string } }) => (
    <div data-testid="channel-view" data-channel-id={channel.id}>CHANNEL_VIEW</div>
  );
  return { ChannelView: C, default: C };
});

const PROJECT_ID = 'p1';

function seedProjects() {
  useProjectStore.setState({
    projects: new Map([
      [PROJECT_ID, { id: PROJECT_ID, name: 'Proj', startingFolder: '/app/data/home/proj' } as any],
      ['p2', { id: 'p2', name: 'Proj 2', startingFolder: '/app/data/home/proj2' } as any],
    ]),
  });
}

function tabContent(
  activeTab: ToolId,
  overrides: Partial<React.ComponentProps<typeof TabContent>> = {},
) {
  return (
    <MemoryRouter>
      <TabContent
        projectId={PROJECT_ID}
        selection={{ kind: 'tab', tab: activeTab }}
        onSelectJob={() => {}}
        selectedJobId={null}
        isAdmin={false}
        {...overrides}
      />
    </MemoryRouter>
  );
}

describe('TabContent preview keep-alive', () => {
  beforeEach(() => {
    // jsdom has no matchMedia; the jobs pane's useIsMobile calls it on mount.
    // Desktop viewport.
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false, media: query, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
    }));
    counters.workspaceMounts = 0;
    useProjectStore.setState({ projects: new Map() });
    useJobStore.setState({ jobs: new Map(), selectedJobId: null });
    useChannelStore.setState({ channels: new Map() });
    useAgentEntityStore.setState({ entities: new Map(), selectedAgentEntityId: null });
    seedProjects();
  });

  it('keeps the workspace mounted while another tab is active and does not remount on return', () => {
    const { rerender } = render(tabContent('preview'));
    expect(screen.getByText('PROJECT_WORKSPACE_VIEW')).toBeTruthy();
    expect(counters.workspaceMounts).toBe(1);

    // Navigate away — the workspace must remain in the DOM (hidden), not unmount.
    rerender(tabContent('jobs'));
    expect(screen.getByText('JOBS_SIDEBAR')).toBeTruthy();
    expect(screen.getByText('PROJECT_WORKSPACE_VIEW')).toBeTruthy();
    expect(counters.workspaceMounts).toBe(1);

    // Return — same instance, no remount (a remount reloads the iframe).
    rerender(tabContent('preview'));
    expect(screen.getByText('PROJECT_WORKSPACE_VIEW')).toBeTruthy();
    expect(counters.workspaceMounts).toBe(1);
  });

  it('hides (not just keeps) the workspace while another tab is active', () => {
    const { rerender } = render(tabContent('preview'));
    rerender(tabContent('jobs'));
    const marker = screen.getByText('PROJECT_WORKSPACE_VIEW');
    // Some ancestor must be display:none while the jobs tab is active…
    const hidden = (el: HTMLElement | null): boolean => {
      for (let n = el; n; n = n.parentElement) {
        if (n.style?.display === 'none') return true;
      }
      return false;
    };
    expect(hidden(marker)).toBe(true);
    // …and visible again once Preview is re-activated.
    rerender(tabContent('preview'));
    expect(hidden(screen.getByText('PROJECT_WORKSPACE_VIEW'))).toBe(false);
  });

  it('does not pre-mount the workspace before the Preview tab is first visited', () => {
    render(tabContent('jobs'));
    expect(screen.queryByText('PROJECT_WORKSPACE_VIEW')).toBeNull();
    expect(counters.workspaceMounts).toBe(0);
  });

  it('drops the kept-alive workspace when the project changes', () => {
    const { rerender } = render(tabContent('preview'));
    rerender(tabContent('jobs'));
    expect(screen.getByText('PROJECT_WORKSPACE_VIEW')).toBeTruthy();
    // Another project, still on a non-preview tab: the old project's preview
    // must not linger hidden in the new project's shell.
    rerender(tabContent('jobs', { projectId: 'p2' }));
    expect(screen.queryByText('PROJECT_WORKSPACE_VIEW')).toBeNull();
  });
});
