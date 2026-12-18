// @vitest-environment jsdom
/**
 * The Overview tab: the project at a glance. Figures come from the same
 * derivation the Server Dashboard uses; every figure and row is a way into
 * the tool that lists it; the quick actions are the tools' own entry points.
 *
 * The page no longer draws a fixed Business row, a fixed Work row and two
 * fixed panels. Every one of those is now a CARD its tool declares, so what
 * the page shows follows from which tools this user has on their strip for
 * this project, and in which order they dragged the cards — both read from
 * the persisted pane layout. The figures below are the same figures; what
 * these tests also have to pin down is that a tool nobody enabled says
 * nothing, and that an arrangement survives.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, within, act } from '@testing-library/react';
import {
  OFFERED_TOOL_IDS, isOfferedTool, useAppStore, useChannelStore, useChatDockStore, useConnectionStore, useJobStore,
  useProjectStore, useTabStore, useTodoStore, type ProjectPaneLayout,
} from '@runhq/ui';

const traffic = { projectId: 'p1', visits: 1234, visitsByDay: [600, 634], revenue: [{ currency: 'USD', amount: 4200 }] };
const business = {
  projectId: 'p1',
  revenue: [{ currency: 'USD', amount: 4200 }],
  previousRevenue: [{ currency: 'USD', amount: 3000 }],
  subscriptions: [{ currency: 'USD', mrr: 1500, mrrAtStart: 1200, active: 30, activeAtStart: 25 }],
  users: { total: 812, newInWindow: 40, newInPreviousWindow: 20, activeInWindow: 210, accounts: 33 },
  requests: { open: 7, newInWindow: 3 },
  previousVisits: 1000,
};
let dashboardState: Record<string, unknown> = {};
vi.mock('../dashboard/useServerDashboard', () => ({
  useServerDashboard: () => dashboardState,
}));
type SdkEntry = { projectId: string; lastSeenAt: string | null; host: string | null; appTokenLastSeenAt?: string | null };
/**
 * The mocked aggregate. `sdk` is the project's SDK verdict: an entry, or
 * `null` for "verdicts carried, none for this project" (no widget); left
 * out, the answer carries no verdict list at all, as an older API's would.
 */
const answered = (over: Partial<typeof business> | null = {}, sdk?: SdkEntry | null) => {
  const b = over === null ? undefined : { ...business, ...over };
  dashboardState = {
    loading: false,
    error: null,
    dashboard: { from: '2026-08-18', to: '2026-09-16', days: ['2026-09-15', '2026-09-16'], projects: [traffic], business: b ? [b] : [] },
    byProject: new Map([['p1', traffic]]),
    businessByProject: new Map(b ? [['p1', b]] : []),
    supportAgentByProject: new Map(),
    ...(sdk === undefined ? {} : { sdkByProject: new Map(sdk ? [['p1', sdk]] : []) }),
  };
};
vi.mock('@/pages/home/dashboard/Sparkline', () => ({ Sparkline: () => <svg data-testid="sparkline" /> }));

import { OverviewView } from './OverviewView';

const NOW = Date.now();
const job = (id: string, status: string, name: string, extra: Record<string, unknown> = {}) =>
  ({ id, projectId: 'p1', status, name, createdAt: NOW - 60_000, updatedAt: NOW - 30_000, ...extra }) as any;
const todo = (id: string, status: string, title: string, extra: Record<string, unknown> = {}) =>
  ({ id, channelId: 'todo1', status, title, createdAt: NOW - 120_000, updatedAt: NOW - 100_000, isArchived: false, gitBranch: null, ...extra }) as any;

beforeEach(() => {
  answered();
  useConnectionStore.setState({ serverId: 's1' } as any);
  useProjectStore.setState({
    projects: new Map([['p1', { id: 'p1', name: 'Webapp', sortOrder: 0, baseBranch: 'main', github: { repoOwner: 'acme', repoName: 'webapp' }, deployConfig: { environments: [{ id: 'e1', name: 'staging', branch: 'main' }] } } as any]]),
    selectedProjectId: 'p1',
  } as any);
  useChannelStore.setState({
    channels: new Map([['todo1', { id: 'todo1', projectId: 'p1', type: 'todo', name: 'Todo', enabledFeatures: [], sortOrder: 0 } as any]]),
  } as any);
  useJobStore.setState({
    jobs: new Map([
      ['j1', job('j1', 'needs_help', 'Fix login')],
      ['j2', job('j2', 'working', 'Refactor auth')],
      ['j3', job('j3', 'completed', 'Old job', { closedAt: NOW - 10_000 })],
    ]),
    selectedJobId: null,
    quickTaskProjectId: null,
  } as any);
  useTodoStore.setState({
    todos: new Map([
      ['t1', todo('t1', 'pending', 'Write docs')],
      ['t2', todo('t2', 'done', 'Ship the thing', { gitBranch: 'ticket-t2' })],
      ['t3', todo('t3', 'merged', 'Merged, not deployed', { gitBranch: 'ticket-t3' })],
    ]),
    todoIndex: null,
    createTaskRequest: null,
    viewTaskRequest: null,
  } as any);
  useTabStore.setState({ layouts: {} } as any);
  useTabStore.getState().setSaver(null);
  useChatDockStore.getState().clearAll();
});
afterEach(() => cleanup());

