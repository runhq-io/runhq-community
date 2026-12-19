// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { Project } from '@runhq/server-protocol';
import type { Channel, Job, Todo } from '@runhq/server-protocol';
import {
  useProjectStore,
  useConnectionStore,
  useJobStore,
  useChannelStore,
  useAgentEntityStore,
  useServerStatusStore,
  useTodoStore,
  useAppStore,
  useTabStore,
  type ProjectPaneLayout,
  type ToolId,
} from '@runhq/ui';
import { OFFERED_TOOL_IDS, dashboardCardsFor, enabledTools } from '@runhq/ui';
import { IS_COMMUNITY } from '@runhq/ui/edition/edition';
import { DashboardView } from './DashboardView';
import type { ServerDashboard, ServerDashboardBusiness } from '@/api/serverDashboardApi';

// The performance layer (traffic + revenue per project) comes from the cloud
// BE; stub the module and answer per test.
const fetchServerDashboard = vi.fn<(serverId: string) => Promise<ServerDashboard>>();
vi.mock('@/api/serverDashboardApi', () => ({
  fetchServerDashboard: (serverId: string) => fetchServerDashboard(serverId),
}));

// Each project's cards come from THAT project's pane layout, and a layout
// hydrates lazily on select — so this page bulk-loads every one of them on
// mount. Stub the loader: the tab store is set directly here, and a real load
// would fill it from a workspace server these tests are not connected to.
const hydrateAllTabLayouts = vi.fn().mockResolvedValue(undefined);
vi.mock('../stores/tabLayoutSync', () => ({
  hydrateAllTabLayouts: () => hydrateAllTabLayouts(),
  hydrateTabLayout: vi.fn().mockResolvedValue(undefined),
  registerTabLayoutSaver: vi.fn(),
}));

// No i18n instance in tests — resolve the DeleteProjectModal's keys to English.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (k: string, arg?: unknown) => {
      if (typeof arg === 'string') return arg;
      if (k === 'deleteProject') return 'Delete Project';
      if (k === 'deleteConfirmation') return `Delete "${(arg as { name: string })?.name}"?`;
      if (k === 'cancel') return 'Cancel';
      if (k === 'close') return 'Close';
      if (k === 'deleting') return 'Deleting...';
      return k;
    },
  }),
  Trans: ({ values }: { values?: { name?: string } }) => (
    <span>To confirm, type {values?.name} below:</span>
  ),
}));

// The dashboard renders a canvas-based aquarium backdrop, a mini activity chart,
// agent sprites and a system-usage panel — none of which are relevant to the
// project-delete behavior under test and none of which mount cleanly in jsdom.
// Stub them out so we can mount the real DashboardView logic.
vi.mock('./ProjectActivityScene', () => ({ AnimatedProject: () => null }));
vi.mock('./dashboard/MiniActivityChart', () => ({ MiniActivityChart: () => null }));
vi.mock('./AgentSprite', () => ({ AgentSprite: () => null }));
vi.mock('./sidebar/SystemUsagePanel', () => ({ SystemUsagePanel: () => null }));

function makeProject(id: string, name: string): Project {
  return {
    id,
    serverId: 's1',
    name,
    sortOrder: 0,
    createdAt: 0,
    updatedAt: 0,
  } as Project;
}

/**
 * A project's persisted pane layout — the only thing that decides which cards
 * its dashboard card shows (`stripTabs`) and in what order (`dashboardCards`).
 * A project with no layout here has never been arranged, which the catalog
 * reads as the default strip — which leaves the CRM in the library.
 */
function layout(stripTabs: ToolId[], dashboardCards?: string[]): ProjectPaneLayout {
  return {
    selection: { kind: 'tab', tab: 'overview' },
    stripTabs,
    stripArranged: true,
    ...(dashboardCards ? { dashboardCards } : {}),
  };
}

/** Every card title the `server` surface can draw, longest-first where one contains another. */
const CARD_TITLES = [
  'Revenue', 'MRR', 'Active users', 'Users', 'Traffic', 'Open requests',
  'Open tickets', 'Awaiting review', 'Active jobs',
];

