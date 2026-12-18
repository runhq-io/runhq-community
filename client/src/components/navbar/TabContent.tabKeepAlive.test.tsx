// @vitest-environment jsdom
/**
 * Per-tab keep-alive: once ANY tab has been visited, its pane must stay MOUNTED
 * — merely hidden via display:none — while other tabs are active, and returning
 * must NOT remount it. Unmounting throws away in-tab session state the user
 * cares about: the Files tree's open folder and scroll, a job's terminal
 * scrollback (xterm), list scroll, and unsaved form state. This generalizes the
 * preview-only keep-alive (TabContent.previewKeepAlive.test.tsx) to every tab.
 *
 * We mount-count the Files and Jobs panes (the two surfaces the user explicitly
 * called out) to prove a tab switch + return never remounts them.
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
import type { PaneSelection, ToolId } from '@runhq/ui';
import { TabContent } from './TabContent';

const counters = vi.hoisted(() => ({ filesMounts: 0, jobMounts: 0, chatMounts: 0 }));

// Mount-counting mocks — count real React mounts so a remount (unmount + mount)
// is distinguishable from a re-render or a display toggle.
vi.mock('../FilesChannelView', async () => {
  const { useEffect } = await import('react');
  const C = () => {
    useEffect(() => {
      counters.filesMounts += 1;
    }, []);
    return <div>FILES_VIEW</div>;
  };
  return { FilesChannelView: C, default: C };
});
vi.mock('../JobView', async () => {
  const { useEffect } = await import('react');
  const C = () => {
    useEffect(() => {
      counters.jobMounts += 1;
    }, []);
    return <div>JOB_VIEW</div>;
  };
  return { JobView: C, default: C };
});

// Remaining heavy views — simple markers (same shapes as TabContent.test.tsx).
vi.mock('../TodoView', () => {
  const C = () => <div>TODO_VIEW</div>;
  return { TodoView: C, default: C };
});
vi.mock('../ProjectWorkspaceView', () => {
  const C = () => <div>PROJECT_WORKSPACE_VIEW</div>;
  return { ProjectWorkspaceView: C, default: C };
});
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
// Mount-counting channel view — proves no chat pane is ever mounted here
// (rooms live in the chat dock), while the preview arm still renders it.
vi.mock('../ChannelView', async () => {
  const { useEffect } = await import('react');
  const C = ({ channel }: { channel: { id: string } }) => {
    useEffect(() => {
      counters.chatMounts += 1;
    }, []);
    return <div data-testid="channel-view" data-channel-id={channel.id}>CHANNEL_VIEW</div>;
  };
  return { ChannelView: C, default: C };
});

const PROJECT_ID = 'p1';

function seed() {
  useProjectStore.setState({
    projects: new Map([
      [PROJECT_ID, { id: PROJECT_ID, name: 'Proj', startingFolder: '/app/data/home/proj' } as any],
      ['p2', { id: 'p2', name: 'Proj 2', startingFolder: '/app/data/home/proj2' } as any],
    ]),
  });
  // A files channel (so the files tab renders FilesChannelView, not the empty
  // state) and a selected job that belongs to this project (so the jobs tab
  // renders JobView).
  useChannelStore.setState({
    channels: new Map([
      ['cf', { id: 'cf', projectId: PROJECT_ID, type: 'files', name: 'files', enabledFeatures: [] } as any],
      ['cc', { id: 'cc', projectId: PROJECT_ID, type: 'chat', name: 'general', enabledFeatures: [] } as any],
    ]),
  });
  useJobStore.setState({
    jobs: new Map([['j1', { id: 'j1', name: 'Job', status: 'idle', channelId: 'jc1', projectId: PROJECT_ID } as any]]),
    selectedJobId: 'j1',
  });
}

function paneContent(
  selection: PaneSelection,
  overrides: Partial<React.ComponentProps<typeof TabContent>> = {},
) {
  return (
    <MemoryRouter>
      <TabContent
        projectId={PROJECT_ID}
        selection={selection}
        onSelectJob={() => {}}
        selectedJobId="j1"
        isAdmin={false}
        {...overrides}
      />
    </MemoryRouter>
  );
}

function tabContent(
  activeTab: ToolId,
  overrides: Partial<React.ComponentProps<typeof TabContent>> = {},
) {
  return paneContent({ kind: 'tab', tab: activeTab }, overrides);
}

/** Walk ancestors looking for a display:none — i.e. the pane is hidden. */
function isHidden(el: HTMLElement | null): boolean {
  for (let n = el; n; n = n.parentElement) {
    if (n.style?.display === 'none') return true;
  }
  return false;
}

