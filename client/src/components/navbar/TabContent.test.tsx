// @vitest-environment jsdom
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

// Mock every heavy view to a recognizable marker. Each mock matches the real
// module's export shape (named + default where both exist) so the import
// resolves identically.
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
vi.mock('../ProjectWorkspaceView', () => {
  const C = () => <div>PROJECT_WORKSPACE_VIEW</div>;
  return { ProjectWorkspaceView: C, default: C };
});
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
// The preview arm's view. Echo the channel id so the arm can be proven to
// resolve the RIGHT channel, not merely to render something.
vi.mock('../ChannelView', () => {
  const C = ({ channel }: { channel: { id: string } }) => (
    <div data-testid="channel-view" data-channel-id={channel.id}>CHANNEL_VIEW</div>
  );
  return { ChannelView: C, default: C };
});

const PROJECT_ID = 'p1';

function seedProject() {
  useProjectStore.setState({
    projects: new Map([
      [PROJECT_ID, { id: PROJECT_ID, name: 'Proj', startingFolder: '/app/data/home/proj' } as any],
    ]),
  });
}

function seedChannel(type: string, name: string, extra: Record<string, unknown> = {}) {
  useChannelStore.setState({
    channels: new Map([
      ['c1', {
        id: 'c1',
        projectId: PROJECT_ID,
        type,
        name,
        enabledFeatures: [],
        ...extra,
      } as any],
    ]),
  });
}

function seedJob(id: string, projectId: string = PROJECT_ID) {
  useJobStore.setState({
    jobs: new Map([[id, { id, name: 'Job', status: 'idle', channelId: 'jc1', projectId } as any]]),
  });
}

function content(
  selection: PaneSelection,
  overrides: Partial<React.ComponentProps<typeof TabContent>> = {},
) {
  // MemoryRouter: two panes are router-bound, like the real app shell always
  // is — the Todo pane reads `?todo=` (conversation ticket deep links) and the
  // tool library reads `?tool=` (the chat agent's deep link to one card).
  // Without it the library selection below throws "useSearchParams() may be
  // used only in the context of a <Router>".
  return (
    <MemoryRouter>
      <TabContent
        projectId={PROJECT_ID}
        selection={selection}
        onSelectJob={() => {}}
        selectedJobId={null}
        isAdmin={false}
        {...overrides}
      />
    </MemoryRouter>
  );
}

function renderSelection(
  selection: PaneSelection,
  overrides: Partial<React.ComponentProps<typeof TabContent>> = {},
) {
  return render(content(selection, overrides));
}

function renderTab(activeTab: ToolId, overrides: Partial<React.ComponentProps<typeof TabContent>> = {}) {
  return renderSelection({ kind: 'tab', tab: activeTab }, overrides);
}