/** The cards a project's card grid drew, in the order it drew them. */
function cardsOf(projectName: string): string[] {
  const grid = screen.getByLabelText(`${projectName} dashboard cards`);
  return Array.from(grid.children).map(
    (cell) => CARD_TITLES.find((t) => cell.textContent?.includes(t)) ?? cell.textContent ?? '',
  );
}

let deleteSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  deleteSpy = vi.fn().mockResolvedValue(undefined);
  // Real stores with a known, minimal dataset; deleteProject swapped for a spy.
  useProjectStore.setState({
    projects: new Map([
      ['a', makeProject('a', 'Alpha')],
      ['b', makeProject('b', 'Bravo')],
    ]),
    selectedProjectId: 'a',
    projectVisits: {},
    deleteProject: deleteSpy as unknown as (id: string, confirmName: string) => Promise<void>,
  });
  useJobStore.setState({ jobs: new Map(), selectedJobId: null });
  useChannelStore.setState({ channels: new Map() });
  useTodoStore.setState({ todos: new Map() });
  useAgentEntityStore.setState({ entities: new Map() });
  // No project has been arranged unless a test says so: the store is global
  // and a leaked layout would silently decide another test's cards.
  useTabStore.setState({ layouts: {} });
  hydrateAllTabLayouts.mockClear();
  useServerStatusStore.setState({ systemUsage: null, serverVersion: null, serverProvider: null });
  useConnectionStore.setState({ serverId: 's1', serverName: 'Initech Main' });
  fetchServerDashboard.mockReset().mockResolvedValue({
    from: '2026-09-14', to: '2026-09-16', days: ['2026-09-14', '2026-09-15', '2026-09-16'],
    projects: [], sdk: [], totals: { visits: 0, revenue: [] },
  });

  // Activity-log aggregate fetch — return an empty result.
  (window as unknown as { server: unknown }).server = {
    activityLog: { memberActivity: vi.fn().mockResolvedValue({ buckets: [] }) },
  };
});

