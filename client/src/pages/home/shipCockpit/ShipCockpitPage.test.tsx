// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const userEvent = { click: async (el: Element) => { fireEvent.click(el); } };
import { MemoryRouter } from 'react-router-dom';
import type { ShipOverview, ShipProject, ShipTicket } from '@/lib/shipOverview';

const fetchShipOverview = vi.fn();
const fetchDeployQueuePage = vi.fn();
vi.mock('@/lib/shipOverview', () => ({
  fetchShipOverview: () => fetchShipOverview(),
  fetchDeployQueuePage: (...args: unknown[]) => fetchDeployQueuePage(...args),
}));

// Task-6 surfaces (enrichment) are exercised in ShipCockpitPage.actions.test.tsx;
// here they stay inert so the skeleton renders from BE data alone.
vi.mock('@/lib/serverSessions', () => ({
  getWorkspaceConn: vi.fn(() => new Promise(() => {})),
  resetWorkspaceConnCache: vi.fn(),
}));

import { ShipCockpitPage } from './ShipCockpitPage';

const ticket = (over: Partial<ShipTicket> = {}): ShipTicket => ({
  id: 't1',
  title: 'Fix auth redirect loop',
  description: 'Rewrote the OAuth callback.',
  status: 'done',
  createdAt: '2026-07-15T10:00:00.000Z',
  createdByName: 'Kai',
  completedAt: '2026-07-19T10:00:00.000Z',
  upvotes: 0,
  downvotes: 0,
  audit: null,
  jobId: null,
  pr: { number: 12, url: 'https://gh/pr/12', state: 'open', repoBranch: 'b12' },
  ...over,
});

const project = (over: Partial<ShipProject> = {}): ShipProject => ({
  serverId: 's1',
  serverName: 'Server One',
  projectId: 'p1',
  projectName: 'Web',
  repo: { owner: 'acme', name: 'web' },
  tickets: [ticket()],
  lastDeploy: null,
  runningDeploy: null,
  ...over,
});

const overview = (projects: ShipProject[]): ShipOverview => ({ projects });

beforeEach(() => {
  fetchShipOverview.mockReset();
  fetchDeployQueuePage.mockReset();
});
afterEach(() => cleanup());

