// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { cleanup, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      if (key === 'deleteServer') return 'Delete Server';
      if (key === 'cancel') return 'Cancel';
      if (key === 'deleting') return 'Deleting...';
      return key;
    },
  }),
  Trans: ({ values }: { values?: { name?: string } }) => (
    <span>To confirm, type {values?.name} below:</span>
  ),
}));

let serverList: any[] = [];
const renameCloudServer = vi.fn();
const deleteCloudServer = vi.fn();
const fetchCloudServers = vi.fn().mockResolvedValue(undefined);
vi.mock('@runhq/ui', () => ({
  useCloudServerList: () => serverList,
  useServerStore: (sel: any) =>
    sel({ renameCloudServer, deleteCloudServer, fetchCloudServers, currentServerId: 's1' }),
  useAuthStore: (sel: any) => sel({ user: { id: 'u1' }, token: 'tok' }),
  useNotificationsStore: (sel: any) => sel({ unreadByServer: new Map([['s2', 3]]) }),
}));

// The performance layer is a BE aggregate; the page is tested against its
// contract, not against fetch.
const fetchHomeDashboard = vi.fn();
const fetchDashboardLayout = vi.fn();
const saveDashboardLayout = vi.fn();
vi.mock('@/api/homeDashboardApi', () => ({
  MAX_DASHBOARD_PINS: 48,
  DEFAULT_SERVER_VISIBILITY: { mode: 'all', serverIds: [] },
  fetchHomeDashboard: (...args: unknown[]) => fetchHomeDashboard(...args),
  fetchDashboardLayout: (...args: unknown[]) => fetchDashboardLayout(...args),
  saveDashboardLayout: (...args: unknown[]) => saveDashboardLayout(...args),
}));

const DAYS = ['2026-09-14', '2026-09-15', '2026-09-16'];
const metrics = (over: Partial<DashboardServer> = {}): DashboardServer => ({
  id: 's1',
  name: 'Acme Prod',
  iconUrl: null,
  status: 'online',
  role: 'owner',
  memberCount: 4,
  region: 'iad',
  tier: 'shared-cpu-1x',
  lastSeen: null,
  projects: 6,
  activeJobs: 2,
  inReview: 5,
  tracking: true,
  visits: 12_900,
  visitsByDay: [4000, 4900, 4000],
  revenue: [{ currency: 'USD', amount: 1500.5 }],
  aiSpendCents: 1234,
  ...over,
});
const dashboardFixture = (): HomeDashboard => ({
  from: DAYS[0],
  to: DAYS[2],
  days: DAYS,
  servers: [
    metrics(),
    metrics({ id: 's2', name: 'Staging', role: 'admin', status: 'offline', tracking: false, visits: 0, visitsByDay: [0, 0, 0], revenue: [], aiSpendCents: null, activeJobs: 0, inReview: 1 }),
  ],
  totals: {
    servers: 3,
    online: 1,
    activeJobs: 2,
    inReview: 6,
    visits: 12_900,
    revenue: [{ currency: 'USD', amount: 1500.5 }, { currency: 'EUR', amount: 40 }],
    aiSpendCents: 1234,
  },
});

vi.mock('@/components/CreateServerModal', () => ({
  CreateServerModal: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <div data-testid="create-modal" /> : null),
}));
vi.mock('@/components/sidebar/SidebarModals', () => ({
  LeaveServerConfirmModal: ({ serverId }: { serverId: string | null }) =>
    serverId ? <div data-testid="leave-modal" /> : null,
}));
vi.mock('@/utils/localDev', () => ({ isDevMode: () => false, checkLocalServer: () => Promise.resolve(false) }));

import { DashboardPage } from './DashboardPage';
import type { DashboardLayout, DashboardProject, DashboardServer, HomeDashboard } from '@/api/homeDashboardApi';
import { IS_COMMUNITY } from '@runhq/ui/edition/edition';

const project = (over: Partial<DashboardProject> = {}): DashboardProject => ({
  serverId: 's1',
  projectId: 'p1',
  name: 'Storefront',
  activeJobs: 1,
  inReview: 7,
  tracking: true,
  visits: 4_002,
  visitsByDay: [1000, 1002, 2000],
  revenue: [{ currency: 'USD', amount: 99 }],
  ...over,
});

const PINS_CATALOG: DashboardLayout = {
  pinned: [{ serverId: 's1', projectId: 'p1' }],
  serverVisibility: { mode: 'all', serverIds: [] },
  servers: [
    {
      id: 's1',
      name: 'Acme Prod',
      iconUrl: null,
      role: 'owner',
      projects: [
        { id: 'p2', name: 'Admin' },
        { id: 'p1', name: 'Storefront' },
      ],
    },
    { id: 's2', name: 'Staging', iconUrl: null, role: 'admin', projects: [{ id: 'p1', name: 'Staging site' }] },
  ],
};