describe('DashboardView as the Server Dashboard', () => {
  beforeEach(() => useConnectionStore.setState({ isOwner: true, myPermissions: null }));

  it('names itself Server Dashboard, for the server, and is a destination — no close control', () => {
    render(<MemoryRouter><DashboardView /></MemoryRouter>);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Server Dashboard');
    expect(screen.getByText(/Every project on Initech Main/)).toBeTruthy();
    expect(screen.queryByLabelText('Close dashboard')).toBeNull();
  });

  it('offers ONE "New project" entry point, on the prompt-first path', () => {
    const modes: Array<string | undefined> = [];
    const onCreate = (e: Event) => modes.push((e as CustomEvent<{ mode?: string }>).detail?.mode);
    window.addEventListener('runhq:create-project', onCreate);
    try {
      render(<MemoryRouter><DashboardView /></MemoryRouter>);
      const buttons = screen.getAllByRole('button', { name: 'newProject' });
      expect(buttons).toHaveLength(1);
      fireEvent.click(buttons[0]);
      expect(modes).toEqual(['build']);
      expect(screen.queryByText('buildSomethingNew')).toBeNull();
    } finally {
      window.removeEventListener('runhq:create-project', onCreate);
    }
  });

  it('shows each project card’s live counts from the stores: open tasks, active jobs, awaiting review', () => {
    const todoChannel = { id: 'ch-todo', name: 'todo', type: 'todo', projectId: 'a', sortOrder: 0 } as unknown as Channel;
    useChannelStore.setState({ channels: new Map([['ch-todo', todoChannel]]) });
    const todo = (id: string, status: string, gitBranch: string | null = null): Todo =>
      ({ id, channelId: 'ch-todo', title: id, status, gitBranch, createdAt: 1, isArchived: false, isDeleted: false } as unknown as Todo);
    useTodoStore.setState({ todos: new Map([
      ['t1', todo('t1', 'pending')],
      ['t2', todo('t2', 'in_progress')],
      ['t3', todo('t3', 'done', 'ticket-t3')],       // in review
      ['t4', todo('t4', 'reviewed', 'ticket-t4')],   // in review
      ['t5', todo('t5', 'deployed:prod')],
      ['t6', todo('t6', 'done')],       // finished without a branch: nothing to review
    ]) });
    const job = (id: string, status: string): Job =>
      ({ id, projectId: 'a', agentId: 'ag', status, createdAt: 1, updatedAt: 1 } as unknown as Job);
    useJobStore.setState({ jobs: new Map([
      ['j1', job('j1', 'working')],
      ['j2', job('j2', 'needs_help')],
      ['j3', job('j3', 'completed')],
    ]) });
    render(<MemoryRouter><DashboardView /></MemoryRouter>);
    const alpha = within(screen.getByTestId('project-card-a'));
    expect(alpha.getByText('Open tickets').parentElement!.parentElement!.textContent).toContain('5');
    expect(alpha.getByText('Active jobs').parentElement!.parentElement!.textContent).toContain('2');
    expect(alpha.getByText('Awaiting review').parentElement!.parentElement!.textContent).toContain('2');
    const bravo = within(screen.getByTestId('project-card-b'));
    expect(bravo.getByText('Open tickets').parentElement!.parentElement!.textContent).toContain('0');
  });

  const business = (projectId: string, over: Partial<ServerDashboardBusiness> = {}): ServerDashboardBusiness => ({
    projectId,
    revenue: [{ currency: 'USD', amount: 120.5 }],
    previousRevenue: [{ currency: 'USD', amount: 100 }],
    subscriptions: [{ currency: 'USD', mrr: 900, mrrAtStart: 800, active: 12, activeAtStart: 10 }],
    users: { total: 340, newInWindow: 25, newInPreviousWindow: 20, activeInWindow: 88, accounts: 12 },
    requests: { open: 4, newInWindow: 2 },
    previousVisits: 1000,
    ...over,
  });
  const answer = (): ServerDashboard => ({
    from: '2026-09-14', to: '2026-09-16', days: ['2026-09-14', '2026-09-15', '2026-09-16'],
    projects: [{ projectId: 'a', visits: 1284, visitsByDay: [400, 384, 500], revenue: [{ currency: 'USD', amount: 120.5 }] }],
    sdk: [],
    business: [business('a'), business('b', { subscriptions: null, previousVisits: null, revenue: [], previousRevenue: [] })],
    totals: {
      visits: 1284,
      revenue: [{ currency: 'USD', amount: 120.5 }],
      business: {
        revenue: [{ currency: 'USD', amount: 120.5 }],
        previousRevenue: [{ currency: 'USD', amount: 100 }],
        subscriptions: [{ currency: 'USD', mrr: 900, mrrAtStart: 800, active: 12, activeAtStart: 10 }],
        users: { total: 680, newInWindow: 50, newInPreviousWindow: 40, activeInWindow: 176, accounts: 24 },
        requests: { open: 8, newInWindow: 4 },
        previousVisits: 1000,
      },
    },
  });

  // A layout is fetched on select, one project at a time, and this page draws
  // a card for every project before anything has been selected — so without
  // the bulk read every card would show the default tools instead of the
  // user's own.
  it('asks for every project’s pane layout on mount, not just the selected one’s', () => {
    render(<MemoryRouter><DashboardView /></MemoryRouter>);
    expect(hydrateAllTabLayouts).toHaveBeenCalled();
  });

  it('gives each project the cards ITS OWN enabled tools declare, not the page’s', async () => {
    fetchServerDashboard.mockResolvedValue(answer());
    // Same page, same aggregate, two different strips: only Alpha has Jobs,
    // only Bravo has Tickets.
    useTabStore.setState({ layouts: {
      a: layout(['deploy', 'jobs']),
      b: layout(['todo', 'deploy']),
    } });
    render(<MemoryRouter><DashboardView /></MemoryRouter>);

    const bravo = within(screen.getByTestId('project-card-b'));
    const alpha = within(screen.getByTestId('project-card-a'));
    await waitFor(() => expect(bravo.getByText('Open tickets')).toBeTruthy());
    expect(alpha.queryByText('Open tickets')).toBeNull();
    // Not an empty card: Alpha's own tools still speak, and Jobs — which
    // Bravo switched off — is the difference read the other way round.
    expect(alpha.getByText('Active jobs')).toBeTruthy();
    expect(bravo.queryByText('Active jobs')).toBeNull();
  });


  // The card and the Overview behind it are the same cards from the same
  // saved list, so they can never disagree about where a figure sits.
  it('draws a project’s cards in the order that project’s owner arranged, not the catalog’s', () => {
    useTabStore.setState({ layouts: {
      a: layout(['todo', 'jobs'], ['jobs:active', 'todo:review', 'todo:open']),
      b: layout(['todo', 'jobs']),
    } });
    render(<MemoryRouter><DashboardView /></MemoryRouter>);
    expect(cardsOf('Alpha')).toEqual(['Active jobs', 'Awaiting review', 'Open tickets']);
    // Bravo has arranged nothing, so it keeps the catalog's weight order —
    // an order is one project's, never the page's.
    expect(cardsOf('Bravo')).toEqual(['Open tickets', 'Awaiting review', 'Active jobs']);
  });

  it('draws no panel-sized card here — a project card is three columns wide, which a panel would fill', () => {
    // Every tool on the strip, so any panel that reached this surface would show.
    useTabStore.setState({ layouts: { a: layout(['todo', 'jobs', 'deploy', 'evolve', 'revenue', 'users', 'marketing']) } });
    render(<MemoryRouter><DashboardView /></MemoryRouter>);
    const grid = screen.getByLabelText('Alpha dashboard cards');
    // Every card the `server` surface declares is on screen — asked of the
    // catalog rather than counted here, so this stays true as tools add cards.
    expect(grid.children.length).toBe(dashboardCardsFor('server', enabledTools(['todo', 'jobs', 'deploy', 'evolve', 'revenue', 'users', 'marketing'])).length);
    // No cell fills the card's full width. `col-span-2` is allowed — Traffic
    // is `wide` because a sparkline squeezed into a third of a card used to
    // overflow its column and paint over the figures beside it.
    expect(Array.from(grid.children).every((cell) => !cell.className.includes('col-span-3'))).toBe(true);
    // The two panels the `project` surface declares, by the words only they say.
    const alpha = within(grid);
    expect(alpha.queryByText('Needs your help')).toBeNull();
    expect(alpha.queryByText('Nothing is waiting for a merge decision.')).toBeNull();
  });

  // Business figures are the cloud's (DashboardView.cloud.test.tsx): Community
  // reads none and draws none.
  it.runIf(IS_COMMUNITY)('reads no business figures and draws no business strip, tile or error', async () => {
    useTabStore.setState({ layouts: { a: layout([...OFFERED_TOOL_IDS]), b: layout([...OFFERED_TOOL_IDS]) } });
    render(<MemoryRouter><DashboardView /></MemoryRouter>);
    await waitFor(() => expect(screen.getByTestId('project-card-a')).toBeTruthy());
    expect(fetchServerDashboard).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: 'Server business' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    for (const key of ['users', 'activeUsers', 'requests', 'traffic', 'revenue', 'mrr']) {
      expect(within(screen.getByTestId('project-card-a')).queryByTestId(`business-${key}`)).toBeNull();
    }
  });

  // The picker moved onto the Todo card with the rest of the tile, and this is
  // the surface that gives it a reason to exist: a card can open a board
  // directly, so a project with several has to be asked which one.
});