const renderView = (onSelectJob = vi.fn()) => ({ onSelectJob, ...render(<OverviewView projectId="p1" onSelectJob={onSelectJob} />) });

/** The one grid the page draws — every tool's cards, in this user's order. */
const grid = () => within(screen.getByLabelText('Dashboard cards'));

/**
 * This user's saved layout for p1 — which is BOTH what "enabled" means (the
 * strip) and where a dragged card order is kept. Until it has hydrated the
 * page shows the defaults and refuses to persist an order, so any test about
 * either has to say what the layout is. Unless told otherwise, a user who has
 * added every tool the library offers: the defaults leave the CRM and Deploy
 * in the library, and most figures here are theirs.
 */
const EVERY_TOOL = [...OFFERED_TOOL_IDS];

/**
 * Whether the tools whose figures the business tiles draw — Sales & Support
 * (users, active users, requests) and Marketing (traffic) — are offered. Both
 * are parked today, so the tiles' tests wait for them, and come back on their
 * own the moment either is unparked.
 */
const businessOffered = isOfferedTool('users') && isOfferedTool('marketing');
const hydrate = (over: Partial<ProjectPaneLayout> = {}) => {
  const layout: ProjectPaneLayout = {
    selection: { kind: 'tab', tab: 'overview' },
    stripTabs: EVERY_TOOL,
    stripArranged: true,
    ...over,
  };
  act(() => useTabStore.getState().hydrate('p1', layout));
};

/** The cards on the page, left to right — the ids, in DOM order. */
const cardOrder = () =>
  [...screen.getByLabelText('Dashboard cards').querySelectorAll('[data-testid^="dashboard-card-"]')]
    .map((el) => el.getAttribute('data-testid')!.slice('dashboard-card-'.length));

/** jsdom's DragEvent carries no dataTransfer; a real dragstart always does. */
const dragPayload = () => ({ dataTransfer: { effectAllowed: '', setData: vi.fn(), getData: () => '' } });

const card = (id: string) => screen.getByTestId(`dashboard-card-${id}`);