/** jsdom's DragEvent carries no dataTransfer; a real dragstart always does. */
const dragPayload = () => ({ dataTransfer: { effectAllowed: '', setData: vi.fn(), getData: () => '' } });

/** Drag `from` onto `to` and release there — one whole HTML5 reorder gesture. */
function dragOnto(from: HTMLElement, to: HTMLElement) {
  fireEvent.dragStart(from, dragPayload());
  fireEvent.dragEnter(to, dragPayload());
  fireEvent.drop(to, dragPayload());
  fireEvent.dragEnd(from);
}

/** Exposes the router's current pathname so tests can assert SPA navigation. */
function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

const INITIAL_PATH = '/server/s1/home';

function renderPage() {
  return render(
    <MemoryRouter initialEntries={[INITIAL_PATH]}>
      <DashboardPage />
      <LocationProbe />
    </MemoryRouter>
  );
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  fetchHomeDashboard.mockResolvedValue(dashboardFixture());
  fetchDashboardLayout.mockResolvedValue(PINS_CATALOG);
  saveDashboardLayout.mockImplementation(async ({ projects, servers }) => ({
    ...PINS_CATALOG,
    pinned: projects,
    serverVisibility: servers ?? PINS_CATALOG.serverVisibility,
  }));
  serverList = [
    { id: 's1', name: 'Acme Prod', deploymentType: 'remote', role: 'owner', status: 'started' },
    { id: 's2', name: 'Staging', deploymentType: 'remote', role: 'admin' },
    { id: 's3', name: 'Sandbox', deploymentType: 'remote', role: 'member' },
  ];
});
afterEach(() => cleanup());