describe('DashboardView project deletion', () => {
  it('shows a delete control on each project tile for an admin and requires the typed name', async () => {
    useConnectionStore.setState({ isOwner: true, myPermissions: null });
    render(<MemoryRouter><DashboardView /></MemoryRouter>);

    // Admin sees a per-project delete affordance.
    const deleteBtn = screen.getByLabelText('Delete Alpha');
    expect(deleteBtn).toBeTruthy();

    // Clicking opens the type-the-name dialog; nothing deleted yet.
    fireEvent.click(deleteBtn);
    expect(deleteSpy).not.toHaveBeenCalled();
    const confirmBtn = screen.getByRole('button', { name: /Delete Project/i }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    // Only the exact name unlocks the delete.
    fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'Alpha' } });
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(deleteSpy).toHaveBeenCalledWith('a', 'Alpha'));
  });

  it('does not delete when the confirm dialog is cancelled', () => {
    useConnectionStore.setState({ isOwner: true, myPermissions: null });
    render(<MemoryRouter><DashboardView /></MemoryRouter>);
    fireEvent.click(screen.getByLabelText('Delete Bravo'));
    fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'Bravo' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it('lets a failed delete REJECT through to the dialog instead of swallowing it', async () => {
    // The mobile drawer's channel list carried this contract as `onDeleteProject`
    // ("must reject on failure — the modal depends on the rejection"). That
    // shell is gone, so the dashboard tile is the surface that has to keep it:
    // DeleteProjectModal only stays open and names the reason if the promise it
    // awaits rejects. A call site that caught the error would close the dialog
    // on a project that still exists.
    deleteSpy.mockRejectedValue(new Error('Project name does not match'));
    useConnectionStore.setState({ isOwner: true, myPermissions: null });
    render(<MemoryRouter><DashboardView /></MemoryRouter>);

    fireEvent.click(screen.getByLabelText('Delete Alpha'));
    fireEvent.change(screen.getByLabelText('Project name'), { target: { value: 'Alpha' } });
    fireEvent.click(screen.getByRole('button', { name: /Delete Project/i }));

    await waitFor(() => expect(screen.getByText('Project name does not match')).toBeTruthy());
    // Still open, and still on the project — not dismissed as if it had worked.
    expect(screen.getByLabelText('Project name')).toBeTruthy();
  });

  it('hides the delete control from non-admins', () => {
    // null permissions are optimistically treated as admin; an explicit
    // non-admin permission set is what hides the control.
    useConnectionStore.setState({ isOwner: false, myPermissions: { administrator: false } });
    render(<MemoryRouter><DashboardView /></MemoryRouter>);
    expect(screen.queryByLabelText('Delete Alpha')).toBeNull();
    expect(screen.queryByLabelText('Delete Bravo')).toBeNull();
  });
});