describe('TabContent', () => {
  beforeEach(() => {
    // jsdom has no matchMedia; the jobs pane's useIsMobile calls it on mount.
    // A desktop viewport — list beside job; the mobile shape has its own suite.
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }));
    useProjectStore.setState({ projects: new Map() });
    useJobStore.setState({ jobs: new Map(), selectedJobId: null });
    useChannelStore.setState({ channels: new Map() });
    useAgentEntityStore.setState({ entities: new Map(), selectedAgentEntityId: null });
    delete (window as unknown as { server?: unknown }).server;
    seedProject();
  });

  it('jobs tab renders the JobsSidebar', () => {
    renderTab('jobs');
    expect(screen.getByText('JOBS_SIDEBAR')).toBeTruthy();
  });

  it('jobs tab with no selected job shows the empty state and no JobView', () => {
    renderTab('jobs', { selectedJobId: null });
    expect(screen.getByText('Select a job')).toBeTruthy();
    expect(screen.queryByText('JOB_VIEW')).toBeNull();
  });

  it('jobs tab with a resolvable selected job renders JobView', () => {
    seedJob('j1');
    renderTab('jobs', { selectedJobId: 'j1' });
    expect(screen.getByText('JOB_VIEW')).toBeTruthy();
    expect(screen.queryByText('Select a job')).toBeNull();
  });

  it('jobs tab does NOT render a selected job from another project', () => {
    seedJob('j1', 'other-project');
    renderTab('jobs', { selectedJobId: 'j1' });
    expect(screen.queryByText('JOB_VIEW')).toBeNull();
    expect(screen.getByText('Select a job')).toBeTruthy();
  });

  it('jobs tab fetches a deep-linked job missing from the store (e.g. archived) and renders it', async () => {
    // Archived jobs are excluded from the sidebar's list fetch, so a cockpit
    // "View job" deep-link points at a job the store never hydrated.
    const archived = { id: 'jx', name: 'Old job', status: 'completed', channelId: 'jc9', projectId: PROJECT_ID };
    const get = vi.fn().mockResolvedValue(archived);
    (window as unknown as { server: unknown }).server = { jobs: { get } };
    renderTab('jobs', { selectedJobId: 'jx' });
    expect(await screen.findByText('JOB_VIEW')).toBeTruthy();
    expect(get).toHaveBeenCalledWith('jx');
  });

  it('jobs tab keeps the empty state (no retry loop) when the deep-linked job does not exist', async () => {
    const get = vi.fn().mockResolvedValue(null);
    (window as unknown as { server: unknown }).server = { jobs: { get } };
    renderTab('jobs', { selectedJobId: 'gone' });
    expect(await screen.findByText('Select a job')).toBeTruthy();
    await vi.waitFor(() => expect(get).toHaveBeenCalledWith('gone'));
    // A settled miss must not refetch on every render.
    expect(get).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('JOB_VIEW')).toBeNull();
  });

  it('todo tab renders TodoView when a todo channel exists', () => {
    seedChannel('todo', 'todo');
    renderTab('todo');
    expect(screen.getByText('TODO_VIEW')).toBeTruthy();
  });

  it('todo tab shows empty state when no todo channel exists', () => {
    renderTab('todo');
    expect(screen.getByText('No ticket list for this project')).toBeTruthy();
    expect(screen.queryByText('TODO_VIEW')).toBeNull();
  });

  it('preview tab renders the project workspace (browser/terminals/folder/repo)', () => {
    renderTab('preview');
    expect(screen.getByText('PROJECT_WORKSPACE_VIEW')).toBeTruthy();
  });

  it('preview tab shows empty state when the project is not found', () => {
    useProjectStore.setState({ projects: new Map() });
    renderTab('preview');
    expect(screen.getByText('Project not found')).toBeTruthy();
  });

  it('files tab renders the files view (no redundant project header) when a files channel exists', () => {
    seedChannel('files', 'files');
    renderTab('files');
    expect(screen.getByText('FILES_VIEW')).toBeTruthy();
    expect(screen.queryByText('PROJECT_HEADER_BAR')).toBeNull();
  });

  it('files tab shows empty state when no files channel exists', () => {
    renderTab('files');
    expect(screen.getByText('No files for this project')).toBeTruthy();
  });

  it('settings tab renders ProjectSettingsPage', async () => {
    renderTab('settings');
    // Loaded when opened (lazyPages): findBy, not getBy.
    expect(await screen.findByText('PROJECT_SETTINGS')).toBeTruthy();
  });

  it('commits tab renders the unified GitView', () => {
    renderTab('commits');
    expect(screen.getByText('GIT_VIEW')).toBeTruthy();
  });

  // Chat rooms are not selections any more: they open in the chat dock beside
  // the tool (see ChatDock), never in place of it. The keep-alive host holds
  // tool panes only.
  it('has no chat arm — a room is the dock\'s, not a pane', () => {
    seedChannel('chat', 'general');
    renderSelection({ kind: 'tab', tab: 'jobs' });
    expect(screen.getByText('JOBS_SIDEBAR')).toBeTruthy();
    expect(screen.queryByTestId('channel-view')).toBeNull();
  });

  // The TOOL LIBRARY is the pane's other selection kind — the page the
  // strip's "+" opens. It is not a tool, so it must not go through the tool
  // registry, and it must survive the round trip like every other pane.
  it('renders the tool library for the library selection, and keeps it mounted behind a tool', () => {
    const { rerender } = renderSelection({ kind: 'library' });
    expect(screen.getByRole('heading', { name: 'Tool library' })).toBeTruthy();

    rerender(content({ kind: 'tab', tab: 'commits' }));
    expect(screen.getByText('GIT_VIEW')).toBeTruthy();
    // Mounted-but-hidden, exactly as a tool pane is.
    expect(screen.getByRole('heading', { name: 'Tool library', hidden: true })).toBeTruthy();
  });
});