describe('DashboardPage', () => {
  it('renders all remote servers plus a Create card', () => {
    renderPage();
    expect(screen.getByText('Acme Prod')).toBeTruthy();
    expect(screen.getByText('Staging')).toBeTruthy();
    expect(screen.getByText('Sandbox')).toBeTruthy();
    expect(screen.getByText('Create server')).toBeTruthy();
  });

  it('filters by search', () => {
    renderPage();
    fireEvent.change(screen.getByLabelText('Search servers'), { target: { value: 'stag' } });
    expect(screen.getByText('Staging')).toBeTruthy();
    expect(screen.queryByText('Acme Prod')).toBeNull();
    expect(screen.queryByText('Sandbox')).toBeNull();
  });

  it('renders each server card as a real link so the browser offers open-in-new-tab', () => {
    renderPage();
    const link = screen.getByText('Staging').closest('a');
    expect(link).toBeTruthy();
    expect(link!.getAttribute('href')).toBe('/server/s2');
  });

  it('navigates to a server on plain card click', () => {
    renderPage();
    fireEvent.click(screen.getByText('Staging'));
    expect(screen.getByTestId('location').textContent).toBe('/server/s2');
    // Recency side effects still recorded on plain click.
    expect(localStorage.getItem('last_server_id')).toBe('s2');
  });

  it('leaves ctrl+click (and cmd+click) to the browser for open-in-new-tab', () => {
    renderPage();
    fireEvent.click(screen.getByText('Staging'), { ctrlKey: true });
    fireEvent.click(screen.getByText('Sandbox'), { metaKey: true });
    // The SPA must not hijack modified clicks — no client-side navigation.
    expect(screen.getByTestId('location').textContent).toBe(INITIAL_PATH);
    // But the destination is still recorded as recently used.
    expect(localStorage.getItem('last_server_id')).toBe('s3');
  });

  // Deleting a server is RunHQ cloud's (DashboardPage.cloud.test.tsx).
  it.runIf(IS_COMMUNITY)('offers Rename but no Delete for the owned server: Community does not delete it', () => {
    renderPage();
    fireEvent.click(screen.getByLabelText('Actions for Acme Prod'));
    expect(screen.getByText('Rename')).toBeTruthy();
    expect(screen.queryByText('Delete')).toBeNull();
    expect(screen.queryByText('Leave')).toBeNull();
  });

  it('offers Leave (not Delete) for a member server', () => {
    renderPage();
    fireEvent.click(screen.getByLabelText('Actions for Sandbox'));
    expect(screen.getByText('Leave')).toBeTruthy();
    expect(screen.queryByText('Delete')).toBeNull();
  });

  it('splits owned vs shared into labelled sections when there is a mix', () => {
    // default fixture: s1 owner, s2 admin, s3 member → owned + shared both non-empty
    renderPage();
    expect(screen.getByText('Servers you own')).toBeTruthy();
    expect(screen.getByText('Shared with you')).toBeTruthy();
  });

  it('renders an emoji server icon instead of the letter monogram', () => {
    serverList = [
      { id: 's1', name: 'Acme Prod', deploymentType: 'remote', role: 'owner', iconUrl: '🚀' },
    ];
    renderPage();
    expect(screen.getByText('🚀')).toBeTruthy();
    expect(screen.queryByText('A')).toBeNull();
  });

  it('renders an uploaded image server icon as an img', () => {
    const dataUrl = 'data:image/png;base64,abc123';
    serverList = [
      { id: 's1', name: 'Acme Prod', deploymentType: 'remote', role: 'owner', iconUrl: dataUrl },
    ];
    const { container } = renderPage();
    const img = container.querySelector('img');
    expect(img).toBeTruthy();
    expect(img!.getAttribute('src')).toBe(dataUrl);
    expect(screen.queryByText('A')).toBeNull();
  });

  it('falls back to the letter monogram when no icon is set', () => {
    serverList = [
      { id: 's1', name: 'Acme Prod', deploymentType: 'remote', role: 'owner', iconUrl: null },
    ];
    renderPage();
    expect(screen.getByText('A')).toBeTruthy();
  });

  it('overlays each card with its performance figures once the aggregate answers', async () => {
    renderPage();
    const card = await waitFor(() => {
      const el = screen.getByTestId('server-card-s1');
      if (!el.textContent?.includes('Working')) throw new Error('not yet');
      return el;
    });
    expect(card.textContent).toContain('Working');
    expect(card.textContent).toContain('To merge');
    expect(card.textContent).toContain('12.9K visits');
    expect(card.textContent).toContain('$1,500.50');
    expect(card.textContent).toContain('$12.34');
    // Region rides along under the name.
    expect(card.textContent).toContain('iad');
    expect(card.querySelector('svg[role="img"]')).toBeTruthy();
  });

  it('shows an em dash, not a zero, where a figure is not the viewer’s to see', async () => {
    renderPage();
    const card = await waitFor(() => {
      const el = screen.getByTestId('server-card-s2');
      if (!el.textContent?.includes('Working')) throw new Error('not yet');
      return el;
    });
    // Not tracking: no visit count, no sparkline, a pointer to where to turn it on.
    expect(card.textContent).toContain('Not tracking');
    expect(card.querySelector('svg[role="img"]')).toBeNull();
    // A shared server's AI bill is its owner's, so it is not shown as $0.00.
    expect(card.textContent).not.toContain('$0.00');
  });

  it('renders the account-wide KPI row, listing revenue per currency rather than summing it', async () => {
    renderPage();
    const totals = await screen.findByLabelText('Account totals');
    expect(totals.textContent).toContain('1 / 3');
    expect(totals.textContent).toContain('$1,500.50 · €40');
    expect(totals.textContent).toContain('not added together');
    expect(totals.textContent).toContain('$12.34');
  });

  it('keeps the roster usable when the aggregate fails', async () => {
    fetchHomeDashboard.mockRejectedValue(new Error('boom'));
    renderPage();
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText('Acme Prod')).toBeTruthy();
    expect(screen.getByText('Create server')).toBeTruthy();
    expect(screen.queryByLabelText('Account totals')).toBeNull();
  });

  it('shows the unread-notification badge from the same projection as the rail', () => {
    renderPage();
    expect(screen.getByTestId('server-card-s2').textContent).toContain('3');
  });

  it('shows no section headers when every server is owned', () => {
    serverList = [
      { id: 's1', name: 'Acme Prod', deploymentType: 'remote', role: 'owner' },
      { id: 's2', name: 'Staging', deploymentType: 'remote', role: 'owner' },
    ];
    renderPage();
    expect(screen.queryByText('Shared with you')).toBeNull();
    expect(screen.queryByText('Servers you own')).toBeNull();
    expect(screen.getByText('Acme Prod')).toBeTruthy();
  });
});

