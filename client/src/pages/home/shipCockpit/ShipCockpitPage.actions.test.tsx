// @vitest-environment jsdom
/**
 * Workspace-action wiring: enrichment fetches, audit chips, merge, session
 * transcript, deploy trigger and unreachable-server handling. The BE overview
 * and every workspace call are mocked; the components under test are real.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { GithubApiError } from '@/api/githubApi';
import type { ShipAudit, ShipOverview, ShipProject, ShipTicket } from '@/lib/shipOverview';

const fetchShipOverview = vi.fn();
vi.mock('@/lib/shipOverview', () => ({ fetchShipOverview: () => fetchShipOverview() }));

const conn = {
  serverUrl: 'https://ws.test',
  buildUrl: (p: string) => `https://ws.test${p}`,
  getHeaders: () => ({}),
};
const getWorkspaceConn = vi.fn();
vi.mock('@/lib/serverSessions', () => ({
  getWorkspaceConn: (...a: unknown[]) => getWorkspaceConn(...a),
  resetWorkspaceConnCache: vi.fn(),
}));

const fetchProjectPulls = vi.fn();
const fetchProjectAudits = vi.fn();
const fetchProjectJobs = vi.fn();
const fetchJobTranscript = vi.fn();
const fetchTank = vi.fn();
const mergeProjectPull = vi.fn();
const triggerDeploy = vi.fn();
const rejectTodo = vi.fn();
const cancelTodo = vi.fn();
const fixAuditIssues = vi.fn();
const resolvePullConflicts = vi.fn();
vi.mock('@/lib/workspaceShip', () => ({
  fetchProjectPulls: (...a: unknown[]) => fetchProjectPulls(...a),
  fetchProjectAudits: (...a: unknown[]) => fetchProjectAudits(...a),
  fetchProjectJobs: (...a: unknown[]) => fetchProjectJobs(...a),
  fetchJobTranscript: (...a: unknown[]) => fetchJobTranscript(...a),
  fetchTank: (...a: unknown[]) => fetchTank(...a),
  mergeProjectPull: (...a: unknown[]) => mergeProjectPull(...a),
  triggerDeploy: (...a: unknown[]) => triggerDeploy(...a),
  rejectTodo: (...a: unknown[]) => rejectTodo(...a),
  cancelTodo: (...a: unknown[]) => cancelTodo(...a),
  fixAuditIssues: (...a: unknown[]) => fixAuditIssues(...a),
  resolvePullConflicts: (...a: unknown[]) => resolvePullConflicts(...a),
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

const pull = (over: Record<string, unknown> = {}) => ({
  number: 12, title: 'Fix auth', state: 'open', isDraft: false, author: 'octo',
  headRef: 'b12', baseRef: 'main', url: 'https://gh/pr/12', ...over,
});

const audit = (over: Record<string, unknown> = {}) => ({
  id: 'a1', projectId: 'p1', prNumber: 12, status: 'completed', verdict: 'pass',
  summary: 'Looks solid.', issues: [], error: null, trigger: 'auto', jobId: 'j1',
  headRef: 'b12', model: null, createdAt: 1, updatedAt: 2, ...over,
});

// Mirrored audit shape carried by the overview payload (ShipAudit).
const shipAudit = (over: Partial<ShipAudit> = {}): ShipAudit => ({
  status: 'completed', verdict: 'pass', issueCount: 0, summary: null, ...over,
});

// The cockpit renders router links (View job), so tests mount it in a router.
const renderPage = () => render(<ShipCockpitPage />, { wrapper: MemoryRouter });

async function renderSelected(projects: ShipProject[] = [project()]) {
  fetchShipOverview.mockResolvedValue({ projects } satisfies ShipOverview);
  renderPage();
  const sidebar = await screen.findByRole('navigation', { name: 'Projects' });
  fireEvent.click(within(sidebar).getByRole('button', { name: /Web/ }));
}

beforeEach(() => {
  vi.clearAllMocks();
  getWorkspaceConn.mockResolvedValue(conn);
  fetchProjectPulls.mockResolvedValue([pull()]);
  fetchProjectAudits.mockResolvedValue([audit()]);
  fetchProjectJobs.mockResolvedValue([{ id: 'j1', todoId: 't1', channelId: 'agent_ch1', createdAt: 5 }]);
  fetchTank.mockResolvedValue({ id: 'p1', deployConfig: { environments: [{ id: 'e1', name: 'staging' }] } });
  fetchJobTranscript.mockResolvedValue([
    { id: 'm0', role: 'system', content: 'internal system prompt' },
    { id: 'm1', role: 'assistant', content: 'Running tests', senderName: 'Coder' },
    { id: 'm2', role: 'user', content: 'looks good' },
  ]);
  mergeProjectPull.mockResolvedValue({ merged: true, message: 'ok' });
  triggerDeploy.mockResolvedValue({ id: 'drun_1' });
  rejectTodo.mockResolvedValue({ id: 't1', status: 'cancelled' });
  cancelTodo.mockResolvedValue({ id: 't1', status: 'cancelled' });
  fixAuditIssues.mockResolvedValue({ jobId: 'j1', channelId: 'agent_ch1', dispatched: true });
});
afterEach(() => cleanup());

describe('ShipCockpit — All-projects mode', () => {
  it('shows only ready-to-merge tickets, each with a working Merge button (session minted on click, no enrichment)', async () => {
    fetchShipOverview.mockResolvedValue({
      projects: [
        project({
          tickets: [
            ticket({ id: 'ready', title: 'Ready one', status: 'done' }),
            ticket({ id: 'wip', title: 'Work in progress', status: 'in_progress', pr: null }),
          ],
        }),
      ],
    } satisfies ShipOverview);
    renderPage();

    // In-progress ticket is hidden in All-projects mode; the ready one shows.
    expect(await screen.findByText('Ready one')).toBeTruthy();
    expect(screen.queryByText('Work in progress')).toBeNull();

    // No enrichment was fetched (we didn't select a project / wake the server).
    expect(getWorkspaceConn).not.toHaveBeenCalled();
    expect(fetchProjectPulls).not.toHaveBeenCalled();

    // The Merge button works: clicking mints the session on demand and merges
    // with the head branch carried by the overview payload.
    const mergeBtn = (await screen.findAllByRole('button', { name: 'Merge' }))[0];
    fireEvent.click(mergeBtn);
    await waitFor(() => expect(getWorkspaceConn).toHaveBeenCalledWith('s1'));
    await waitFor(() =>
      expect(mergeProjectPull).toHaveBeenCalledWith(conn, 'p1', 12, 'merge', { baseRef: undefined, headRef: 'b12' }),
    );
    expect(await screen.findByText(/merged ✓/)).toBeTruthy();
  });

  it('rejects a ticket from the [...] menu via a two-step confirm, minting the session on click', async () => {
    fetchShipOverview.mockResolvedValue({ projects: [project({ tickets: [ticket({ id: 'rej', title: 'Reject me', status: 'done' })] })] } satisfies ShipOverview);
    renderPage();
    await screen.findByText('Reject me');

    // Open the overflow menu, pick Reject — still no network (confirm pending).
    fireEvent.click((await screen.findAllByRole('button', { name: 'Ticket actions' }))[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
    expect(rejectTodo).not.toHaveBeenCalled();

    // Confirm fires the reject; session is minted on demand for that server.
    fireEvent.click(await screen.findByRole('button', { name: /Reject\?/ }));
    await waitFor(() => expect(getWorkspaceConn).toHaveBeenCalledWith('s1'));
    await waitFor(() => expect(rejectTodo).toHaveBeenCalledWith(conn, 'rej'));
    // Overview refetched after the reject.
    expect(fetchShipOverview.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('arming reject in the menu then backing out makes no request', async () => {
    fetchShipOverview.mockResolvedValue({ projects: [project({ tickets: [ticket({ id: 'x', title: 'Keep me', status: 'done' })] })] } satisfies ShipOverview);
    renderPage();
    await screen.findByText('Keep me');
    fireEvent.click((await screen.findAllByRole('button', { name: 'Ticket actions' }))[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
    fireEvent.click(await screen.findByRole('button', { name: /Cancel reject/ }));
    expect(rejectTodo).not.toHaveBeenCalled();
    expect(cancelTodo).not.toHaveBeenCalled();
  });

  it('cancels a ticket (plain withdrawal, no rejected stamp) from the [...] menu', async () => {
    fetchShipOverview.mockResolvedValue({ projects: [project({ tickets: [ticket({ id: 'wd', title: 'Withdraw me', status: 'done' })] })] } satisfies ShipOverview);
    renderPage();
    await screen.findByText('Withdraw me');
    fireEvent.click((await screen.findAllByRole('button', { name: 'Ticket actions' }))[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel ticket' }));
    // Two-step: nothing sent until confirmed.
    expect(cancelTodo).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: /Cancel\?/ }));
    await waitFor(() => expect(cancelTodo).toHaveBeenCalledWith(conn, 'wd'));
    // Plain cancel, not a rejection.
    expect(rejectTodo).not.toHaveBeenCalled();
    expect(fetchShipOverview.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('clicking the issues chip opens a popover with Fix issues and dispatches the workspace fix (mirror-only data)', async () => {
    fetchShipOverview.mockResolvedValue({
      projects: [project({ tickets: [ticket({ audit: shipAudit({ verdict: 'fail', issueCount: 4, summary: 'Two nulls and a race.' }) })] })],
    } satisfies ShipOverview);
    renderPage();
    // All-projects mode: only the mirrored count/summary exist — the popover
    // still offers the fix.
    fireEvent.click(await screen.findByText(/4 issues/));
    expect(await screen.findByText('Two nulls and a race.')).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: /Fix issues/ }));
    await waitFor(() => expect(getWorkspaceConn).toHaveBeenCalledWith('s1'));
    await waitFor(() => expect(fixAuditIssues).toHaveBeenCalledWith(conn, 'p1', 12));
    // Dispatched: confirmation appears and the overview refetches.
    expect(await screen.findByText(/Fix started/)).toBeTruthy();
    await waitFor(() => expect(fetchShipOverview.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it('each project card offers deploy from the mirrored env list — session minted only on click', async () => {
    fetchShipOverview.mockResolvedValue({
      projects: [
        project({
          deployQueue: {
            mergedCount: 2,
            environments: [
              { id: 'e1', name: 'staging', queued: 0 },
              { id: 'e2', name: 'production', queued: 2 },
            ],
          },
        }),
      ],
    } satisfies ShipOverview);
    renderPage();

    // The env dropdown renders straight from the mirror — no workspace traffic.
    const select = await screen.findByRole('combobox', { name: 'Deploy environment' });
    expect(within(select).getByRole('option', { name: 'staging' })).toBeTruthy();
    expect(within(select).getByRole('option', { name: 'production · 2 queued' })).toBeTruthy();
    expect(getWorkspaceConn).not.toHaveBeenCalled();

    // Deploying production mints the session on demand and triggers the run.
    fireEvent.change(select, { target: { value: 'e2' } });
    fireEvent.click(screen.getByRole('button', { name: /^Deploy/ }));
    await waitFor(() => expect(getWorkspaceConn).toHaveBeenCalledWith('s1'));
    await waitFor(() => expect(triggerDeploy).toHaveBeenCalledWith(conn, 'p1', 'e2', { skipTests: false }));
    // The card flips to the prominent deploying banner right away, without
    // waiting for the overview mirror to catch up.
    expect(await screen.findByTestId('deploying-banner')).toBeTruthy();
    expect(screen.getByText(/Deploying to production/)).toBeTruthy();
    await waitFor(() => expect(fetchShipOverview.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it('a mirror-less project resolves its env list on the first Deploy click instead of deploying blind', async () => {
    // No deployQueue mirror at all — the card starts with just a Deploy button.
    fetchShipOverview.mockResolvedValue({ projects: [project()] } satisfies ShipOverview);
    fetchTank.mockResolvedValue({ id: 'p1', deployConfig: { environments: [{ id: 'e1', name: 'staging' }] } });
    renderPage();
    await screen.findByText('Fix auth redirect loop');
    expect(screen.queryByRole('combobox', { name: 'Deploy environment' })).toBeNull();

    // First click fetches the config — it must NOT trigger a deploy.
    fireEvent.click(screen.getByRole('button', { name: /^Deploy/ }));
    await waitFor(() => expect(fetchTank).toHaveBeenCalledWith(conn, 'p1'));
    expect(triggerDeploy).not.toHaveBeenCalled();
    // The resolved env list appears; deploying is now an explicit second click.
    await screen.findByRole('combobox', { name: 'Deploy environment' });
    fireEvent.click(screen.getByRole('button', { name: /^Deploy/ }));
    await waitFor(() => expect(triggerDeploy).toHaveBeenCalledWith(conn, 'p1', 'e1', { skipTests: false }));
  });

  it('a mirrored running deploy renders the prominent banner on its card in All-projects mode', async () => {
    fetchShipOverview.mockResolvedValue({
      projects: [
        project({
          runningDeploy: {
            id: 'r1', environmentId: 'e2', environmentName: 'production', outcome: 'running',
            startedAt: '2026-07-19T11:00:00.000Z', finishedAt: null, triggeredByName: 'Kai',
          },
        }),
      ],
    } satisfies ShipOverview);
    renderPage();
    const banner = await screen.findByTestId('deploying-banner');
    expect(banner.textContent).toMatch(/Deploying to production/);
    expect(banner.textContent).toMatch(/by Kai/);
  });

  it('the chip popover lists the live audit findings when the workspace enrichment has them', async () => {
    fetchProjectAudits.mockResolvedValue([
      audit({
        verdict: 'fail',
        issues: [
          { severity: 'major', title: 'SQL injection in search', file: 'db.ts' },
          { severity: 'minor', title: 'Typo in banner', file: 'ui.ts' },
        ],
      }),
    ]);
    await renderSelected([project({ tickets: [ticket({ audit: null })] })]);
    fireEvent.click(await screen.findByText(/2 issues/));
    // Real per-issue findings, same popover as the job session's chip.
    expect(await screen.findByText('SQL injection in search')).toBeTruthy();
    expect(screen.getByText('Typo in banner')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Fix issues/ }));
    await waitFor(() => expect(fixAuditIssues).toHaveBeenCalledWith(conn, 'p1', 12));
  });

  it('a passed audit chip opens no fix popover, and needsAgent surfaces as guidance', async () => {
    fetchShipOverview.mockResolvedValue({
      projects: [
        project({
          tickets: [
            ticket({ id: 'ok', title: 'Clean ticket', audit: shipAudit() }),
            ticket({
              id: 'bad',
              title: 'Broken ticket',
              audit: shipAudit({ verdict: 'fail', issueCount: 2 }),
              pr: { number: 13, url: 'https://gh/pr/13', state: 'open', repoBranch: 'b13' },
            }),
          ],
        }),
      ],
    } satisfies ShipOverview);
    renderPage();

    // Passing audit → plain status, nothing to fix.
    fireEvent.click(await screen.findByText(/audit passed/));
    expect(screen.queryByRole('button', { name: /Fix issues/ })).toBeNull();

    // Failing audit + no assignable job → the workspace's needsAgent outcome
    // surfaces as guidance, not a silent no-op.
    fixAuditIssues.mockResolvedValue({ needsAgent: true, todoId: 'bad' });
    fireEvent.click(await screen.findByText(/2 issues/));
    fireEvent.click(await screen.findByRole('button', { name: /Fix issues/ }));
    expect(await screen.findByText(/start a job/i)).toBeTruthy();
  });

  it('the [...] menu offers only Reject and Cancel (fix lives on the chip)', async () => {
    fetchShipOverview.mockResolvedValue({
      projects: [project({ tickets: [ticket({ audit: shipAudit({ verdict: 'fail', issueCount: 4 }) })] })],
    } satisfies ShipOverview);
    renderPage();
    await screen.findByText(/4 issues/);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Ticket actions' }))[0]);
    expect(screen.getByRole('button', { name: 'Reject' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel ticket' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Fix issues/ })).toBeNull();
  });

  it('omits a project that has only in-progress work from the All-projects list', async () => {
    fetchShipOverview.mockResolvedValue({
      projects: [
        project({ projectId: 'ready-proj', projectName: 'Shippable', tickets: [ticket({ id: 'r', status: 'done' })] }),
        project({ projectId: 'wip-proj', projectName: 'OnlyWip', tickets: [ticket({ id: 'w', title: 'wip', status: 'in_progress', pr: null })] }),
      ],
    } satisfies ShipOverview);
    renderPage();
    await screen.findAllByText('Shippable');
    // OnlyWip has no ready-to-merge ticket → its ticket never renders, and it
    // gets no middle-pane section. Two sidebars render (desktop + mobile chips),
    // so a sidebar-only project shows twice; a project WITH a section shows
    // three times (two sidebars + the section header).
    expect(screen.queryByText('wip')).toBeNull();
    expect(screen.getAllByText('OnlyWip')).toHaveLength(2); // both sidebars, no section
    expect(screen.getAllByText('Shippable')).toHaveLength(3); // both sidebars + section
  });
});

describe('ShipCockpit actions', () => {
  it('selecting a project loads live enrichment (pulls/jobs/tank/audits)', async () => {
    await renderSelected([project({ tickets: [ticket({ audit: shipAudit() })] })]);
    await waitFor(() => expect(getWorkspaceConn).toHaveBeenCalledWith('s1'));
    expect(fetchProjectPulls).toHaveBeenCalledWith(conn, 'p1');
    expect(fetchProjectJobs).toHaveBeenCalledWith(conn, 'p1');
    expect(fetchTank).toHaveBeenCalledWith(conn, 'p1');
    // Audits are fetched live as a FALLBACK for servers whose cloud mirror
    // hasn't been populated yet; the mirrored payload stays primary.
    await waitFor(() => expect(fetchProjectAudits).toHaveBeenCalledWith(conn, 'p1'));
    expect(await screen.findByText(/audit passed/)).toBeTruthy();
  });

  it('renders the audit chip from the payload in All-projects mode (no selection, no fetch)', async () => {
    fetchShipOverview.mockResolvedValue({
      projects: [project({ tickets: [ticket({ audit: shipAudit({ verdict: 'fail', issueCount: 2 }) })] })],
    } satisfies ShipOverview);
    renderPage();
    expect(await screen.findByText(/2 issues/)).toBeTruthy();
    expect(getWorkspaceConn).not.toHaveBeenCalled();
  });

  it('merges from the row with the enriched refs and flips it to merged', async () => {
    await renderSelected();
    const mergeButton = (await screen.findAllByRole('button', { name: 'Merge' }))[0];
    fireEvent.click(mergeButton);
    await waitFor(() =>
      expect(mergeProjectPull).toHaveBeenCalledWith(conn, 'p1', 12, 'merge', { baseRef: 'main', headRef: 'b12' }),
    );
    expect(await screen.findByText(/merged ✓/)).toBeTruthy();
    // Overview refetched after the merge.
    expect(fetchShipOverview.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('surfaces a merge refusal as a chip with the real reason and keeps the row', async () => {
    mergeProjectPull.mockResolvedValue({ merged: false, message: 'Required status checks have not passed' });
    await renderSelected();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Merge' }))[0]);
    // The chip's popover carries the actual GitHub refusal.
    fireEvent.click(await screen.findByRole('button', { name: /Merge failed/ }));
    expect(await screen.findByText(/Required status checks have not passed/)).toBeTruthy();
    // Not a conflict → no resolve action offered.
    expect(screen.queryByRole('button', { name: /Resolve conflicts/ })).toBeNull();
    expect(screen.queryByText(/merged ✓/)).toBeNull();
  });

  it('offers "Resolve conflicts in a job" on a conflict refusal and dispatches the coder', async () => {
    mergeProjectPull.mockResolvedValue({ merged: false, message: 'Pull Request has merge conflicts' });
    resolvePullConflicts.mockResolvedValue({ jobId: 'j1', channelId: 'agent_ch1', dispatched: true });
    await renderSelected();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Merge' }))[0]);
    fireEvent.click(await screen.findByRole('button', { name: /Merge failed/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Resolve conflicts in a job/ }));
    // Dispatch uses the enriched head/base refs of the PR.
    await waitFor(() => expect(resolvePullConflicts).toHaveBeenCalledWith(conn, 'p1', 12, 'b12', 'main'));
    expect(await screen.findByText(/Resolution started — the coder is on it/)).toBeTruthy();
    // Overview refetched so the reopened job shows through.
    await waitFor(() => expect(fetchShipOverview.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it('turns a needsAgent resolve outcome into guidance instead of a silent no-op', async () => {
    mergeProjectPull.mockResolvedValue({ merged: false, message: 'Pull Request has merge conflicts' });
    resolvePullConflicts.mockResolvedValue({ needsAgent: true, todoId: 't1' });
    await renderSelected();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Merge' }))[0]);
    fireEvent.click(await screen.findByRole('button', { name: /Merge failed/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Resolve conflicts in a job/ }));
    expect(await screen.findByText(/start a job on the ticket/)).toBeTruthy();
    expect(screen.queryByText(/Resolution started/)).toBeNull();
  });

  it('offers the conflict resolve action from the detail pane too', async () => {
    mergeProjectPull.mockResolvedValue({ merged: false, message: 'Pull Request has merge conflicts' });
    resolvePullConflicts.mockResolvedValue({ jobId: 'j1', channelId: 'agent_ch1', dispatched: true });
    await renderSelected();
    fireEvent.click(await screen.findByText('Fix auth redirect loop'));
    await screen.findByText('Rewrote the OAuth callback.');
    // One Merge button in the row, one in the detail pane — use the detail's.
    const mergeButtons = await screen.findAllByRole('button', { name: 'Merge' });
    fireEvent.click(mergeButtons[mergeButtons.length - 1]);
    // Merge state is keyed by the PULL REQUEST (see `prMergeStore`), so the row
    // and the detail pane — the same PR, twice on screen — both report the
    // refusal. Drive the detail pane's copy, as above.
    const failedChips = await screen.findAllByRole('button', { name: /Merge failed/ });
    fireEvent.click(failedChips[failedChips.length - 1]);
    const resolveButtons = await screen.findAllByRole('button', { name: /Resolve conflicts in a job/ });
    fireEvent.click(resolveButtons[resolveButtons.length - 1]);
    await waitFor(() => expect(resolvePullConflicts).toHaveBeenCalledWith(conn, 'p1', 12, 'b12', 'main'));
    expect((await screen.findAllByText(/Resolution started — the coder is on it/)).length).toBeGreaterThan(0);
  });

  it('offers the conflict resolve action in All-projects mode from the mirrored repoBranch', async () => {
    // No project selected — no enrichment; the overview's PR carries the branch.
    fetchShipOverview.mockResolvedValue({ projects: [project()] } satisfies ShipOverview);
    mergeProjectPull.mockResolvedValue({ merged: false, message: 'Pull Request has merge conflicts' });
    resolvePullConflicts.mockResolvedValue({ jobId: 'j1', channelId: 'agent_ch1', dispatched: true });
    renderPage();
    fireEvent.click((await screen.findAllByRole('button', { name: 'Merge' }))[0]);
    fireEvent.click(await screen.findByRole('button', { name: /Merge failed/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Resolve conflicts in a job/ }));
    // Unenriched: head = the overview's repoBranch, base omitted (server default).
    await waitFor(() => expect(resolvePullConflicts).toHaveBeenCalledWith(conn, 'p1', 12, 'b12', undefined));
    expect(await screen.findByText(/Resolution started — the coder is on it/)).toBeTruthy();
  });

  it('disables merge for draft PRs', async () => {
    fetchProjectPulls.mockResolvedValue([pull({ isDraft: true })]);
    await renderSelected();
    // The button renders immediately from the mirrored payload (enabled), then
    // the enriched PR list loads and refines it to disabled-draft.
    await waitFor(() =>
      expect((screen.getAllByRole('button', { name: 'Merge' })[0] as HTMLButtonElement).disabled).toBe(true),
    );
  });

  it('hides merge when the ticket has no open PR on the server', async () => {
    fetchProjectPulls.mockResolvedValue([]);
    await renderSelected([project({ tickets: [ticket({ audit: shipAudit() })] })]);
    await screen.findByText(/audit passed/);
    expect(screen.queryByRole('button', { name: 'Merge' })).toBeNull();
  });

  it('opens the detail pane with the session transcript expanded by default', async () => {
    await renderSelected();
    fireEvent.click(await screen.findByText('Fix auth redirect loop'));
    expect(await screen.findByText('Rewrote the OAuth callback.')).toBeTruthy();
    // No click needed — Session starts expanded and reads the job's BACKING
    // CHANNEL transcript (the agent-conversation store), not the legacy
    // always-empty /api/jobs/:id/messages store.
    await waitFor(() => expect(fetchJobTranscript).toHaveBeenCalledWith(conn, 'agent_ch1'));
    expect(await screen.findByText('Running tests')).toBeTruthy();
    expect(screen.getByText('Coder')).toBeTruthy();
    // Unnamed messages are attributed by role; system rows stay internal.
    expect(screen.getByText('looks good')).toBeTruthy();
    expect(screen.getByText('user')).toBeTruthy();
    expect(screen.queryByText('internal system prompt')).toBeNull();
    // Collapsing hides the transcript.
    fireEvent.click(screen.getByRole('button', { name: /session/i }));
    expect(screen.queryByText('Running tests')).toBeNull();
  });

  it('labels tickets "created by NAME … ago" and falls back to "created …" without a name', async () => {
    await renderSelected([
      project({
        tickets: [
          ticket({ id: 't1', title: 'Named ticket' }),
          ticket({ id: 't2', title: 'Legacy ticket', createdByName: null, pr: { number: 13, url: 'https://gh/pr/13', state: 'open', repoBranch: 'b13' } }),
        ],
      }),
    ]);
    expect((await screen.findAllByText(/created by Kai/)).length).toBeGreaterThan(0);
    const legacyRow = (await screen.findByText('Legacy ticket')).closest('li')!;
    expect(within(legacyRow).getByText(/· created (?!by)/)).toBeTruthy();
  });

  it('shows a View job link from the payload jobId (works in All-projects mode)', async () => {
    fetchShipOverview.mockResolvedValue({
      projects: [project({ tickets: [ticket({ jobId: 'job_42' })] })],
    } satisfies ShipOverview);
    renderPage();
    const link = await screen.findByRole('link', { name: /View job/ });
    expect(link.getAttribute('href')).toBe('/server/s1/project/p1/jobs/job_42');
    expect(getWorkspaceConn).not.toHaveBeenCalled();
  });

  it('offers no View job link when the ticket has no job', async () => {
    fetchShipOverview.mockResolvedValue({
      projects: [project({ tickets: [ticket({ jobId: null })] })],
    } satisfies ShipOverview);
    renderPage();
    await screen.findByText('Fix auth redirect loop');
    expect(screen.queryByRole('link', { name: /View job/ })).toBeNull();
  });

  it('deploys the selected environment and shows the prominent deploying banner immediately', async () => {
    await renderSelected();
    // The env dropdown renders the tank's environments, like the Deploy tab.
    const select = await screen.findByRole('combobox', { name: 'Deploy environment' });
    expect(within(select).getByRole('option', { name: 'staging' })).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: /^Deploy/ }));
    await waitFor(() => expect(triggerDeploy).toHaveBeenCalledWith(conn, 'p1', 'e1', { skipTests: false }));
    await waitFor(() => expect(fetchShipOverview.mock.calls.length).toBeGreaterThanOrEqual(2));
    // The overview mirror hasn't caught up yet — the banner shows regardless.
    expect(await screen.findByTestId('deploying-banner')).toBeTruthy();
    expect(screen.getByText(/Deploying to staging/)).toBeTruthy();
  });

  it('deploys a non-default environment picked in the dropdown', async () => {
    fetchTank.mockResolvedValue({
      id: 'p1',
      deployConfig: { environments: [{ id: 'e1', name: 'staging' }, { id: 'e2', name: 'production', branch: 'main' }] },
    });
    await renderSelected();
    const select = await screen.findByRole('combobox', { name: 'Deploy environment' });
    await waitFor(() => expect(within(select).getByRole('option', { name: 'production · main' })).toBeTruthy());
    fireEvent.change(select, { target: { value: 'e2' } });
    fireEvent.click(screen.getByRole('button', { name: /^Deploy/ }));
    await waitFor(() => expect(triggerDeploy).toHaveBeenCalledWith(conn, 'p1', 'e2', { skipTests: false }));
  });

  it('offers Force deploy (skip tests) only for an env with a test command, confirmed before firing', async () => {
    fetchTank.mockResolvedValue({
      id: 'p1',
      deployConfig: { environments: [{ id: 'e1', name: 'staging', testCommand: 'pnpm test' }] },
    });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      await renderSelected();
      fireEvent.click(await screen.findByRole('button', { name: 'More deploy options' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Force deploy (skip tests)' }));
      expect(confirmSpy).toHaveBeenCalledWith('Skip tests and deploy staging directly?');
      await waitFor(() => expect(triggerDeploy).toHaveBeenCalledWith(conn, 'p1', 'e1', { skipTests: true }));
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('declining the force-deploy confirm fires nothing', async () => {
    fetchTank.mockResolvedValue({
      id: 'p1',
      deployConfig: { environments: [{ id: 'e1', name: 'staging', testCommand: 'pnpm test' }] },
    });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      await renderSelected();
      fireEvent.click(await screen.findByRole('button', { name: 'More deploy options' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Force deploy (skip tests)' }));
      expect(triggerDeploy).not.toHaveBeenCalled();
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('hides the force-deploy caret when the env has no test command', async () => {
    await renderSelected();
    await screen.findByRole('combobox', { name: 'Deploy environment' });
    expect(screen.queryByRole('button', { name: 'More deploy options' })).toBeNull();
  });

  it("shows each environment's queued-for-deploy count in the env dropdown", async () => {
    await renderSelected([
      project({
        deployQueue: { mergedCount: 4, environments: [{ id: 'e1', name: 'staging', queued: 4 }] },
      }),
    ]);
    const select = await screen.findByRole('combobox', { name: 'Deploy environment' });
    await waitFor(() => expect(within(select).getByRole('option', { name: 'staging · 4 queued' })).toBeTruthy());
  });

  it('omits the count for an env the mirror does not know (config changed since last push)', async () => {
    await renderSelected([
      project({
        deployQueue: { mergedCount: 0, environments: [{ id: 'other-env', name: 'prod', queued: 1 }] },
      }),
    ]);
    const select = await screen.findByRole('combobox', { name: 'Deploy environment' });
    await waitFor(() => expect(within(select).getByRole('option', { name: 'staging' })).toBeTruthy());
  });

  it('shows the workspace 403 verbatim when deploy is refused', async () => {
    triggerDeploy.mockRejectedValue(new GithubApiError('Missing permission: manage_project', 403));
    await renderSelected();
    await screen.findByRole('combobox', { name: 'Deploy environment' });
    fireEvent.click(screen.getByRole('button', { name: /^Deploy/ }));
    expect(await screen.findByText(/Missing permission: manage_project/)).toBeTruthy();
    // No banner — the deploy was refused, nothing is running.
    expect(screen.queryByTestId('deploying-banner')).toBeNull();
  });

  it('disables deploy with a reason while one is running', async () => {
    await renderSelected([
      project({ runningDeploy: { id: 'r', environmentId: 'e1', environmentName: 'staging', outcome: 'running', startedAt: null, finishedAt: null, triggeredByName: null } }),
    ]);
    const btn = await screen.findByRole('button', { name: /deploy/i });
    await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(true));
    expect(btn.getAttribute('title')).toMatch(/already running/);
  });

  it('marks the server unreachable and retries on demand (deploy recovers; merge stays available from the payload)', async () => {
    getWorkspaceConn.mockRejectedValueOnce(new Error('machine stopped'));
    await renderSelected([project({ tickets: [ticket({ audit: shipAudit() })] })]);
    // Audit still shows (it's from the payload, not the unreachable workspace).
    expect(await screen.findByText(/audit passed/)).toBeTruthy();
    expect(await screen.findByText(/Server unreachable/)).toBeTruthy();
    // Deploy runs ON the workspace — genuinely unavailable while unreachable.
    const deployBtn = screen.getByRole('button', { name: /deploy/i });
    await waitFor(() => expect((deployBtn as HTMLButtonElement).disabled).toBe(true));
    // Merge does NOT need the enrichment: like All-projects mode it renders
    // from the mirrored payload and mints the session on click.
    expect((await screen.findAllByRole('button', { name: 'Merge' }))[0]).toBeTruthy();
    // Retry re-mints the session and reloads live enrichment → deploy recovers.
    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    await waitFor(() => expect((screen.getByRole('button', { name: /deploy/i }) as HTMLButtonElement).disabled).toBe(false));
  });
});

describe('ShipCockpit — partial enrichment failures', () => {
  it('a failed pulls fetch is reported as a scoped notice, NOT "Server unreachable" — merge falls back to the payload refs', async () => {
    fetchProjectPulls.mockRejectedValue(new Error('Cloud GitHub call failed: 500'));
    await renderSelected([project({ tickets: [ticket({ audit: shipAudit() })] })]);
    expect(await screen.findByText(/live PR details \(Cloud GitHub call failed: 500\)/)).toBeTruthy();
    expect(screen.queryByText(/Server unreachable/)).toBeNull();
    // Merge still offered from the mirrored overview PR, with the payload's
    // head branch — exactly the All-projects fallback.
    fireEvent.click((await screen.findAllByRole('button', { name: 'Merge' }))[0]);
    await waitFor(() =>
      expect(mergeProjectPull).toHaveBeenCalledWith(conn, 'p1', 12, 'merge', { baseRef: undefined, headRef: 'b12' }),
    );
    expect(await screen.findByText(/merged ✓/)).toBeTruthy();
  });

  it('deploy and the session transcript keep working when only the pulls fetch fails', async () => {
    fetchProjectPulls.mockRejectedValue(new Error('Cloud GitHub call failed: 500'));
    await renderSelected();
    // Deploy is unaffected: envs came from the tank fetch.
    const deployBtn = await screen.findByRole('button', { name: /deploy/i });
    await waitFor(() => expect((deployBtn as HTMLButtonElement).disabled).toBe(false));
    // Session transcript is unaffected: jobs + channel fetches succeeded.
    fireEvent.click(await screen.findByText('Fix auth redirect loop'));
    await waitFor(() => expect(fetchJobTranscript).toHaveBeenCalledWith(conn, 'agent_ch1'));
    expect(await screen.findByText('Running tests')).toBeTruthy();
  });

  it('a failed jobs fetch only degrades the session pane — merge still uses enriched refs', async () => {
    fetchProjectJobs.mockRejectedValue(new Error('boom'));
    await renderSelected();
    expect(await screen.findByText(/sessions \(boom\)/)).toBeTruthy();
    expect(screen.queryByText(/Server unreachable/)).toBeNull();
    fireEvent.click(await screen.findByText('Fix auth redirect loop'));
    expect(await screen.findByText(/Session unavailable — boom/)).toBeTruthy();
    // Enriched merge path is intact (pulls succeeded → real base/head refs).
    fireEvent.click((await screen.findAllByRole('button', { name: 'Merge' }))[0]);
    await waitFor(() =>
      expect(mergeProjectPull).toHaveBeenCalledWith(conn, 'p1', 12, 'merge', { baseRef: 'main', headRef: 'b12' }),
    );
  });

  it('a failed audits fetch keeps the mirrored chip and reports a scoped notice', async () => {
    fetchProjectAudits.mockRejectedValue(new Error('kaput'));
    await renderSelected([project({ tickets: [ticket({ audit: shipAudit() })] })]);
    // Mirrored audit still renders; the failure is scoped, not "unreachable".
    expect(await screen.findByText(/audit passed/)).toBeTruthy();
    expect(await screen.findByText(/audit status \(kaput\)/)).toBeTruthy();
    expect(screen.queryByText(/Server unreachable/)).toBeNull();
  });

  it('a failed tank fetch only disables deploy, with its own reason', async () => {
    fetchTank.mockRejectedValue(new Error('tank exploded'));
    await renderSelected();
    const deployBtn = await screen.findByRole('button', { name: /deploy/i });
    await waitFor(() => expect((deployBtn as HTMLButtonElement).disabled).toBe(true));
    expect(deployBtn.getAttribute('title')).toMatch(/tank exploded/);
    expect(screen.queryByText(/Server unreachable/)).toBeNull();
    // Merge unaffected.
    expect((await screen.findAllByRole('button', { name: 'Merge' }))[0]).toBeTruthy();
  });
});

/**
 * The cloud pr_audits mirror only fills as updated workspace servers push to
 * it. Until then (and for any future mirror gap) the selected-project view
 * falls back to the workspace's own audit store — the pre-mirror behavior —
 * so audit chips and job links never vanish just because the mirror is empty.
 */