describe('TabContent per-tab keep-alive', () => {
  beforeEach(() => {
    // jsdom has no matchMedia; the jobs pane's useIsMobile calls it on mount.
    // Desktop viewport.
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false, media: query, onchange: null,
      addEventListener: () => {}, removeEventListener: () => {},
      addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
    }));
    counters.filesMounts = 0;
    counters.jobMounts = 0;
    counters.chatMounts = 0;
    useProjectStore.setState({ projects: new Map() });
    useJobStore.setState({ jobs: new Map(), selectedJobId: null });
    useChannelStore.setState({ channels: new Map() });
    useAgentEntityStore.setState({ entities: new Map(), selectedAgentEntityId: null });
    seed();
  });

  it('keeps the Files pane mounted while another tab is active and never remounts on return', () => {
    const { rerender } = render(tabContent('files'));
    expect(screen.getByText('FILES_VIEW')).toBeTruthy();
    expect(counters.filesMounts).toBe(1);

    // Switch to Jobs — Files must stay in the DOM (hidden), not unmount.
    rerender(tabContent('jobs'));
    expect(screen.getByText('JOB_VIEW')).toBeTruthy();
    const files = screen.getByText('FILES_VIEW');
    expect(files).toBeTruthy();
    expect(isHidden(files)).toBe(true);
    expect(counters.filesMounts).toBe(1);

    // Return — same instance, no remount (a remount would reset the folder/scroll).
    rerender(tabContent('files'));
    expect(isHidden(screen.getByText('FILES_VIEW'))).toBe(false);
    expect(counters.filesMounts).toBe(1);
  });

  it('keeps the Jobs pane (terminal/chat scroll) mounted across a round-trip', () => {
    const { rerender } = render(tabContent('jobs'));
    expect(counters.jobMounts).toBe(1);
    rerender(tabContent('files'));
    rerender(tabContent('jobs'));
    expect(screen.getByText('JOB_VIEW')).toBeTruthy();
    expect(counters.jobMounts).toBe(1);
  });

  it('does not pre-mount a tab before it has been visited', () => {
    render(tabContent('jobs'));
    // Files was never the active tab → its pane must not exist yet.
    expect(screen.queryByText('FILES_VIEW')).toBeNull();
    expect(counters.filesMounts).toBe(0);
  });

  it('drops all kept-alive panes when the project changes', () => {
    const { rerender } = render(tabContent('files'));
    rerender(tabContent('jobs'));
    expect(screen.getByText('FILES_VIEW')).toBeTruthy();
    // New project on a different tab: the old project's panes must not linger.
    rerender(tabContent('jobs', { projectId: 'p2' }));
    expect(screen.queryByText('FILES_VIEW')).toBeNull();
  });

  it('remounts the pane when the project changes with the SAME active tab (no instance reuse)', () => {
    // Give p2 its own files channel so the files pane renders for both projects.
    useChannelStore.setState({
      channels: new Map([
        ['cf', { id: 'cf', projectId: PROJECT_ID, type: 'files', name: 'files', enabledFeatures: [] } as any],
        ['cf2', { id: 'cf2', projectId: 'p2', type: 'files', name: 'files', enabledFeatures: [] } as any],
      ]),
    });
    const { rerender } = render(tabContent('files'));
    expect(counters.filesMounts).toBe(1);
    // Same active tab, different project: React must get a FRESH pane instance.
    // Reconciling p1's pane in place (same key/type/position) would carry its
    // component state — lists, selections, in-flight fetch results — into p2's
    // shell, exactly what the keep-alive comment promises never happens.
    rerender(tabContent('files', { projectId: 'p2' }));
    expect(screen.getByText('FILES_VIEW')).toBeTruthy();
    expect(counters.filesMounts).toBe(2);
  });

  // Chat rooms are not selections: the dock shows them beside the tool, so
  // the keep-alive host never holds a chat pane.
  it('never mounts a chat pane — rooms live in the chat dock', () => {
    const { rerender } = render(tabContent('files'));
    expect(screen.queryByTestId('channel-view')).toBeNull();
    rerender(tabContent('jobs'));
    expect(screen.queryByTestId('channel-view')).toBeNull();
    expect(counters.chatMounts).toBe(0);
  });
});