describe('DashboardPage — pinned projects', () => {
  const withPins = (projects: DashboardProject[]): HomeDashboard => ({ ...dashboardFixture(), projects });

  it('shows no pinned section while nothing is pinned, and no "Servers" header either', async () => {
    serverList = [{ id: 's1', name: 'Acme Prod', deploymentType: 'remote', role: 'owner' }];
    renderPage();
    await screen.findByLabelText('Account totals');
    expect(screen.queryByLabelText('Pinned projects')).toBeNull();
    expect(screen.queryByText('Servers')).toBeNull();
  });

  it('renders the pinned projects above the servers, in the pin order, each linking to its project', async () => {
    fetchHomeDashboard.mockResolvedValue(
      withPins([project(), project({ serverId: 's2', projectId: 'p1', name: 'Staging site', tracking: false, visits: 0, revenue: [] })]),
    );
    renderPage();
    const section = await screen.findByLabelText('Pinned projects');
    const cards = section.querySelectorAll('[data-testid^="pinned-project-"]');
    expect([...cards].map((c) => c.getAttribute('data-testid'))).toEqual([
      'pinned-project-s1-p1',
      'pinned-project-s2-p1',
    ]);

    const first = cards[0] as HTMLElement;
    expect(first.textContent).toContain('Storefront');
    expect(first.textContent).toContain('Acme Prod');
    expect(first.textContent).toContain('4,002 visits');
    expect(first.textContent).toContain('$99');
    expect(first.querySelector('svg[role="img"]')).toBeTruthy();
    expect(screen.getByText('Storefront').closest('a')!.getAttribute('href')).toBe('/server/s1/project/p1');
    // Its server is named from the live store; a project whose telemetry is off says so.
    expect((cards[1] as HTMLElement).textContent).toContain('Staging');
    expect((cards[1] as HTMLElement).textContent).toContain('Not tracking');

    // The pinned section comes before the server sections.
    const pinnedHeader = screen.getByText('Pinned projects');
    const serversHeader = screen.getByText('Servers you own');
    expect(pinnedHeader.compareDocumentPosition(serversHeader) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('dragging a pinned card into a new place saves the pins in that order', async () => {
    fetchHomeDashboard.mockResolvedValue(withPins([project(), project({ projectId: 'p2', name: 'Admin' })]));
    renderPage();
    const section = await screen.findByLabelText('Pinned projects');
    const card = (id: string) => section.querySelector(`[data-testid="pinned-project-${id}"]`) as HTMLElement;

    fireEvent.dragStart(card('s1-p2'), dragPayload());
    fireEvent.dragEnter(card('s1-p1'), dragPayload());
    expect(saveDashboardLayout).not.toHaveBeenCalled(); // nothing persists mid-drag
    fireEvent.drop(card('s1-p1'), dragPayload());
    fireEvent.dragEnd(card('s1-p2'));

    // Rearranged at once, without waiting for the save to land.
    expect([...section.querySelectorAll('[data-testid^="pinned-project-"]')].map((c) => c.getAttribute('data-testid')))
      .toEqual(['pinned-project-s1-p2', 'pinned-project-s1-p1']);
    await waitFor(() =>
      // No `servers`: arranging the pins is not a statement about which
      // servers are shown, so the save must not restate one.
      expect(saveDashboardLayout).toHaveBeenCalledWith({
        projects: [
          { serverId: 's1', projectId: 'p2' },
          { serverId: 's1', projectId: 'p1' },
        ],
      }),
    );
  });

  it('Alt+\u2191 moves a pinned card, so the grid is arrangeable without a mouse', async () => {
    fetchHomeDashboard.mockResolvedValue(withPins([project(), project({ projectId: 'p2', name: 'Admin' })]));
    renderPage();
    const section = await screen.findByLabelText('Pinned projects');
    fireEvent.keyDown(section.querySelector('[data-testid="pinned-project-s1-p2"]')!, {
      key: 'ArrowUp',
      altKey: true,
    });
    await waitFor(() =>
      expect(saveDashboardLayout).toHaveBeenCalledWith({
        projects: [
          { serverId: 's1', projectId: 'p2' },
          { serverId: 's1', projectId: 'p1' },
        ],
      }),
    );
  });

  it('does not save a pin drag that ends where it started', async () => {
    fetchHomeDashboard.mockResolvedValue(withPins([project(), project({ projectId: 'p2', name: 'Admin' })]));
    renderPage();
    const section = await screen.findByLabelText('Pinned projects');
    const card = section.querySelector('[data-testid="pinned-project-s1-p1"]') as HTMLElement;
    fireEvent.dragStart(card, dragPayload());
    fireEvent.dragEnd(card);
    expect(saveDashboardLayout).not.toHaveBeenCalled();
  });

  it('opening a pinned project navigates to it and records its server as recently used', async () => {
    fetchHomeDashboard.mockResolvedValue(withPins([project()]));
    renderPage();
    fireEvent.click(await screen.findByText('Storefront'));
    expect(screen.getByTestId('location').textContent).toBe('/server/s1/project/p1');
    expect(localStorage.getItem('last_server_id')).toBe('s1');
  });

  it('unpins from the card at once and saves the remaining pins in order', async () => {
    fetchHomeDashboard.mockResolvedValue(
      withPins([project(), project({ projectId: 'p2', name: 'Admin' }), project({ serverId: 's2', name: 'Staging site' })]),
    );
    renderPage();
    fireEvent.click(await screen.findByLabelText('Actions for Admin'));
    fetchHomeDashboard.mockResolvedValue(withPins([project(), project({ serverId: 's2', name: 'Staging site' })]));
    fireEvent.click(screen.getByText('Unpin'));

    expect(screen.queryByText('Admin')).toBeNull();
    await waitFor(() =>
      // No `servers`: unpinning edits the pins ALONE, and must not restate a
      // server choice it never touched.
      expect(saveDashboardLayout).toHaveBeenCalledWith({
        projects: [
          { serverId: 's1', projectId: 'p1' },
          { serverId: 's2', projectId: 'p1' },
        ],
      }),
    );
    await waitFor(() => expect(fetchHomeDashboard).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('Admin')).toBeNull();
  });

  it('a poll already in flight when the user unpinned cannot bring the card back', async () => {
    fetchHomeDashboard.mockResolvedValue(withPins([project(), project({ projectId: 'p2', name: 'Admin' })]));
    renderPage();
    await screen.findByText('Admin');

    // A background refresh starts, and answers only after the unpin — with the old pins.
    let answerStalePoll!: (d: HomeDashboard) => void;
    fetchHomeDashboard.mockReturnValueOnce(new Promise<HomeDashboard>((resolve) => { answerStalePoll = resolve; }));
    fireEvent.focus(window);
    let answerReload!: (d: HomeDashboard) => void;
    fetchHomeDashboard.mockReturnValueOnce(new Promise<HomeDashboard>((resolve) => { answerReload = resolve; }));
    // The save is still on the wire when the stale poll answers.
    let finishSave!: () => void;
    saveDashboardLayout.mockReturnValueOnce(new Promise<void>((resolve) => { finishSave = resolve; }));

    fireEvent.click(screen.getByLabelText('Actions for Admin'));
    fireEvent.click(screen.getByText('Unpin'));
    await waitFor(() => expect(saveDashboardLayout).toHaveBeenCalled());

    answerStalePoll(withPins([project(), project({ projectId: 'p2', name: 'Admin' })]));
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByText('Admin')).toBeNull();

    finishSave();
    await waitFor(() => expect(fetchHomeDashboard).toHaveBeenCalledTimes(3));
    answerReload(withPins([project()]));
    await waitFor(() => expect(screen.getByText('Storefront')).toBeTruthy());
    expect(screen.queryByText('Admin')).toBeNull();
  });

  it('Customize: pins a project from the catalog and reloads the dashboard with it', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }));
    const dialog = await screen.findByRole('dialog');

    // The catalog: every project on every server, the current pin ticked.
    const storefront = await within(dialog).findByLabelText('Storefront');
    expect((storefront as HTMLInputElement).checked).toBe(true);
    const save = within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true); // nothing changed yet

    fireEvent.click(within(dialog).getByLabelText('Staging site'));
    expect(save.disabled).toBe(false);
    fetchHomeDashboard.mockResolvedValue(withPins([project(), project({ serverId: 's2', name: 'Staging site' })]));
    fireEvent.click(save);

    await waitFor(() =>
      expect(saveDashboardLayout).toHaveBeenCalledWith({
        projects: [
          { serverId: 's1', projectId: 'p1' },
          { serverId: 's2', projectId: 'p1' },
        ],
        servers: { mode: 'all', serverIds: [] },
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByTestId('pinned-project-s2-p1')).toBeTruthy();
  });

  it('Customize: reorders the pins and unpins from the pinned list', async () => {
    fetchDashboardLayout.mockResolvedValue({
      ...PINS_CATALOG,
      pinned: [
        { serverId: 's1', projectId: 'p1' },
        { serverId: 's1', projectId: 'p2' },
        { serverId: 's2', projectId: 'p1' },
      ],
    });
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }));
    const dialog = await screen.findByRole('dialog');
    const pinned = await within(dialog).findByLabelText('On your dashboard');

    // Top and bottom can't move further.
    expect((within(pinned).getByLabelText('Move Storefront up') as HTMLButtonElement).disabled).toBe(true);
    expect((within(pinned).getByLabelText('Move Staging site down') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(within(pinned).getByLabelText('Move Staging site up'));
    fireEvent.click(within(pinned).getByLabelText('Remove Storefront from your dashboard'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(saveDashboardLayout).toHaveBeenCalledWith({
        projects: [
          { serverId: 's2', projectId: 'p1' },
          { serverId: 's1', projectId: 'p2' },
        ],
        servers: { mode: 'all', serverIds: [] },
      }),
    );
  });

  it('Customize: Cancel writes nothing; a failed save keeps the dialog open with the error', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }));
    let dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByLabelText('Admin'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(saveDashboardLayout).not.toHaveBeenCalled();

    saveDashboardLayout.mockRejectedValueOnce(new Error('Project p9 on server s9 is not one you can pin'));
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }));
    dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByLabelText('Admin'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('not one you can pin');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('two quick unpins do not fight: the last save is the last word', async () => {
    fetchHomeDashboard.mockResolvedValue(
      withPins([project(), project({ projectId: 'p2', name: 'Admin' }), project({ serverId: 's2', name: 'Staging site' })]),
    );
    renderPage();
    await screen.findByText('Admin');

    // The first save is still on the wire when the second unpin happens.
    let finishFirst!: () => void;
    saveDashboardLayout.mockReturnValueOnce(new Promise<void>((resolve) => { finishFirst = resolve; }));
    fireEvent.click(screen.getByLabelText('Actions for Admin'));
    fireEvent.click(screen.getByText('Unpin'));
    fireEvent.click(screen.getByLabelText('Actions for Storefront'));
    fireEvent.click(screen.getByText('Unpin'));

    // The second save waits for the first: only one request is in flight.
    await waitFor(() => expect(saveDashboardLayout).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(saveDashboardLayout).toHaveBeenCalledTimes(1);
    expect(saveDashboardLayout).toHaveBeenLastCalledWith({
      projects: [
        { serverId: 's1', projectId: 'p1' },
        { serverId: 's2', projectId: 'p1' },
      ],
    });

    fetchHomeDashboard.mockResolvedValue(withPins([project({ serverId: 's2', name: 'Staging site' })]));
    finishFirst();
    // The second save builds on the first, rather than re-pinning what it dropped.
    await waitFor(() => expect(saveDashboardLayout).toHaveBeenCalledTimes(2));
    expect(saveDashboardLayout).toHaveBeenLastCalledWith({ projects: [{ serverId: 's2', projectId: 'p1' }] });
    await waitFor(() => expect(screen.getByText('Staging site')).toBeTruthy());
    expect(screen.queryByText('Admin')).toBeNull();
    expect(screen.queryByText('Storefront')).toBeNull();
  });

  it('Customize reads the pin list only after the page\'s own unpin has landed', async () => {
    fetchHomeDashboard.mockResolvedValue(withPins([project(), project({ projectId: 'p2', name: 'Admin' })]));
    renderPage();
    await screen.findByText('Admin');

    let finishSave!: () => void;
    saveDashboardLayout.mockReturnValueOnce(new Promise<void>((resolve) => { finishSave = resolve; }));
    fireEvent.click(screen.getByLabelText('Actions for Admin'));
    fireEvent.click(screen.getByText('Unpin'));

    fireEvent.click(screen.getByRole('button', { name: 'Customize' }));
    await screen.findByRole('dialog');
    // The catalog would still list the project that is being unpinned.
    expect(fetchDashboardLayout).not.toHaveBeenCalled();

    finishSave();
    await waitFor(() => expect(fetchDashboardLayout).toHaveBeenCalled());
  });

  it('moves focus into the dialog and hands it back on close', async () => {
    renderPage();
    const opener = screen.getByRole('button', { name: 'Customize' });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.activeElement).toBe(opener);
  });

  it('Customize: Escape closes the dialog even before the catalog has loaded', async () => {
    let answerCatalog!: (layout: DashboardLayout) => void;
    fetchDashboardLayout.mockReturnValueOnce(new Promise<DashboardLayout>((resolve) => { answerCatalog = resolve; }));
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }));
    await screen.findByRole('dialog');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    answerCatalog(PINS_CATALOG);
  });

  it('Customize: narrows the catalog by project or server name', async () => {
    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByLabelText('Admin');

    fireEvent.change(within(dialog).getByLabelText('Search projects or servers'), { target: { value: 'store' } });
    expect(within(dialog).queryByLabelText('Admin')).toBeNull();
    expect(within(dialog).getByLabelText('Storefront')).toBeTruthy();

    // A server name keeps all of that server's projects.
    fireEvent.change(within(dialog).getByLabelText('Search projects or servers'), { target: { value: 'staging' } });
    expect(within(dialog).getByLabelText('Staging site')).toBeTruthy();
    expect(within(dialog).queryByLabelText('Storefront')).toBeNull();
  });
});