describe('ShipCockpit — live audit fallback (empty cloud mirror)', () => {
  it('renders the audit chip and View job from the live workspace when the payload carries no audit', async () => {
    fetchProjectAudits.mockResolvedValue([
      audit({ verdict: 'fail', issues: [{ id: 'i1' }, { id: 'i2' }], jobId: 'j9' }),
    ]);
    await renderSelected([project({ tickets: [ticket({ audit: null, jobId: null })] })]);
    expect(await screen.findByText(/2 issues/)).toBeTruthy();
    const link = await screen.findByRole('link', { name: /View job/ });
    expect(link.getAttribute('href')).toBe('/server/s1/project/p1/jobs/j9');
  });

  it('prefers the mirrored audit over the live fallback when both exist', async () => {
    fetchProjectAudits.mockResolvedValue([audit({ verdict: 'pass', issues: [] })]);
    await renderSelected([
      project({ tickets: [ticket({ audit: shipAudit({ verdict: 'fail', issueCount: 3 }) })] }),
    ]);
    expect(await screen.findByText(/3 issues/)).toBeTruthy();
    expect(screen.queryByText(/audit passed/)).toBeNull();
  });

  it("offers View job from the ticket's own session job when there is no audit anywhere", async () => {
    fetchProjectAudits.mockResolvedValue([]);
    await renderSelected([project({ tickets: [ticket({ audit: null, jobId: null })] })]);
    // jobsByTodo maps t1 → j1 (the coder session) in the default fixtures.
    const link = await screen.findByRole('link', { name: /View job/ });
    expect(link.getAttribute('href')).toBe('/server/s1/project/p1/jobs/j1');
  });
});