describe('DashboardView project reordering', () => {
  /** jsdom's DragEvent carries no dataTransfer; a real dragstart always does. */
  const dragPayload = () => ({
    dataTransfer: { effectAllowed: '', setData: vi.fn(), getData: () => '' },
  });

  it('persists the new order when a tile is dragged onto another', () => {
    const reorderSpy = vi.fn().mockResolvedValue(undefined);
    useProjectStore.setState({
      reorder: reorderSpy as unknown as (projectIds: string[]) => Promise<void>,
    });
    useConnectionStore.setState({ isOwner: true, myPermissions: null });
    render(<MemoryRouter><DashboardView /></MemoryRouter>);

    const tileFor = (name: string) => screen.getByText(name).closest('[draggable]')!;
    fireEvent.dragStart(tileFor('Alpha'), dragPayload());
    fireEvent.dragEnter(tileFor('Bravo'), dragPayload());
    expect(reorderSpy).not.toHaveBeenCalled(); // nothing persists mid-drag
    fireEvent.dragEnd(tileFor('Alpha'));
    expect(reorderSpy).toHaveBeenCalledWith(['b', 'a']);
  });

  // A release ON a tile is a drop, whatever effect the browser then reports
  // on dragend (Safari says 'none'); a release elsewhere, or Escape, with
  // that same 'none' is a cancel.
  it('keeps a reorder dropped on a tile even when the browser reports no drop effect, and cancels one that never landed', () => {
    const reorderSpy = vi.fn().mockResolvedValue(undefined);
    useProjectStore.setState({
      reorder: reorderSpy as unknown as (projectIds: string[]) => Promise<void>,
    });
    useConnectionStore.setState({ isOwner: true, myPermissions: null });
    render(<MemoryRouter><DashboardView /></MemoryRouter>);
    const tileFor = (name: string) => screen.getByText(name).closest('[draggable]')!;
    const none = { dataTransfer: { dropEffect: 'none' } };

    fireEvent.dragStart(tileFor('Alpha'), dragPayload());
    fireEvent.dragEnter(tileFor('Bravo'), dragPayload());
    fireEvent.dragEnd(tileFor('Alpha'), none);
    expect(reorderSpy).not.toHaveBeenCalled();

    fireEvent.dragStart(tileFor('Alpha'), dragPayload());
    fireEvent.dragEnter(tileFor('Bravo'), dragPayload());
    fireEvent.drop(tileFor('Bravo'), dragPayload());
    fireEvent.dragEnd(tileFor('Alpha'), none);
    expect(reorderSpy).toHaveBeenCalledWith(['b', 'a']);
  });

  // The cards inside a tile are a grid inside a draggable grid. A second drag
  // there would fight the first for every dragover, and the order is the
  // project's own anyway — it is arranged on the project's Overview.
  it('leaves the cards inside a tile undraggable, so the only drag here is the project grid’s', () => {
    useConnectionStore.setState({ isOwner: true, myPermissions: null });
    render(<MemoryRouter><DashboardView /></MemoryRouter>);
    const tile = screen.getByTestId('project-card-a');
    expect(tile.getAttribute('draggable')).toBe('true');
    const grid = within(tile).getByLabelText('Alpha dashboard cards');
    expect(grid.children.length).toBeGreaterThan(0);
    expect(grid.querySelector('[draggable]')).toBeNull();
    expect(within(grid).queryByRole('button', { name: /Move .* card/ })).toBeNull();
  });

  it('does not persist a drag that ends where it started', () => {
    const reorderSpy = vi.fn().mockResolvedValue(undefined);
    useProjectStore.setState({
      reorder: reorderSpy as unknown as (projectIds: string[]) => Promise<void>,
    });
    useConnectionStore.setState({ isOwner: true, myPermissions: null });
    render(<MemoryRouter><DashboardView /></MemoryRouter>);
    const alpha = screen.getByText('Alpha').closest('[draggable]')!;
    fireEvent.dragStart(alpha, dragPayload());
    fireEvent.dragEnd(alpha);
    expect(reorderSpy).not.toHaveBeenCalled();
  });
});