/**
 * What this feature is for: the member picks which PROJECTS the dashboard shows,
 * instead of every server they have.
 */
describe('DashboardPage — which servers it shows', () => {
  const withVisibility = (serverIds: string[], projects: DashboardProject[] = []): HomeDashboard => ({
    ...dashboardFixture(),
    projects,
    serverVisibility: { mode: 'chosen', serverIds },
  });

  it('shows every server until the user has chosen', async () => {
    renderPage();
    await waitFor(() => expect(fetchHomeDashboard).toHaveBeenCalled());
    for (const name of ['Acme Prod', 'Staging', 'Sandbox']) expect(screen.getByText(name)).toBeTruthy();
  });

  it('shows ONLY the chosen servers, in the user\'s order, not the roster\'s', async () => {
    fetchHomeDashboard.mockResolvedValue(withVisibility(['s3', 's1']));
    const { container } = renderPage();
    await waitFor(() => expect(screen.queryByText('Staging')).toBeNull());
    expect(screen.getByText('Acme Prod')).toBeTruthy();
    expect(screen.getByText('Sandbox')).toBeTruthy();
    const order = [...container.querySelectorAll('[data-testid^="server-card-"]')].map((el) =>
      el.getAttribute('data-testid'),
    );
    expect(order).toEqual(['server-card-s3', 'server-card-s1']);
  });

  it('shows NO server cards when the user chose none, and keeps the pinned projects', async () => {
    fetchHomeDashboard.mockResolvedValue(withVisibility([], [project()]));
    const { container } = renderPage();
    expect(await screen.findByText('Storefront')).toBeTruthy();
    await waitFor(() => expect(container.querySelectorAll('[data-testid^="server-card-"]').length).toBe(0));
    // "Acme Prod" is still on the page — as the pinned project's own subtitle,
    // which is the card saying where the project lives, not a server card.
    for (const name of ['Staging', 'Sandbox']) expect(screen.queryByText(name)).toBeNull();
  });

  it('says how many servers are hidden, and offers the way back', async () => {
    fetchHomeDashboard.mockResolvedValue(withVisibility(['s1']));
    renderPage();
    expect(await screen.findByText(/2 servers are hidden/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: "Change what's shown" }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('points at Customize when the dashboard has been narrowed to nothing', async () => {
    fetchHomeDashboard.mockResolvedValue(withVisibility([]));
    renderPage();
    expect(await screen.findByText(/Nothing is on your dashboard yet/)).toBeTruthy();
  });

  it('a card\'s "Hide from dashboard" keeps every OTHER server — it does not wipe the roster', async () => {
    renderPage();
    await waitFor(() => expect(fetchHomeDashboard).toHaveBeenCalled());
    fireEvent.click(screen.getByLabelText('Actions for Staging'));
    fetchHomeDashboard.mockResolvedValue(withVisibility(['s1', 's3']));
    fireEvent.click(screen.getByText('Hide from dashboard'));

    // Gone at once, without waiting for the save to land.
    expect(screen.queryByText('Staging')).toBeNull();
    expect(screen.getByText('Acme Prod')).toBeTruthy();
    expect(screen.getByText('Sandbox')).toBeTruthy();
    await waitFor(() =>
      expect(saveDashboardLayout).toHaveBeenCalledWith({
        projects: [],
        servers: { mode: 'chosen', serverIds: ['s1', 's3'] },
      }),
    );
  });

  it('dragging a server card saves the new order WITHOUT turning the roster into a choice', async () => {
    renderPage();
    await waitFor(() => expect(fetchHomeDashboard).toHaveBeenCalled());
    // The shared section reads Sandbox, Staging (most-recent-first, then by
    // name); dragging Staging above Sandbox is a move inside that section.
    dragOnto(screen.getByTestId('server-card-s2'), screen.getByTestId('server-card-s3'));

    await waitFor(() =>
      expect(saveDashboardLayout).toHaveBeenCalledWith({
        projects: [],
        // Still 'all' — the user arranged their servers, they did not pick
        // them, and a server they join tomorrow must still appear.
        servers: { mode: 'all', serverIds: ['s1', 's2', 's3'] },
      }),
    );
  });

  it('a drag inside one section leaves the other section where it was', async () => {
    fetchHomeDashboard.mockResolvedValue(withVisibility(['s1', 's2', 's3']));
    renderPage();
    await waitFor(() => expect(fetchHomeDashboard).toHaveBeenCalled());
    // Chosen mode is one flat list: Acme Prod, Staging, Sandbox.
    dragOnto(screen.getByTestId('server-card-s3'), screen.getByTestId('server-card-s2'));
    await waitFor(() =>
      expect(saveDashboardLayout).toHaveBeenCalledWith({
        projects: [],
        servers: { mode: 'chosen', serverIds: ['s1', 's3', 's2'] },
      }),
    );
  });

  it('a drag in a narrowed roster cannot reorder what the search box hid', async () => {
    renderPage();
    await waitFor(() => expect(fetchHomeDashboard).toHaveBeenCalled());
    // Only Staging and Sandbox have an "s" in their names.
    fireEvent.change(screen.getByLabelText('Search servers'), { target: { value: 's' } });
    expect(screen.queryByTestId('server-card-s1')).toBeNull();
    dragOnto(screen.getByTestId('server-card-s2'), screen.getByTestId('server-card-s3'));
    await waitFor(() =>
      expect(saveDashboardLayout).toHaveBeenCalledWith({
        projects: [],
        // Acme Prod was never on screen and keeps its slot at the front.
        servers: { mode: 'all', serverIds: ['s1', 's2', 's3'] },
      }),
    );
  });

  it('offers Hide from dashboard on a server the viewer only belongs to', async () => {
    // Nothing about hiding a card from your OWN dashboard needs a role.
    serverList = [{ id: 's4', name: 'Someone else\'s', deploymentType: 'remote', role: 'member' }];
    renderPage();
    fireEvent.click(screen.getByLabelText("Actions for Someone else's"));
    expect(screen.getByText('Hide from dashboard')).toBeTruthy();
  });

  it('Customize: unticking a server saves the others, and the dashboard drops it', async () => {
    renderPage();
    await waitFor(() => expect(fetchHomeDashboard).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Customize' }));
    const dialog = await screen.findByRole('dialog');

    // Every server starts ticked — the Dashboard starts by showing them all.
    const staging = (await within(dialog).findByLabelText('Show Staging')) as HTMLInputElement;
    expect(staging.checked).toBe(true);
    fireEvent.click(staging);
    expect(staging.checked).toBe(false);
    expect((within(dialog).getByLabelText('Show Acme Prod') as HTMLInputElement).checked).toBe(true);

    fetchHomeDashboard.mockResolvedValue(withVisibility(['s1'], [project()]));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(saveDashboardLayout).toHaveBeenCalledWith({
        projects: [{ serverId: 's1', projectId: 'p1' }],
        servers: { mode: 'chosen', serverIds: ['s1'] },
      }),
    );
    await waitFor(() => expect(screen.queryByText('Staging')).toBeNull());
  });

  it('Customize: "Show all servers" puts the roster back', async () => {
    fetchDashboardLayout.mockResolvedValue({
      ...PINS_CATALOG,
      serverVisibility: { mode: 'chosen', serverIds: ['s1'] },
    });
    fetchHomeDashboard.mockResolvedValue(withVisibility(['s1'], [project()]));
    renderPage();
    await waitFor(() => expect(screen.queryByText('Staging')).toBeNull());
    fireEvent.click(screen.getAllByRole('button', { name: 'Customize' })[0]);
    const dialog = await screen.findByRole('dialog');

    fireEvent.click(await within(dialog).findByRole('button', { name: 'Show all servers' }));
    fetchHomeDashboard.mockResolvedValue({ ...dashboardFixture(), projects: [project()] });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(saveDashboardLayout).toHaveBeenCalledWith({
        projects: [{ serverId: 's1', projectId: 'p1' }],
        // 'all', not a tick list: a server joined tomorrow appears by itself.
        servers: { mode: 'all', serverIds: ['s1'] },
      }),
    );
    await waitFor(() => expect(screen.getByText('Staging')).toBeTruthy());
  });

  it('keeps the owned/shared split only while showing all servers', async () => {
    fetchHomeDashboard.mockResolvedValue(withVisibility(['s1', 's3']));
    renderPage();
    // Chosen servers are in the user's order; tearing that into two sections
    // would put them back in the roster's.
    await waitFor(() => expect(screen.queryByText('Servers you own')).toBeNull());
    expect(screen.queryByText('Shared with you')).toBeNull();
    expect(screen.getByText('Servers')).toBeTruthy();
  });

  it('search narrows what is shown, without touching the choice', async () => {
    fetchHomeDashboard.mockResolvedValue(withVisibility(['s1', 's3']));
    renderPage();
    await waitFor(() => expect(screen.queryByText('Staging')).toBeNull());
    fireEvent.change(screen.getByLabelText('Search servers'), { target: { value: 'sand' } });
    expect(screen.getByText('Sandbox')).toBeTruthy();
    expect(screen.queryByText('Acme Prod')).toBeNull();
    // A search that matches a hidden server still shows nothing: it is hidden.
    fireEvent.change(screen.getByLabelText('Search servers'), { target: { value: 'staging' } });
    expect(screen.queryByText('Staging')).toBeNull();
    expect(screen.getByText(/No servers match/)).toBeTruthy();
    expect(saveDashboardLayout).not.toHaveBeenCalled();
  });
});