describe('OverviewView', () => {
  it('names the project and its repo, and shows the work figures the dashboard derives', () => {
    hydrate();
    renderView();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Webapp');
    expect(screen.getByText('acme/webapp')).toBeTruthy();
    // Each work figure is its tool's card now, so it is found the way a user
    // finds it: by what the figure says it opens.
    expect(screen.getByTitle('See open tickets').textContent).toContain('Open tickets');
    expect(screen.getByTitle('See open tickets').textContent).toContain('3');
    expect(screen.getByTitle('Tickets waiting on a merge decision').textContent).toContain('1');
    expect(screen.getByTitle('Open the Jobs tab').textContent).toContain('Active jobs');
    expect(screen.getByTitle('Open the Jobs tab').textContent).toContain('2');
    expect(screen.getByTitle('1 need help')).toBeTruthy();
    expect(screen.getByTitle('Tickets merged but not yet deployed').textContent).toContain('1');
  });

  /**
   * Regression: the tile counted the loaded ROWS. A lean hydration keeps rows
   * for the active todos and only the most recent slice of settled history, and
   * `merged` is settled — so the merged tickets this figure exists to chase are
   * exactly the ones most likely to be missing a row. The Deploy tab badge
   * counts the same predicate from the index, so the two disagreed on screen.
   */
  it('counts merged tickets the lean hydration left as index entries', () => {
    const entry = (id: string, status: string) =>
      ({ id, channelId: 'todo1', status, isArchived: false, updatedAt: NOW - 100_000, gitBranch: null, sourceType: 'native' }) as any;
    useTodoStore.setState({
      // One merged ticket still has its row; two older ones are index-only.
      todos: new Map([['t3', todo('t3', 'merged', 'Merged, not deployed', { gitBranch: 'ticket-t3' })]]),
      todoIndex: new Map([
        ['t3', entry('t3', 'merged')],
        ['t4', entry('t4', 'merged')],
        ['t5', entry('t5', 'merged')],
        ['t6', entry('t6', 'deployed:e1')],
      ]),
    } as any);
    hydrate();
    renderView();
    expect(screen.getByTitle('Tickets merged but not yet deployed').textContent).toContain('3');
  });

  it('draws no figure for a parked tool — Revenue, Marketing and Sales & Support are not offered', () => {
    hydrate();
    renderView();
    for (const [key, tool] of [['revenue', 'revenue'], ['mrr', 'revenue'], ['traffic', 'marketing'], ['users', 'users'], ['activeUsers', 'users'], ['requests', 'users']] as const) {
      if (!isOfferedTool(tool)) expect(screen.queryByTestId(`business-${key}`)).toBeNull();
    }
  });

  it.runIf(!businessOffered)('says nothing of a failed business read it would draw nothing from', () => {
    dashboardState = { loading: false, error: 'network down', dashboard: null, byProject: new Map(), businessByProject: null, supportAgentByProject: new Map() };
    hydrate();
    renderView();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTitle('Open the Jobs tab')).toBeTruthy();
  });

  it('lists what needs a human and opens it', () => {
    const { onSelectJob } = renderView();
    const needsHelp = within(screen.getByText('Needs your help').closest('div')!.parentElement!);
    fireEvent.click(needsHelp.getByRole('button', { name: /Fix login/ }));
    expect(onSelectJob).toHaveBeenCalledWith('j1');
    const review = within(screen.getByText('Awaiting review', { selector: 'h3' }).closest('div')!.parentElement!);
    fireEvent.click(review.getByRole('button', { name: /Ship the thing/ }));
    expect(useTodoStore.getState().viewTaskRequest).toEqual({ todoId: 't2' });
  });

  it('every figure opens the tool that lists it', () => {
    hydrate();
    renderView();
    fireEvent.click(screen.getByTitle('See open tickets'));
    expect(useTabStore.getState().getLayout('p1').selection).toEqual({ kind: 'tab', tab: 'todo' });
    fireEvent.click(screen.getByTitle('Open the Jobs tab'));
    expect(useTabStore.getState().getLayout('p1').selection).toEqual({ kind: 'tab', tab: 'jobs' });
    fireEvent.click(screen.getByTitle('Tickets merged but not yet deployed'));
    expect(useTabStore.getState().getLayout('p1').selection).toEqual({ kind: 'tab', tab: 'deploy' });
  });

  it('quick actions are the tools\' own entry points', () => {
    renderView();
    fireEvent.click(screen.getByRole('button', { name: 'New job' }));
    expect(useJobStore.getState().quickTaskProjectId).toBe('p1');
    fireEvent.click(screen.getByRole('button', { name: 'New ticket' }));
    expect(useTodoStore.getState().createTaskRequest).toEqual({ channelId: 'todo1', initialDescription: '' });
    fireEvent.click(screen.getByRole('button', { name: 'Deploy' }));
    expect(useTabStore.getState().getLayout('p1').selection).toEqual({ kind: 'tab', tab: 'deploy' });
    fireEvent.click(screen.getByRole('button', { name: 'Ask the assistant' }));
    expect(useChatDockStore.getState()).toMatchObject({ open: true, view: { kind: 'new' }, newChatProjectId: 'p1' });
  });

  it('shows the project\'s recent activity, newest first', () => {
    renderView();
    const rows = within(screen.getByText('Recent activity').closest('div')!.parentElement!).getAllByRole('button');
    const text = rows.map((r) => r.textContent);
    expect(text[0]).toContain('Job completed: Old job');
    expect(text.some((t) => t?.includes('Task added: Write docs'))).toBe(true);
  });

  /**
   * The motivating bug. Every figure here used to be hardcoded into the page,
   * so a project whose owner had never enabled Revenue was still asked about
   * its MRR — and there was nowhere to go to make it stop. A card is its
   * tool's, and a tool that is not on this user's strip for this project says
   * nothing at all.
   */
  it('says nothing about a tool this user does not have on their strip', () => {
    hydrate({ stripTabs: EVERY_TOOL.filter((t) => t !== 'users') });
    renderView();
    expect(screen.queryByTestId('business-users')).toBeNull();
    expect(screen.queryByTestId('business-requests')).toBeNull();
    // Only the CRM went quiet: the tools that ARE on the strip still speak,
    // figures and panels alike.
    expect(screen.getByTitle('See open tickets')).toBeTruthy();
    expect(screen.getByTitle('Open the Jobs tab')).toBeTruthy();
    expect(screen.getByText('Needs your help')).toBeTruthy();
  });

  it('brings a tool\'s cards back the moment the tool is enabled again', () => {
    hydrate({ stripTabs: EVERY_TOOL.filter((t) => t !== 'jobs') });
    renderView();
    expect(screen.queryByTitle('Open the Jobs tab')).toBeNull();
    // The tool library and the chat agent's `enable_tool` both do exactly
    // this — put the tool back on the strip — and nothing else.
    hydrate({ stripTabs: EVERY_TOOL });
    expect(screen.getByTitle('Open the Jobs tab')).toBeTruthy();
    expect(screen.getByText('Needs your help')).toBeTruthy();
  });


  it('draws the cards in the order this user arranged them, not the catalog\'s', () => {
    hydrate({
      stripTabs: ['overview', 'todo', 'jobs'],
      dashboardCards: ['jobs:needsHelp', 'jobs:active', 'todo:reviewList', 'todo:review', 'todo:open'],
    });
    renderView();
    expect(cardOrder()).toEqual(['jobs:needsHelp', 'jobs:active', 'todo:reviewList', 'todo:review', 'todo:open']);
  });

  /**
   * A card the saved order has never heard of — a tool enabled after the last
   * drag, or one this release added — goes back where the CATALOG put it:
   * before the first card declared after it that is already placed. Appending
   * it (which is what the tab lists do) would drop `todo:review`, a metric,
   * after a half-page panel, and the grid would stop reading as rows of
   * like-sized things.
   */
  it('slots a card the saved order never named at its catalog place, not at the end', () => {
    hydrate({
      stripTabs: ['overview', 'todo', 'jobs'],
      dashboardCards: ['jobs:active', 'todo:open', 'jobs:needsHelp', 'todo:reviewList'],
    });
    renderView();
    expect(cardOrder()).toEqual(['todo:review', 'jobs:active', 'todo:open', 'jobs:needsHelp', 'todo:reviewList']);
  });

  it('dragging a card into a new place saves the cards in that order', () => {
    hydrate({ stripTabs: ['overview', 'todo', 'jobs'] });
    renderView();
    expect(cardOrder()).toEqual(['todo:open', 'todo:review', 'jobs:active', 'jobs:needsHelp', 'todo:reviewList']);

    fireEvent.dragStart(card('jobs:active'), dragPayload());
    fireEvent.dragEnter(card('todo:open'), dragPayload());
    expect(useTabStore.getState().getDashboardCards('p1')).toEqual([]); // nothing persists mid-drag
    fireEvent.drop(card('todo:open'), dragPayload());
    fireEvent.dragEnd(card('jobs:active'));

    const moved = ['jobs:active', 'todo:open', 'todo:review', 'jobs:needsHelp', 'todo:reviewList'];
    // Rearranged on screen at once, and the same order is what was saved.
    expect(cardOrder()).toEqual(moved);
    expect(useTabStore.getState().getDashboardCards('p1')).toEqual(moved);
  });

  /**
   * A pane layout hydrates lazily, one project at a time. Before this
   * project's has landed the page still has cards to draw — the defaults —
   * but committing an order then would write the DEFAULT arrangement down as
   * if the user had chosen it, and the one they really made would never come
   * back. So nothing is draggable until the layout is there.
   */
  it('draws the default cards before the layout has hydrated, and lets nothing be dragged', () => {
    renderView();
    expect(screen.getByTitle('See open tickets')).toBeTruthy();
    // The CRM is not a default tool: it waits in the library, and so do its figures.
    expect(screen.queryByTestId('business-users')).toBeNull();
    const dashboard = screen.getByLabelText('Dashboard cards');
    // The default tools' cards are there, in the catalog's own order — which
    // is what "the defaults" means — and not one of them can be picked up.
    expect(cardOrder()).toEqual(['todo:open', 'todo:review', 'jobs:active', 'deploy:awaiting', 'jobs:needsHelp', 'todo:reviewList']);
    expect(dashboard.querySelectorAll('[draggable]')).toHaveLength(0);
    expect(useTabStore.getState().layouts.p1).toBeUndefined();
  });
});