describe('DashboardView empty state', () => {
  beforeEach(() => {
    useProjectStore.setState({ projects: new Map(), selectedProjectId: null });
  });

  it('offers describe-it, GitHub and blank-project CTAs to admins, each opening the one modal on its path', () => {
    useConnectionStore.setState({ isOwner: true, myPermissions: null });
    const modes: Array<string | undefined> = [];
    const onCreate = (e: Event) => modes.push((e as CustomEvent<{ mode?: string }>).detail?.mode);
    window.addEventListener('runhq:create-project', onCreate);
    try {
      render(<MemoryRouter><DashboardView /></MemoryRouter>);
      fireEvent.click(screen.getByText('newProjectModeBuild'));
      fireEvent.click(screen.getByText('Import from GitHub'));
      fireEvent.click(screen.getByText('Blank project'));
      expect(modes).toEqual(['build', 'github', 'blank']);
    } finally {
      window.removeEventListener('runhq:create-project', onCreate);
    }
  });

  it('tells non-admins to ask an admin instead of showing CTAs', () => {
    useConnectionStore.setState({ isOwner: false, myPermissions: { administrator: false } });
    render(<MemoryRouter><DashboardView /></MemoryRouter>);
    expect(screen.getByText('No projects yet')).toBeTruthy();
    expect(screen.queryByText('Import from GitHub')).toBeNull();
    expect(screen.getByText(/ask a server admin/i)).toBeTruthy();
  });
});