describe('ShipCockpitPage skeleton', () => {
  it('renders sidebar projects sorted by count desc with badges and a total', async () => {
    fetchShipOverview.mockResolvedValue(overview([
      project({ projectId: 'a', projectName: 'Alpha', tickets: [ticket({ id: '1' })] }),
      project({ projectId: 'b', projectName: 'Beta', tickets: [ticket({ id: '2' }), ticket({ id: '3' })] }),
    ]));
    render(<ShipCockpitPage />, { wrapper: MemoryRouter });
    const sidebar = await screen.findByRole('navigation', { name: 'Projects' });
    const rows = within(sidebar).getAllByRole('button');
    // [All projects, Beta(2), Alpha(1)]
    expect(rows[0].textContent).toMatch(/All projects/);
    expect(rows[0].textContent).toMatch(/3/);
    expect(rows[1].textContent).toMatch(/Beta/);
    expect(rows[1].textContent).toMatch(/2/);
    expect(rows[2].textContent).toMatch(/Alpha/);
  });

  it('keeps the project order stable when a refetch changes ready counts (ticket deleted)', async () => {
    fetchShipOverview.mockResolvedValue(overview([
      project({ projectId: 'a', projectName: 'Alpha', tickets: [ticket({ id: '1' })] }),
      project({ projectId: 'b', projectName: 'Beta', tickets: [ticket({ id: '2' }), ticket({ id: '3' })] }),
    ]));
    render(<ShipCockpitPage />, { wrapper: MemoryRouter });
    const sidebar = await screen.findByRole('navigation', { name: 'Projects' });
    expect(within(sidebar).getAllByRole('button').slice(1).map((b) => b.textContent)).toEqual([
      expect.stringMatching(/Beta/),
      expect.stringMatching(/Alpha/),
    ]);

    // Both Beta tickets get deleted; count-ranking alone would now hoist Alpha
    // above Beta. The session order must not reshuffle under the user.
    fetchShipOverview.mockResolvedValue(overview([
      project({ projectId: 'a', projectName: 'Alpha', tickets: [ticket({ id: '1' })] }),
      project({ projectId: 'b', projectName: 'Beta', tickets: [] }),
    ]));
    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      const rows = within(screen.getByRole('navigation', { name: 'Projects' })).getAllByRole('button');
      // The refreshed data landed: the All-projects total dropped from 3 to 1…
      expect(rows[0].textContent).toMatch(/All projects1/);
      // …and the order did NOT reshuffle.
      expect(rows.slice(1).map((b) => b.textContent)).toEqual([
        expect.stringMatching(/Beta/),
        expect.stringMatching(/Alpha/),
      ]);
    });
  });

  it('labels each sidebar project with its server name (disambiguates same-named projects)', async () => {
    fetchShipOverview.mockResolvedValue(overview([
      project({ projectId: 'a', projectName: 'Homepage', serverId: 's1', serverName: 'Server One' }),
      project({ projectId: 'b', projectName: 'Homepage', serverId: 's2', serverName: 'Server Two', tickets: [ticket({ id: 't2' })] }),
    ]));
    render(<ShipCockpitPage />, { wrapper: MemoryRouter });
    const sidebar = await screen.findByRole('navigation', { name: 'Projects' });
    expect(within(sidebar).getByText('Server One')).toBeTruthy();
    expect(within(sidebar).getByText('Server Two')).toBeTruthy();
  });

  it('All-projects mode lists grouped tickets; clicking one selects its project and shows the summary', async () => {
    fetchShipOverview.mockResolvedValue(overview([
      project(),
      project({ projectId: 'p2', projectName: 'API', serverId: 's2', serverName: 'Server Two', tickets: [ticket({ id: 't2', title: 'Rate limiting' })] }),
    ]));
    render(<ShipCockpitPage />, { wrapper: MemoryRouter });
    await screen.findByText('Rate limiting');
    await userEvent.click(screen.getByText('Fix auth redirect loop'));
    // Project header + detail summary appear.
    expect(await screen.findByText('Rewrote the OAuth callback.')).toBeTruthy();
    expect(screen.getByText(/acme\/web/)).toBeTruthy();
    // The other project's ticket left the middle pane.
    expect(screen.queryByText('Rate limiting')).toBeNull();
  });

  it('renders each ticket\'s vote tally instead of a PR icon', async () => {
    fetchShipOverview.mockResolvedValue(overview([
      project({ tickets: [ticket({ id: '1', title: 'Voted ticket', upvotes: 9, downvotes: 4 })] }),
    ]));
    render(<ShipCockpitPage />);
    const row = (await screen.findByText('Voted ticket')).closest('li')!;
    expect(within(row).getByText('9')).toBeTruthy();
    expect(within(row).getByText('4')).toBeTruthy();
    expect(within(row).getByTitle('9 up · 4 down')).toBeTruthy();
  });

  it('shows deploy strip states for the selected project', async () => {
    fetchShipOverview.mockResolvedValue(overview([
      project({
        runningDeploy: { id: 'r', environmentId: 'e', environmentName: 'staging', outcome: 'running', startedAt: '2026-07-19T11:00:00.000Z', finishedAt: null, triggeredByName: 'Kai' },
        lastDeploy: { id: 'l', environmentId: 'e', environmentName: 'prod', outcome: 'success', startedAt: '2026-07-18T11:00:00.000Z', finishedAt: '2026-07-18T11:05:00.000Z', triggeredByName: null },
      }),
    ]));
    render(<ShipCockpitPage />, { wrapper: MemoryRouter });
    await userEvent.click(within(await screen.findByRole('navigation', { name: 'Projects' })).getByRole('button', { name: /Web/ }));
    expect(await screen.findByText(/Deploying to staging/)).toBeTruthy();
  });

  it('shows the last deploy when nothing is running', async () => {
    fetchShipOverview.mockResolvedValue(overview([
      project({
        lastDeploy: { id: 'l', environmentId: 'e', environmentName: 'prod', outcome: 'success', startedAt: '2026-07-18T11:00:00.000Z', finishedAt: '2026-07-18T11:05:00.000Z', triggeredByName: null },
      }),
    ]));
    render(<ShipCockpitPage />, { wrapper: MemoryRouter });
    await userEvent.click(within(await screen.findByRole('navigation', { name: 'Projects' })).getByRole('button', { name: /Web/ }));
    expect(await screen.findByText(/Last deploy/)).toBeTruthy();
    expect(screen.getByText(/prod/)).toBeTruthy();
  });

  it('falls back to All projects when the selected project disappears on refresh', async () => {
    fetchShipOverview.mockResolvedValue(overview([project()]));
    render(<ShipCockpitPage />, { wrapper: MemoryRouter });
    await userEvent.click(within(await screen.findByRole('navigation', { name: 'Projects' })).getByRole('button', { name: /Web/ }));
    expect(await screen.findByText(/acme\/web/)).toBeTruthy();
    fetchShipOverview.mockResolvedValue(overview([]));
    await userEvent.click(screen.getByRole('button', { name: /refresh/i }));
    await waitFor(() => expect(screen.getByText(/Nothing in progress or ready to merge/)).toBeTruthy());
  });

  it('renders loading, error and empty states', async () => {
    fetchShipOverview.mockReturnValue(new Promise(() => {}));
    const { unmount } = render(<ShipCockpitPage />, { wrapper: MemoryRouter });
    expect(screen.getByText(/Loading/)).toBeTruthy();
    unmount();

    fetchShipOverview.mockRejectedValue(new Error('nope'));
    const { unmount: unmount2 } = render(<ShipCockpitPage />, { wrapper: MemoryRouter });
    await waitFor(() => expect(screen.getByText('nope')).toBeTruthy());
    unmount2();

    fetchShipOverview.mockResolvedValue(overview([]));
    render(<ShipCockpitPage />, { wrapper: MemoryRouter });
    await waitFor(() => expect(screen.getByText(/Nothing in progress or ready to merge/)).toBeTruthy());
  });

  describe('deploy queue', () => {
    const queuedProject = (over: Partial<ShipProject> = {}) =>
      project({
        deployQueue: {
          mergedCount: 2,
          environments: [
            { id: 'stg', name: 'staging', queued: 2 },
            { id: 'prod', name: 'production', queued: 3 },
          ],
        },
        ...over,
      });

    it('badges each sidebar project with its queued-for-deploy count (final environment)', async () => {
      fetchShipOverview.mockResolvedValue(overview([queuedProject()]));
      render(<ShipCockpitPage />, { wrapper: MemoryRouter });
      const sidebar = await screen.findByRole('navigation', { name: 'Projects' });
      const badge = within(sidebar).getByTitle('3 tickets queued for deployment');
      expect(badge.textContent).toMatch(/3/);
    });

    it('shows the per-environment queue line on the project card', async () => {
      fetchShipOverview.mockResolvedValue(overview([queuedProject()]));
      render(<ShipCockpitPage />, { wrapper: MemoryRouter });
      expect(await screen.findByText('2 queued for staging · 3 for production')).toBeTruthy();
    });

    it('hides the queue line when nothing is queued anywhere', async () => {
      fetchShipOverview.mockResolvedValue(overview([
        project({
          deployQueue: { mergedCount: 0, environments: [{ id: 'prod', name: 'production', queued: 0 }] },
        }),
      ]));
      render(<ShipCockpitPage />, { wrapper: MemoryRouter });
      await screen.findByText('Fix auth redirect loop');
      expect(screen.queryByText(/queued for/)).toBeNull();
    });

    it('lists a queued-only project (no active tickets) in All-projects mode', async () => {
      fetchShipOverview.mockResolvedValue(overview([
        project(),
        queuedProject({ projectId: 'p2', projectName: 'API', tickets: [] }),
      ]));
      render(<ShipCockpitPage />, { wrapper: MemoryRouter });
      // Its card renders with the queue line and the all-clear ticket list.
      expect(await screen.findByText('2 queued for staging · 3 for production')).toBeTruthy();
      expect(screen.getByText(/All clear — nothing waiting to merge/)).toBeTruthy();
      // And the sidebar row carries the queued badge.
      const sidebar = screen.getByRole('navigation', { name: 'Projects' });
      expect(within(sidebar).getByRole('button', { name: /API/ }).textContent).toMatch(/3/);
    });

    it('falls back to the merged-only phrasing when env config is not mirrored', async () => {
      fetchShipOverview.mockResolvedValue(overview([
        project({ deployQueue: { mergedCount: 2, environments: [] } }),
      ]));
      render(<ShipCockpitPage />, { wrapper: MemoryRouter });
      expect(await screen.findByText('2 merged tickets awaiting deploy')).toBeTruthy();
    });

    const queuedTicket = (over: Partial<import('@/lib/shipOverview').ShipQueuedTicket> = {}) => ({
      id: 'q1',
      title: 'Queued fix',
      status: 'merged',
      prNumber: 101,
      prUrl: 'https://gh/pr/101',
      completedAt: '2026-07-18T10:00:00.000Z',
      ...over,
    });

    it('expands the queue line to list the queued tickets per environment', async () => {
      fetchShipOverview.mockResolvedValue(overview([
        project({
          deployQueue: {
            mergedCount: 1,
            mergedTickets: [queuedTicket()],
            environments: [
              { id: 'stg', name: 'staging', queued: 1, tickets: [queuedTicket()] },
              {
                id: 'prod',
                name: 'production',
                queued: 2,
                tickets: [
                  queuedTicket(),
                  queuedTicket({ id: 'q2', title: 'On staging already', status: 'deployed:stg', prNumber: 102, prUrl: 'https://gh/pr/102' }),
                ],
              },
            ],
          },
        }),
      ]));
      render(<ShipCockpitPage />, { wrapper: MemoryRouter });
      const toggle = await screen.findByText('1 queued for staging · 2 for production');
      expect(toggle.closest('button')).toBeTruthy();
      await userEvent.click(toggle);
      const panel = screen.getByTestId('deploy-queue-details');
      // Both environment sections, each listing exactly what a deploy would promote.
      expect(within(panel).getByText('staging')).toBeTruthy();
      expect(within(panel).getByText('production')).toBeTruthy();
      expect(within(panel).getAllByText('Queued fix')).toHaveLength(2);
      expect(within(panel).getByText('On staging already')).toBeTruthy();
      // PR links open the ticket's pull request…
      const pr = within(panel).getByRole('link', { name: '#102' });
      expect(pr.getAttribute('href')).toBe('https://gh/pr/102');
      // …and a ticket already on an earlier environment says so.
      expect(within(panel).getByText('on staging')).toBeTruthy();
      // Toggles closed again.
      await userEvent.click(toggle);
      expect(screen.queryByTestId('deploy-queue-details')).toBeNull();
    });

    it('expands the merged-only fallback to its ticket list', async () => {
      fetchShipOverview.mockResolvedValue(overview([
        project({ deployQueue: { mergedCount: 1, mergedTickets: [queuedTicket()], environments: [] } }),
      ]));
      render(<ShipCockpitPage />, { wrapper: MemoryRouter });
      await userEvent.click(await screen.findByText('1 merged ticket awaiting deploy'));
      const panel = screen.getByTestId('deploy-queue-details');
      expect(within(panel).getByText('Queued fix')).toBeTruthy();
      expect(within(panel).getByRole('link', { name: '#101' }).getAttribute('href')).toBe('https://gh/pr/101');
    });

    it('shows per-section totals and a "Show more" pager when the BE capped the list', async () => {
      // Real-data scale: 403 queued, BE ships only the newest 2 (cap stand-in).
      fetchShipOverview.mockResolvedValue(overview([
        project({
          deployQueue: {
            mergedCount: 0,
            mergedTickets: [],
            environments: [
              {
                id: 'beta',
                name: 'homepage - beta',
                queued: 403,
                tickets: [queuedTicket(), queuedTicket({ id: 'q2', title: 'Second' })],
              },
            ],
          },
        }),
      ]));
      render(<ShipCockpitPage />, { wrapper: MemoryRouter });
      await userEvent.click(await screen.findByText('403 queued for homepage - beta'));
      const panel = screen.getByTestId('deploy-queue-details');
      expect(within(panel).getByText('403 queued')).toBeTruthy();
      expect(within(panel).getByRole('button', { name: 'Show 401 more' })).toBeTruthy();
    });

    it('"Show more" fetches the next page from the BE and appends it', async () => {
      fetchShipOverview.mockResolvedValue(overview([
        project({
          deployQueue: {
            mergedCount: 0,
            mergedTickets: [],
            environments: [
              {
                id: 'beta',
                name: 'homepage - beta',
                queued: 3,
                tickets: [queuedTicket(), queuedTicket({ id: 'q2', title: 'Second' })],
              },
            ],
          },
        }),
      ]));
      fetchDeployQueuePage.mockResolvedValue({
        total: 3,
        offset: 2,
        tickets: [queuedTicket({ id: 'q3', title: 'Paged-in third', prNumber: 103, prUrl: 'https://gh/pr/103' })],
      });
      render(<ShipCockpitPage />, { wrapper: MemoryRouter });
      await userEvent.click(await screen.findByText('3 queued for homepage - beta'));
      const panel = screen.getByTestId('deploy-queue-details');
      await userEvent.click(within(panel).getByRole('button', { name: 'Show 1 more' }));
      // Offset = tickets already shown; environmentId = the section's env.
      expect(fetchDeployQueuePage).toHaveBeenCalledWith('s1', 'p1', 'beta', 2);
      expect(await within(panel).findByText('Paged-in third')).toBeTruthy();
      // Everything shown — the pager is gone.
      expect(within(panel).queryByRole('button', { name: /Show .* more/ })).toBeNull();
    });

    it('pages the merged-only fallback with a null environment id', async () => {
      fetchShipOverview.mockResolvedValue(overview([
        project({ deployQueue: { mergedCount: 2, mergedTickets: [queuedTicket()], environments: [] } }),
      ]));
      fetchDeployQueuePage.mockResolvedValue({ total: 2, offset: 1, tickets: [queuedTicket({ id: 'q2', title: 'Second merged' })] });
      render(<ShipCockpitPage />, { wrapper: MemoryRouter });
      await userEvent.click(await screen.findByText('2 merged tickets awaiting deploy'));
      const panel = screen.getByTestId('deploy-queue-details');
      await userEvent.click(within(panel).getByRole('button', { name: 'Show 1 more' }));
      expect(fetchDeployQueuePage).toHaveBeenCalledWith('s1', 'p1', null, 1);
      expect(await within(panel).findByText('Second merged')).toBeTruthy();
    });

    it('keeps the pager and surfaces an error when the page fetch fails', async () => {
      fetchShipOverview.mockResolvedValue(overview([
        project({
          deployQueue: {
            mergedCount: 0,
            mergedTickets: [],
            environments: [{ id: 'beta', name: 'homepage - beta', queued: 2, tickets: [queuedTicket()] }],
          },
        }),
      ]));
      fetchDeployQueuePage.mockRejectedValue(new Error('nope'));
      render(<ShipCockpitPage />, { wrapper: MemoryRouter });
      await userEvent.click(await screen.findByText('2 queued for homepage - beta'));
      const panel = screen.getByTestId('deploy-queue-details');
      await userEvent.click(within(panel).getByRole('button', { name: 'Show 1 more' }));
      expect(await within(panel).findByText(/Couldn't load more/)).toBeTruthy();
      expect(within(panel).getByRole('button', { name: 'Show 1 more' })).toBeTruthy();
    });

    it('keeps a pre-ticket-list (counts-only) payload as a plain, non-expandable line', async () => {
      fetchShipOverview.mockResolvedValue(overview([queuedProject()]));
      render(<ShipCockpitPage />, { wrapper: MemoryRouter });
      const line = await screen.findByText('2 queued for staging · 3 for production');
      expect(line.closest('button')).toBeNull();
      await userEvent.click(line);
      expect(screen.queryByTestId('deploy-queue-details')).toBeNull();
    });

    it('renders nothing queue-related for a pre-deploy-queue BE payload', async () => {
      fetchShipOverview.mockResolvedValue(overview([project()]));
      render(<ShipCockpitPage />, { wrapper: MemoryRouter });
      await screen.findByText('Fix auth redirect loop');
      expect(screen.queryByText(/queued/)).toBeNull();
      expect(screen.queryByText(/awaiting deploy/)).toBeNull();
    });
  });

  // Deploys started from a workspace tab (or by a teammate) must show up here
  // without a manual refresh: the page silently re-fetches the BE aggregate on
  // an interval, so the "Deploying to …" strip appears and later flips to the
  // terminal "Last deploy" line on its own.
  it('silently polls the overview so deploy state stays current', async () => {
    vi.useFakeTimers();
    try {
      fetchShipOverview.mockResolvedValue(overview([project()]));
      const { unmount } = render(<ShipCockpitPage />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(fetchShipOverview).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(fetchShipOverview).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(fetchShipOverview).toHaveBeenCalledTimes(3);

      // Unmount stops the poll — no timer leak keeps hitting the BE.
      unmount();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(fetchShipOverview).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('refresh indicator', () => {
    it('spins the refresh icon and disables the button while a refresh is in flight', async () => {
      fetchShipOverview.mockResolvedValue(overview([project()]));
      render(<ShipCockpitPage />, { wrapper: MemoryRouter });
      await screen.findByText('Fix auth redirect loop');

      const button = screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement;
      expect(button.getAttribute('aria-busy')).toBe('false');
      expect(button.querySelector('.animate-spin')).toBeNull();

      let resolveRefetch: (v: ShipOverview) => void = () => {};
      fetchShipOverview.mockReturnValue(new Promise<ShipOverview>((res) => { resolveRefetch = res; }));
      await userEvent.click(button);
      expect(button.getAttribute('aria-busy')).toBe('true');
      expect(button.disabled).toBe(true);
      expect(button.querySelector('.animate-spin')).toBeTruthy();

      await act(async () => { resolveRefetch(overview([project()])); });
      await waitFor(() => expect(button.getAttribute('aria-busy')).toBe('false'));
      expect(button.disabled).toBe(false);
      expect(button.querySelector('.animate-spin')).toBeNull();
    });
  });

  describe('created-by filter', () => {
    it('lists every distinct creator (sorted, including in-progress tickets) plus Everyone', async () => {
      fetchShipOverview.mockResolvedValue(overview([
        project({ tickets: [
          ticket({ id: 't1', createdByName: 'Kai' }),
          ticket({ id: 't2', title: 'WIP by Zoe', status: 'in_progress', createdByName: 'Zoe', pr: null }),
          ticket({ id: 't3', title: 'Legacy', createdByName: null }),
        ] }),
        project({ projectId: 'p2', projectName: 'API', serverId: 's2', serverName: 'Server Two',
          tickets: [ticket({ id: 't4', title: 'By Max', createdByName: 'Max' })] }),
      ]));
      render(<ShipCockpitPage />, { wrapper: MemoryRouter });
      await screen.findByText('Fix auth redirect loop');
      const select = screen.getByRole('combobox', { name: 'Filter by creator' }) as HTMLSelectElement;
      expect(Array.from(select.options).map((o) => o.textContent)).toEqual(['Everyone', 'Kai', 'Max', 'Zoe']);
    });

    it('filters ticket rows to the selected creator and hides projects with no matches', async () => {
      fetchShipOverview.mockResolvedValue(overview([
        project({ tickets: [ticket({ id: 't1', title: 'By Kai', createdByName: 'Kai' })] }),
        project({ projectId: 'p2', projectName: 'API', serverId: 's2', serverName: 'Server Two',
          tickets: [ticket({ id: 't2', title: 'By Max', createdByName: 'Max' })] }),
      ]));
      render(<ShipCockpitPage />, { wrapper: MemoryRouter });
      await screen.findByText('By Kai');
      fireEvent.change(screen.getByRole('combobox', { name: 'Filter by creator' }), { target: { value: 'Max' } });
      expect(screen.queryByText('By Kai')).toBeNull();
      expect(screen.getByText('By Max')).toBeTruthy();
      // The whole Web card disappears — not just its rows.
      expect(screen.queryByText('acme/web')).toBeNull();

      fireEvent.change(screen.getByRole('combobox', { name: 'Filter by creator' }), { target: { value: '' } });
      expect(screen.getByText('By Kai')).toBeTruthy();
      expect(screen.getByText('By Max')).toBeTruthy();
    });

    it('shows an empty-state note when the creator has no visible tickets', async () => {
      fetchShipOverview.mockResolvedValue(overview([
        project({ tickets: [
          ticket({ id: 't1', createdByName: 'Kai' }),
          // Zoe only has in-progress work, which All-projects mode hides.
          ticket({ id: 't2', title: 'WIP by Zoe', status: 'in_progress', createdByName: 'Zoe', pr: null }),
        ] }),
      ]));
      render(<ShipCockpitPage />, { wrapper: MemoryRouter });
      await screen.findByText('Fix auth redirect loop');
      fireEvent.change(screen.getByRole('combobox', { name: 'Filter by creator' }), { target: { value: 'Zoe' } });
      expect(screen.queryByText('Fix auth redirect loop')).toBeNull();
      expect(screen.getByText(/No tickets created by Zoe/)).toBeTruthy();
    });

    it('applies to the selected project view too', async () => {
      fetchShipOverview.mockResolvedValue(overview([
        project({ tickets: [
          ticket({ id: 't1', title: 'By Kai', createdByName: 'Kai' }),
          ticket({ id: 't2', title: 'By Max', createdByName: 'Max' }),
        ] }),
      ]));
      render(<ShipCockpitPage />, { wrapper: MemoryRouter });
      await userEvent.click(within(await screen.findByRole('navigation', { name: 'Projects' })).getByRole('button', { name: /Web/ }));
      fireEvent.change(screen.getByRole('combobox', { name: 'Filter by creator' }), { target: { value: 'Kai' } });
      expect(screen.getByText('By Kai')).toBeTruthy();
      expect(screen.queryByText('By Max')).toBeNull();
    });
  });
});
