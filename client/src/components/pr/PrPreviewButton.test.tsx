// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import React from 'react';
import { PrPreviewButton } from './PrPreviewButton';
// The transport moved to @runhq/ui (the app's job Preview control shares it);
// mock it there so the slot hook and this control both see the stubs.
import * as api from '../../../../packages/ui/src/git/prPreviewApi';
import { GithubApiError } from '../../api/githubApi';

vi.mock('../../../../packages/ui/src/git/prPreviewApi');

// Stub the logs modal — it mounts a live TerminalViewport (xterm) which needs a
// real DOM/PTY. Here we only assert the button wiring opens/closes it.
vi.mock('./PrPreviewLogsModal', () => ({
  PrPreviewLogsModal: ({ sessionIds, onClose }: { sessionIds: string[]; onClose: () => void }) => (
    <div role="dialog" aria-label="PR preview logs">
      <span>sessions:{sessionIds.join(',')}</span>
      <button onClick={onClose}>close-logs</button>
    </div>
  ),
}));

const selectProject = vi.fn();
const setProjectSettingsSection = vi.fn();
const setCurrentPage = vi.fn();
// Projects the control can resolve names from, so a cross-project occupant is
// named rather than showing a bare id.
const projects = new Map<string, { id: string; name: string }>([
  ['proj_other', { id: 'proj_other', name: 'Billing' }],
]);
// useProjectStore is used BOTH as a hook (selector) and via getState(), so the
// mock has to support both shapes.
const useProjectStore = Object.assign(
  (selector: (s: { projects: typeof projects }) => unknown) => selector({ projects }),
  { getState: () => ({ selectProject }) },
);
// Jobs the pill can resolve ticket titles from (by id or branch).
const jobsById = new Map<string, { id: string; name?: string | null; gitBranch?: string | null }>([
  ['job_2', { id: 'job_2', name: 'Fix seller ID dedupe', gitBranch: 'feature-a' }],
]);
// Partial mock: only the store surfaces this control reads are stubbed. The
// GitHub transport (GithubApiError et al.) now lives in @runhq/ui too — it is
// shared with the mobile Git pane — so the real module must pass through.
vi.mock('@runhq/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@runhq/ui')>()),
  useAppStore: { getState: () => ({ setProjectSettingsSection, setCurrentPage }) },
  get useProjectStore() { return useProjectStore; },
  // The slot note links to the occupant's job (serverId); the bell needs the
  // viewer's own identity (wsUserId) to never offer watching their own slot.
  useConnectionStore: (sel: (s: { serverId: string | null; wsUserId: string | null }) => unknown) =>
    sel({ serverId: 'srv_1', wsUserId: 'user_me' }),
  useJobStore: (sel: (s: { jobs: typeof jobsById }) => unknown) => sel({ jobs: jobsById }),
  useTabStore: { getState: () => ({ selectTab: vi.fn() }) },
}));

const BRANCH = 'session/job_1/ticket-deadbeef';
/** The occupant pill (link or plain), wherever it rendered. */
const findPill = async () => {
  const byLink = screen.queryByTestId('slot-note-link');
  if (byLink) return byLink;
  return await screen.findByTestId('slot-note').catch(() => screen.findByTestId('slot-note-link'));
};
const READY_STATE = {
  projectId: 'proj_1', jobId: 'job_1', branch: BRANCH, status: 'ready' as const,
  port: 3101, error: null, logTail: null, terminalSessionIds: ['terminal-1'],
};

let statusCb: ((s: any) => void) | null = null;

beforeEach(() => {
  statusCb = null;
  (window as any).server = {
    github: { onPrPreviewStatus: vi.fn((cb: any) => { statusCb = cb; return () => { statusCb = null; }; }) },
    toProxyUrl: vi.fn((url: string) => url.replace('http://localhost:', 'https://p-')),
  };
  vi.mocked(api.fetchPrPreviewState).mockResolvedValue(null);
  vi.mocked(api.startPrPreview).mockResolvedValue({ ...READY_STATE, status: 'preparing', port: null });
  vi.mocked(api.fetchPrPreviewWatch).mockResolvedValue({ watching: false });
  vi.mocked(api.watchPrPreview).mockResolvedValue({ watching: true, alreadyFree: false });
  vi.mocked(api.unwatchPrPreview).mockResolvedValue({ watching: false });
  window.open = vi.fn();
});
// vi.restoreAllMocks() only undoes vi.spyOn; the automocked API's and the
// module-level vi.fn()s' calls and per-test implementations are reset here.
afterEach(() => { cleanup(); vi.resetAllMocks(); vi.restoreAllMocks(); });

describe('PrPreviewButton', () => {
  it('renders the idle Preview action and starts on click', async () => {
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    const btn = await screen.findByRole('button', { name: /preview/i });
    fireEvent.click(btn);
    await waitFor(() => expect(api.startPrPreview).toHaveBeenCalledWith('proj_1', BRANCH));
  });

  it('shows Preparing while the pipeline runs, then Open preview on ready, opening the proxied URL', async () => {
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /preview/i }));
    await waitFor(() => expect(statusCb).toBeTruthy());
    statusCb!({ ...READY_STATE, status: 'preparing', port: null });
    expect(await screen.findByText(/preparing/i)).toBeTruthy();
    statusCb!(READY_STATE);
    const open = await screen.findByRole('button', { name: /open preview/i });
    fireEvent.click(open);
    // The link carries WHICH ticket it was opened for, so the preview page
    // can explain itself if the slot later serves a different ticket.
    expect(window.open).toHaveBeenCalledWith('https://p-3101/?__runhq_for=job_1', '_blank', 'noopener,noreferrer');
  });

  it('ignores status events for other branches except to show takeover state', async () => {
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    await screen.findByRole('button', { name: /preview/i });
    statusCb?.({ ...READY_STATE, branch: 'other-branch', jobId: 'job_2' });
    // still the plain Preview action — another PR's preview doesn't hijack this button
    expect(screen.queryByRole('button', { name: /open preview/i })).toBeNull();
  });

  it('hydrates from existing server state on mount', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(READY_STATE);
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: /open preview/i })).toBeTruthy();
  });

  it('shows the failure state with the error as title and allows retry', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue({ ...READY_STATE, status: 'failed', error: 'Setup command failed', port: null });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    const failed = await screen.findByRole('button', { name: /preview failed/i });
    expect(failed.getAttribute('title')).toContain('Setup command failed');
    fireEvent.click(failed);
    await waitFor(() => expect(api.startPrPreview).toHaveBeenCalled());
  });

  it('surfaces a generic start failure inline (visible text, not just a tooltip) and offers retry', async () => {
    vi.mocked(api.startPrPreview).mockRejectedValueOnce(
      new GithubApiError('The job worktree no longer exists', 404, 'no_worktree'),
    );
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /preview/i }));
    // The error message is rendered as visible text, not hidden in a title attr.
    expect(await screen.findByText(/job worktree no longer exists/i)).toBeTruthy();
    // Button flips to a retry affordance.
    expect(await screen.findByRole('button', { name: /retry preview/i })).toBeTruthy();
    // No Configure shortcut for non-setup failures.
    expect(screen.queryByRole('button', { name: /configure/i })).toBeNull();
  });

  it('offers a Configure shortcut (not a dead retry) when no preview command is configured', async () => {
    vi.mocked(api.startPrPreview).mockRejectedValueOnce(
      new GithubApiError('No preview start command configured for this project', 409, 'no_start_command'),
    );
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /^preview$/i }));
    const configure = await screen.findByRole('button', { name: /configure/i });
    fireEvent.click(configure);
    // Deep-links to Project Settings → Preview for this project.
    expect(selectProject).toHaveBeenCalledWith('proj_1');
    expect(setProjectSettingsSection).toHaveBeenCalledWith('tabs');
    expect(setCurrentPage).toHaveBeenCalledWith('project-settings');
  });

  it('stop button stops the preview', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(READY_STATE);
    vi.mocked(api.stopPrPreview).mockResolvedValue(null);
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /stop preview/i }));
    await waitFor(() => expect(api.stopPrPreview).toHaveBeenCalledWith('proj_1', BRANCH));
  });

  it('opens the logs modal from the ready state and passes the live session ids', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(READY_STATE);
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /^logs$/i }));
    const dialog = await screen.findByRole('dialog', { name: /pr preview logs/i });
    expect(dialog.textContent).toContain('sessions:terminal-1');
    // Closing the modal removes it.
    fireEvent.click(screen.getByText('close-logs'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('offers a Logs view on failure even with no live session (setup-phase log tail)', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue({
      ...READY_STATE, status: 'failed', port: null, error: 'Setup command failed',
      logTail: 'npm ERR! missing script: dev', terminalSessionIds: [],
    });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /^logs$/i }));
    expect(await screen.findByRole('dialog', { name: /pr preview logs/i })).toBeTruthy();
  });

  it('shows a Stop control while the preview is still starting up', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue({ ...READY_STATE, status: 'starting', port: null });
    vi.mocked(api.stopPrPreview).mockResolvedValue(null);
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    expect(await screen.findByText(/starting/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /stop preview/i }));
    await waitFor(() => expect(api.stopPrPreview).toHaveBeenCalledWith('proj_1', BRANCH));
  });

  it('offers Logs while the preview is starting, before any output has arrived', async () => {
    // The terminal is most useful *while* it says Starting… — gating the button
    // on output already existing is exactly backwards.
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue({
      ...READY_STATE, status: 'starting', port: null, terminalSessionIds: [], logTail: null,
    });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /^logs$/i }));
    expect(await screen.findByRole('dialog', { name: /pr preview logs/i })).toBeTruthy();
  });

  it('offers Logs while the preview is preparing (setup phase, no session yet)', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue({
      ...READY_STATE, status: 'preparing', port: null, terminalSessionIds: [], logTail: null,
    });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: /^logs$/i })).toBeTruthy();
  });

  it('drops the previous branch’s preview when the control is reused for another branch', async () => {
    // The job header mounts this control unkeyed, so selecting a different job
    // re-renders the SAME instance with new props. The slot still holds the old
    // branch's preview; the control must render it as "someone else has it",
    // never as this job's own.
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(READY_STATE);
    const { rerender } = render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    await screen.findByRole('button', { name: /open preview/i });

    rerender(<MemoryRouter><PrPreviewButton projectId="proj_1" branch="session/job_2/ticket-other" /></MemoryRouter>);

    // Job 2 must not inherit job 1's Open preview / Logs / Stop controls.
    await waitFor(() => expect(screen.queryByRole('button', { name: /open preview/i })).toBeNull());
    expect(screen.queryByRole('button', { name: /^logs$/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /stop preview/i })).toBeNull();
    expect(screen.getByRole('button', { name: /^preview$/i })).toBeTruthy();
  });

  it('discards an in-flight start whose response lands after the control moved on', async () => {
    let settleStart: (s: any) => void = () => {};
    vi.mocked(api.startPrPreview).mockReturnValue(new Promise((res) => { settleStart = res; }) as any);
    const { rerender } = render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /^preview$/i }));

    rerender(<MemoryRouter><PrPreviewButton projectId="proj_1" branch="session/job_2/ticket-other" /></MemoryRouter>);
    // Job 2's control must be usable at once — job 1's pending start cannot hold
    // it disabled (indefinitely, if that request never returns).
    const btn = await screen.findByRole('button', { name: /^preview$/i });
    expect((btn as HTMLButtonElement).disabled).toBe(false);

    settleStart({ ...READY_STATE, status: 'preparing', port: null });
    await waitFor(() => expect(api.startPrPreview).toHaveBeenCalled());
    // Job 1's preview must not surface under job 2.
    expect(screen.queryByText(/preparing/i)).toBeNull();
    expect(screen.getByRole('button', { name: /^preview$/i })).toBeTruthy();
  });

  it('discards an in-flight start FAILURE that lands after the control moved on', async () => {
    let failStart: (e: any) => void = () => {};
    vi.mocked(api.startPrPreview).mockReturnValue(new Promise((_res, rej) => { failStart = rej; }) as any);
    const { rerender } = render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /^preview$/i }));

    rerender(<MemoryRouter><PrPreviewButton projectId="proj_1" branch="session/job_2/ticket-other" /></MemoryRouter>);
    failStart(new GithubApiError('The job worktree no longer exists', 404, 'no_worktree'));
    await waitFor(() => expect(api.startPrPreview).toHaveBeenCalled());

    expect(screen.queryByText(/job worktree no longer exists/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /retry preview/i })).toBeNull();
  });

  it('discards a start issued on an EARLIER visit to the same branch (A → B → A)', async () => {
    // Comparing identities alone is not enough: leaving branch A and coming back
    // restores the same identity, so a request still in flight from the first
    // visit would be accepted as current and clobber the second visit's start.
    let settleFirst: (s: any) => void = () => {};
    let settleSecond: (s: any) => void = () => {};
    vi.mocked(api.startPrPreview)
      .mockReturnValueOnce(new Promise((res) => { settleFirst = res; }) as any)
      .mockReturnValueOnce(new Promise((res) => { settleSecond = res; }) as any);

    const { rerender } = render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /^preview$/i })); // visit 1 start

    rerender(<MemoryRouter><PrPreviewButton projectId="proj_1" branch="session/job_2/ticket-other" /></MemoryRouter>);
    rerender(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>); // back to A
    fireEvent.click(await screen.findByRole('button', { name: /^preview$/i })); // visit 2 start

    settleFirst(READY_STATE); // visit 1's response finally lands
    await waitFor(() => expect(api.startPrPreview).toHaveBeenCalledTimes(2));

    // Visit 1's result must not surface, and must not release visit 2's in-flight
    // request by clearing the busy flag it does not own.
    expect(screen.queryByRole('button', { name: /open preview/i })).toBeNull();
    expect((screen.getByRole('button', { name: /^preview$/i }) as HTMLButtonElement).disabled).toBe(true);

    settleSecond({ ...READY_STATE, status: 'preparing', port: null });
    expect(await screen.findByText(/preparing/i)).toBeTruthy();
  });

  it('does not offer Logs in the idle state (nothing has run yet)', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(null);
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    await screen.findByRole('button', { name: /^preview$/i });
    expect(screen.queryByRole('button', { name: /^logs$/i })).toBeNull();
  });
});

/**
 * The workspace has ONE preview slot shared by the whole team. These cases cover
 * the button telling you so: whose worktree currently holds it, and why yours
 * stopped. They drive the real `usePrPreviewSlot` through the same
 * `fetchPrPreviewState` / `onPrPreviewStatus` mocks the cases above use, so the
 * hook and the component are exercised together rather than stubbed apart.
 */
describe('PrPreviewButton — slot awareness', () => {
  const OTHER = { ...READY_STATE, branch: 'feature-a', jobId: 'job_2' };

  it('shows the occupant pill — ticket TITLE, not the branch id — when another branch holds the slot', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(OTHER);
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: /^preview$/i })).toBeTruthy();
    // job_2 resolves in the job store, so the pill shows the legible title…
    const pill = await screen.findByTestId('slot-note-link');
    expect(pill.textContent).toContain('Fix seller ID dedupe');
    // …and the branch id lives on in the tooltip for exact identification.
    expect(pill.getAttribute('title')).toContain('feature-a');
    expect(pill.getAttribute('title')).toMatch(/stops the preview/i);
    // It is someone else's preview, so this button offers no Open/Stop controls.
    expect(screen.queryByRole('button', { name: /open preview/i })).toBeNull();
  });

  it('says it was replaced after a swap took the slot from this branch', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue({ ...READY_STATE });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    await screen.findByRole('button', { name: /open preview/i });
    await waitFor(() => expect(statusCb).toBeTruthy());
    statusCb!({
      ...READY_STATE, status: 'stopped', port: null,
      stoppedReason: 'replaced', replacedByBranch: 'feature-a',
    });
    // The displaced pill names the taker's ticket by TITLE; the tooltip
    // explains what happened and keeps the branch id.
    const pill = await screen.findByTestId('slot-note');
    expect(pill.textContent).toContain('Fix seller ID dedupe');
    expect(pill.getAttribute('title')).toMatch(/took the workspace/i);
    expect(pill.getAttribute('title')).toContain('feature-a');
    // Back to an offer-to-start control, not a stale Open button.
    expect(await screen.findByRole('button', { name: /^preview$/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /open preview/i })).toBeNull();
  });

  it('shows a Previewing indicator when this branch owns a ready slot', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(READY_STATE);
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    expect(await screen.findByText(/^previewing$/i)).toBeTruthy();
    // The existing open control is untouched.
    expect(await screen.findByRole('button', { name: /open preview/i })).toBeTruthy();
  });

  it('shows no slot notice when the slot is free', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(null);
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    await screen.findByRole('button', { name: /^preview$/i });
    expect(screen.queryByText(/replaces/i)).toBeNull();
    expect(screen.queryByText(/replaced by/i)).toBeNull();
  });

  it('replacing a RUNNING preview asks in a MODAL: cancel is a real choice, confirm starts', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(OTHER);
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    await screen.findByTestId('slot-note-link');
    // Clicking Preview never starts anything — it opens the confirmation.
    fireEvent.click(screen.getByRole('button', { name: /^preview$/i }));
    expect(api.startPrPreview).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog', { name: /replace the running preview/i });
    // The modal names the occupant's ticket so the reader knows what stops —
    // and the title is a real link to that ticket's job.
    expect(dialog.textContent).toContain('Fix seller ID dedupe');
    expect(screen.getByTestId('replace-modal-ticket').getAttribute('href'))
      .toBe('/server/srv_1/project/proj_1/jobs/job_2');

    // Cancel closes without starting.
    fireEvent.click(screen.getByRole('button', { name: /^cancel$/i }));
    expect(screen.queryByRole('dialog', { name: /replace the running preview/i })).toBeNull();
    expect(api.startPrPreview).not.toHaveBeenCalled();

    // Confirm is the real takeover.
    fireEvent.click(screen.getByRole('button', { name: /^preview$/i }));
    fireEvent.click(screen.getByTestId('replace-confirm'));
    await waitFor(() => expect(api.startPrPreview).toHaveBeenCalledWith('proj_1', BRANCH));
    expect(vi.mocked(api.startPrPreview).mock.calls).toHaveLength(1);
    expect(screen.queryByRole('dialog', { name: /replace the running preview/i })).toBeNull();
  });

  it('a FREE slot still starts on a single click — nothing runs, nothing to confirm', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(null);
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /^preview$/i }));
    await waitFor(() => expect(api.startPrPreview).toHaveBeenCalledWith('proj_1', BRANCH));
  });

  it('warns about a preview held by another PROJECT on the same workspace', async () => {
    // One slot spans the whole workspace, so another project's preview is just
    // as much of a takeover — and silently killing it is the same bug.
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue({
      ...READY_STATE, projectId: 'proj_other', branch: 'other-proj-branch', jobId: 'job_9',
    });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    // Named: the tooltip tells WHOSE worktree (and which project) the click
    // would displace; the pill shows the branch when no title resolves.
    const pill = await screen.findByTestId('slot-note-link');
    expect(pill.textContent).toContain('other-proj-branch');
    expect(pill.getAttribute('title')).toContain('Billing');
    // And it must NOT be mistaken for this branch's own preview.
    expect(screen.queryByRole('button', { name: /open preview/i })).toBeNull();
  });

  it('does not treat another project\'s identically-named branch as its own', async () => {
    // `main` is not unique across projects; matching on branch alone would show
    // "Previewing" for a preview this project does not own.
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue({
      ...READY_STATE, projectId: 'proj_other', branch: 'main', jobId: 'job_9',
    });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch="main" /></MemoryRouter>);
    // The ambiguous case the project label exists for: BOTH branches are
    // `main`, so the project name in the tooltip is what distinguishes them.
    const pill = await screen.findByTestId('slot-note-link');
    expect(pill.textContent).toContain('main');
    expect(pill.getAttribute('title')).toContain('Billing');
    expect(screen.queryByText(/^previewing$/i)).toBeNull();
  });

  it('does not label the occupant when it belongs to THIS project', async () => {
    // Same-project takeovers need no project name — adding one would be noise.
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue({
      ...READY_STATE, projectId: 'proj_1', branch: 'sibling-branch', jobId: 'job_9',
    });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    const note = await screen.findByTestId('slot-note-link');
    expect(note.textContent).toContain('sibling-branch');
    expect(note.getAttribute('title')).not.toContain('Billing');
  });

  it('falls back to a legible phrase when the occupant project is unknown', async () => {
    // An id means nothing to a reader; never render one.
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue({
      ...READY_STATE, projectId: 'proj_unknown_9f2', branch: 'main', jobId: 'job_9',
    });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch="main" /></MemoryRouter>);
    const pill = await screen.findByTestId('slot-note-link');
    expect(pill.getAttribute('title')).toContain('another project');
    expect(document.body.textContent).not.toContain('proj_unknown_9f2');
  });

  it('explains a refused Stop instead of silently doing nothing', async () => {
    // The slot changed hands between render and click (or this view was stale).
    // A Stop that quietly no-ops reads as a broken button, so say what happened
    // and correct the view from the slot the server reports back.
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(READY_STATE);
    vi.mocked(api.stopPrPreview).mockResolvedValue({
      stopped: false,
      state: { ...READY_STATE, projectId: 'proj_other', branch: 'newcomer', jobId: 'job_9' },
    });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /stop preview/i }));

    expect(await screen.findByText(/newcomer \(Billing\) has the slot now/i)).toBeTruthy();
    // And the control no longer pretends this branch owns the preview.
    expect(screen.queryByRole('button', { name: /open preview/i })).toBeNull();
  });

  it('offers an explicit override so a refused Stop is never a dead end', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(READY_STATE);
    vi.mocked(api.stopPrPreview).mockResolvedValue({
      stopped: false,
      state: { ...READY_STATE, projectId: 'proj_other', branch: 'newcomer', jobId: 'job_9' },
    });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /stop preview/i }));

    const override = await screen.findByRole('button', { name: /stop it anyway/i });
    vi.mocked(api.stopPrPreview).mockResolvedValue({ stopped: true, state: null });
    fireEvent.click(override);

    // The override is the ONLY path that stops something that isn't yours, and
    // it is always a second, deliberate click.
    await waitFor(() =>
      expect(api.stopPrPreview).toHaveBeenLastCalledWith('proj_1', BRANCH, { force: true }),
    );

    // And the UI must reflect it WITHOUT waiting for a websocket event — the
    // occupant it just stopped is a different identity, so clearing our own
    // would be a no-op and leave the slot looking occupied forever on a dead
    // socket.
    await waitFor(() => expect(screen.queryByText(/has the slot now/i)).toBeNull());
    expect(screen.queryByText(/replaces newcomer/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /stop it anyway/i })).toBeNull();
    // Slot free → the plain start action is what is offered.
    expect(screen.getByRole('button', { name: /^preview$/i })).toBeTruthy();
  });

  it('drops the refusal message once the occupant stops on its own', async () => {
    // The message describes a moment. Holding it as a sticky flag meant it
    // outlived the situation: the occupant stops, the slot is free, and the UI
    // still claimed the click had done nothing.
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(READY_STATE);
    const OCCUPANT = { ...READY_STATE, projectId: 'proj_other', branch: 'newcomer', jobId: 'job_9' };
    vi.mocked(api.stopPrPreview).mockResolvedValue({ stopped: false, state: OCCUPANT });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /stop preview/i }));
    expect(await screen.findByText(/has the slot now/i)).toBeTruthy();

    // The occupant ends by itself.
    await waitFor(() => expect(statusCb).toBeTruthy());
    statusCb!({ ...OCCUPANT, status: 'stopped', port: null, stoppedReason: 'manual' });

    // BOTH wordings must be gone. Asserting only the "has the slot" phrasing
    // would pass while the banner merely switched to "already stopped" — which
    // is exactly the stale-message bug.
    await waitFor(() => expect(screen.queryByText(/has the slot now/i)).toBeNull());
    expect(screen.queryByText(/already stopped/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /stop it anyway/i })).toBeNull();
    expect(screen.getByRole('button', { name: /^preview$/i })).toBeTruthy();
  });

  it('drops the refusal message once a different branch takes the slot', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(READY_STATE);
    const OCCUPANT = { ...READY_STATE, projectId: 'proj_other', branch: 'newcomer', jobId: 'job_9' };
    vi.mocked(api.stopPrPreview).mockResolvedValue({ stopped: false, state: OCCUPANT });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /stop preview/i }));
    expect(await screen.findByText(/has the slot now/i)).toBeTruthy();

    // A third branch takes over: the refusal described a slot that no longer is.
    await waitFor(() => expect(statusCb).toBeTruthy());
    statusCb!({ ...READY_STATE, projectId: 'proj_1', branch: 'third-branch', jobId: 'job_7' });

    await waitFor(() => expect(screen.queryByText(/has the slot now/i)).toBeNull());
    // Back to the ordinary occupant pill for the new occupant.
    expect(screen.getByTestId('slot-note-link').textContent).toContain('third-branch');
  });

  it('does not offer an override when there is simply nothing left to stop', async () => {
    // Refused because the slot is now empty, not because someone else has it.
    // There is nothing to take over, so offering a takeover would be nonsense.
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(READY_STATE);
    vi.mocked(api.stopPrPreview).mockResolvedValue({ stopped: false, state: null });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /stop preview/i }));

    expect(await screen.findByText(/already stopped/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /stop it anyway/i })).toBeNull();
  });

  it('a normal Stop stays a single click with no override shown', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(READY_STATE);
    vi.mocked(api.stopPrPreview).mockResolvedValue({ stopped: true, state: null });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /stop preview/i }));

    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /open preview/i })).toBeNull(),
    );
    expect(screen.queryByRole('button', { name: /stop it anyway/i })).toBeNull();
    expect(screen.queryByText(/has the slot now/i)).toBeNull();
  });

  it('reflects a successful start even when no websocket event arrives', async () => {
    // REST can succeed while the socket is reconnecting. The response must be
    // folded in, or a start that worked leaves the control reading "Preview".
    vi.mocked(api.startPrPreview).mockResolvedValue({
      ...READY_STATE, status: 'preparing', port: null,
    });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /^preview$/i }));
    // statusCb is never invoked in this test — only the REST response exists.
    expect(await screen.findByText(/preparing/i)).toBeTruthy();
  });

  it('reflects a successful stop even when no websocket event arrives', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(READY_STATE);
    vi.mocked(api.stopPrPreview).mockResolvedValue(undefined as never);
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: /stop preview/i }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /open preview/i })).toBeNull(),
    );
    expect(screen.getByRole('button', { name: /^preview$/i })).toBeTruthy();
  });
});

describe('linking to the occupant\'s ticket', () => {
  it('makes the "replaces X" note a link to that ticket\'s job', async () => {
    // A bare branch name is unfindable — you cannot get from "ticket-e0000047"
    // to its ticket without hunting. This is the whole point of the link.
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch="mine" /></MemoryRouter>);
    await waitFor(() => expect(statusCb).toBeTruthy());
    statusCb!({ ...READY_STATE, projectId: 'proj_1', jobId: 'job_other', branch: 'other-branch' });

    const link = await screen.findByTestId('slot-note-link');
    expect(link.getAttribute('href')).toBe('/server/srv_1/project/proj_1/jobs/job_other');
    expect(link.textContent).toContain('other-branch');
  });

  it('says plainly that following it does not stop the preview', async () => {
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch="mine" /></MemoryRouter>);
    await waitFor(() => expect(statusCb).toBeTruthy());
    statusCb!({ ...READY_STATE, projectId: 'proj_1', jobId: 'job_other', branch: 'other-branch' });
    const link = await screen.findByTestId('slot-note-link');
    expect(link.getAttribute('title')).toMatch(/does not stop the preview/i);
  });

  it('falls back to plain text when the occupant has no job (main checkout)', async () => {
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch="mine" /></MemoryRouter>);
    await waitFor(() => expect(statusCb).toBeTruthy());
    // A main occupant carries no jobId — there is no ticket to link to.
    statusCb!({ ...READY_STATE, projectId: 'proj_1', jobId: null, branch: 'other-branch' });
    await waitFor(() => expect(screen.queryByTestId('slot-note-link')).toBeNull());
  });
});

describe('PrPreviewButton — occupant attribution + notify-me watch', () => {
  const OTHER_OWNED = {
    ...READY_STATE, branch: 'feature-a', jobId: 'job_2',
    startedByUserId: 'user_ada', startedByName: 'Ada',
    startedAt: Date.now() - 40 * 60_000, lastActivityAt: Date.now() - 2 * 60_000,
  };

  it('names WHOSE preview would be replaced, not just which branch', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(OTHER_OWNED);
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    const pill = await screen.findByTestId('slot-note-link');
    expect(pill.textContent).toContain('Ada');
    expect(pill.textContent).toContain('Fix seller ID dedupe');
    expect(pill.getAttribute('title')).toMatch(/started by ada/i);
  });

  it('a payload from an older server (no attribution fields) still renders the pill, unowned', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue({ ...READY_STATE, branch: 'feature-a', jobId: 'job_2' });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    const pill = await screen.findByTestId('slot-note-link');
    expect(pill.textContent).toContain('Fix seller ID dedupe');
    expect(pill.textContent).not.toContain('Ada');
  });

  it('offers "Notify me" while someone else holds the slot, and toggles a watch', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(OTHER_OWNED);
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} jobId="job_mine" /></MemoryRouter>);
    const bell = await screen.findByTestId('slot-watch-toggle');
    expect(bell.textContent).toMatch(/notify me/i);
    // seeded from the server: the fetch ran because the slot is held
    await waitFor(() => expect(api.fetchPrPreviewWatch).toHaveBeenCalledWith('proj_1'));

    fireEvent.click(bell);
    // The watch records the CALLER's job so the ping deep-links back here.
    await waitFor(() => expect(api.watchPrPreview).toHaveBeenCalledWith('proj_1', 'job_mine'));
    await waitFor(() => expect(screen.getByTestId('slot-watch-toggle').textContent).toMatch(/watching/i));

    fireEvent.click(screen.getByTestId('slot-watch-toggle'));
    await waitFor(() => expect(api.unwatchPrPreview).toHaveBeenCalledWith('proj_1'));
    await waitFor(() => expect(screen.getByTestId('slot-watch-toggle').textContent).toMatch(/notify me/i));
  });

  it('seeds an already-registered watch from the server', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(OTHER_OWNED);
    vi.mocked(api.fetchPrPreviewWatch).mockResolvedValue({ watching: true });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    await waitFor(() => expect(screen.getByTestId('slot-watch-toggle').textContent).toMatch(/watching/i));
  });

  it('offers no bell when this branch holds the slot itself', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(READY_STATE);
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    await screen.findByRole('button', { name: /open preview/i });
    expect(screen.queryByTestId('slot-watch-toggle')).toBeNull();
    expect(api.fetchPrPreviewWatch).not.toHaveBeenCalled();
  });

  it('offers no bell over a main occupant — main is the resting state, not a person', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue({
      ...READY_STATE, occupantKind: 'main' as const, jobId: null, branch: null,
    });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    expect((await screen.findByTestId('slot-note')).textContent).toContain('Main preview is live');
    expect(screen.queryByTestId('slot-watch-toggle')).toBeNull();
  });

  it('does not call a FAILED main preview live — it names the failure and its reason', async () => {
    // Seen in the field: the main checkout's preview died on a port conflict,
    // the server's payload said status 'failed' with the reason, and the header
    // still read "Main preview is live". The note must reflect the status.
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue({
      ...READY_STATE, occupantKind: 'main' as const, jobId: null, branch: null,
      status: 'failed' as const, port: null,
      error: 'Port 3001 is in use by another process',
    });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    const pill = await screen.findByTestId('slot-note');
    expect(pill.textContent).toMatch(/main preview failed/i);
    expect(pill.textContent).not.toMatch(/live/i);
    expect(pill.getAttribute('title')).toContain('Port 3001 is in use by another process');
  });

  it('says a main preview is still starting rather than live', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue({
      ...READY_STATE, occupantKind: 'main' as const, jobId: null, branch: null,
      status: 'starting' as const, port: null,
    });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    const pill = await screen.findByTestId('slot-note');
    expect(pill.textContent).toMatch(/main preview is starting/i);
    expect(pill.textContent).not.toMatch(/live/i);
  });

  it('does not say another branch is "previewing" when its preview has failed', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue({
      ...OTHER_OWNED, status: 'failed' as const, port: null, error: 'npm start exited with code 1',
    });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    const pill = await screen.findByTestId('slot-note-link');
    expect(pill.textContent).toMatch(/failed/i);
    expect(pill.textContent).not.toMatch(/started the preview/i);
    expect(pill.getAttribute('title')).toContain('npm start exited with code 1');
  });

  it('handles the slot freeing between render and click (alreadyFree)', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(OTHER_OWNED);
    vi.mocked(api.watchPrPreview).mockResolvedValue({ watching: false, alreadyFree: true });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByTestId('slot-watch-toggle'));
    await waitFor(() => expect(api.watchPrPreview).toHaveBeenCalled());
    // no watch was parked — the button stays in its off state
    await waitFor(() => expect(screen.getByTestId('slot-watch-toggle').textContent).toMatch(/notify me/i));
  });

  it('the waiting chip opens a list of WHO is waiting', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue({
      ...READY_STATE,
      watchersCount: 2,
      watchers: [
        { userId: 'u1', name: 'Grace', since: Date.now() - 5 * 60_000 },
        { userId: 'u2', name: null, since: Date.now() - 60_000 },
      ],
    });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByTestId('slot-waiting-count'));
    const dialog = screen.getByRole('dialog', { name: /waiting for this preview/i });
    expect(dialog.textContent).toContain('Grace');
    expect(dialog.textContent).toContain('A teammate');
    expect(dialog.textContent).toMatch(/waiting 5m/);
  });

  it('never offers to watch YOUR OWN preview viewed from another branch', async () => {
    // Alice (user_me) holds the slot with feature-a and is looking at branch B:
    // "replaces feature-a" is true, but waiting on yourself is not a thing.
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue({
      ...OTHER_OWNED, startedByUserId: 'user_me', startedByName: 'Me',
    });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    await screen.findByTestId('slot-note-link');
    expect(screen.queryByTestId('slot-watch-toggle')).toBeNull();
    expect(api.fetchPrPreviewWatch).not.toHaveBeenCalled();
  });

  it('a GET issued under occupant A cannot paint state after B takes over', async () => {
    // GET #1 leaves while A holds the slot and hangs; the slot changes hands
    // to B (which triggers GET #2); then #1 finally resolves `watching:true` —
    // a truth about a consumed epoch that must NOT render as "Watching" for B.
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(OTHER_OWNED);
    const pending: Array<(w: { watching: boolean }) => void> = [];
    vi.mocked(api.fetchPrPreviewWatch).mockImplementation(
      () => new Promise((r) => { pending.push(r); }) as ReturnType<typeof api.fetchPrPreviewWatch>,
    );
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    await waitFor(() => expect(pending).toHaveLength(1));

    await waitFor(() => expect(statusCb).toBeTruthy());
    statusCb!({ ...OTHER_OWNED, branch: 'feature-b', jobId: 'job_3', startedByUserId: 'user_bob', startedByName: 'Bob' });
    await waitFor(() => expect(pending).toHaveLength(2));

    pending[0]({ watching: true }); // stale epoch — must be discarded
    pending[1]({ watching: false });
    await waitFor(() => expect(screen.getByTestId('slot-watch-toggle').textContent).toMatch(/notify me/i));
  });

  it('a toggle POST resolving across a handover triggers a re-learn, not a guess', async () => {
    // A response from a superseded epoch is ambiguous: the mutation may have
    // executed before the handover (watch since consumed) or after (row is
    // live). The UI must re-ask the server rather than trust either snapshot.
    // Ordering exercised here: the POST executed AFTER the handover's refetch,
    // so the row EXISTS and the final state must be "Watching".
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(OTHER_OWNED);
    vi.mocked(api.fetchPrPreviewWatch)
      .mockResolvedValueOnce({ watching: false }) // epoch A: initial state
      .mockResolvedValueOnce({ watching: false }) // epoch B refetch, POST not yet landed
      .mockResolvedValueOnce({ watching: true }); // re-learn after the stale POST response
    let resolvePost: (w: { watching: boolean; alreadyFree: boolean }) => void = () => {};
    vi.mocked(api.watchPrPreview).mockReturnValue(
      new Promise((r) => { resolvePost = r; }) as ReturnType<typeof api.watchPrPreview>,
    );
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByTestId('slot-watch-toggle'));
    await waitFor(() => expect(api.watchPrPreview).toHaveBeenCalled());

    await waitFor(() => expect(statusCb).toBeTruthy());
    statusCb!({ ...OTHER_OWNED, branch: 'feature-b', jobId: 'job_3', startedByUserId: 'user_bob', startedByName: 'Bob' });
    await waitFor(() => expect(api.fetchPrPreviewWatch).toHaveBeenCalledTimes(2));
    resolvePost({ watching: true, alreadyFree: false }); // stale-epoch response
    // …which must trigger GET #3 and converge on the row's real state.
    await waitFor(() => expect(api.fetchPrPreviewWatch).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.getByTestId('slot-watch-toggle').textContent).toMatch(/watching/i));
  });

  it('re-fetches the watch state when the occupant changes hands — a fired watch must not linger as "Watching"', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(OTHER_OWNED);
    vi.mocked(api.fetchPrPreviewWatch).mockResolvedValueOnce({ watching: true });
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    await waitFor(() => expect(screen.getByTestId('slot-watch-toggle').textContent).toMatch(/watching/i));

    // Slot changes hands: the old occupancy ended (server consumed the watch),
    // a new one arrived. The bell must re-learn its state, not assume.
    vi.mocked(api.fetchPrPreviewWatch).mockResolvedValueOnce({ watching: false });
    await waitFor(() => expect(statusCb).toBeTruthy());
    statusCb!({ ...OTHER_OWNED, branch: 'feature-b', jobId: 'job_3', startedByUserId: 'user_bob', startedByName: 'Bob' });
    await waitFor(() => expect(api.fetchPrPreviewWatch).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('slot-watch-toggle').textContent).toMatch(/notify me/i));
  });

  it('a delayed pre-mutation GET cannot overwrite the relearn GET that superseded it', async () => {
    // Ordering: GET#2 (epoch B refetch) is issued BEFORE the POST lands and
    // its response is delayed past the POST's. The stale POST triggers a
    // relearn (GET#3). GET#2's pre-mutation `false` must be discarded —
    // latest-issued wins — and GET#3's row-truth `true` must stand.
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(OTHER_OWNED);
    const gets: Array<(w: { watching: boolean }) => void> = [];
    vi.mocked(api.fetchPrPreviewWatch).mockImplementation(
      () => new Promise((r) => { gets.push(r); }) as ReturnType<typeof api.fetchPrPreviewWatch>,
    );
    let resolvePost: (w: { watching: boolean; alreadyFree: boolean }) => void = () => {};
    vi.mocked(api.watchPrPreview).mockReturnValue(
      new Promise((r) => { resolvePost = r; }) as ReturnType<typeof api.watchPrPreview>,
    );
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    await waitFor(() => expect(gets).toHaveLength(1));
    gets[0]({ watching: false });
    fireEvent.click(await screen.findByTestId('slot-watch-toggle'));

    await waitFor(() => expect(statusCb).toBeTruthy());
    statusCb!({ ...OTHER_OWNED, branch: 'feature-b', jobId: 'job_3', startedByUserId: 'user_bob', startedByName: 'Bob' });
    await waitFor(() => expect(gets).toHaveLength(2)); // GET#2 pending

    resolvePost({ watching: true, alreadyFree: false }); // stale epoch → relearn
    await waitFor(() => expect(gets).toHaveLength(3)); // GET#3 issued

    gets[1]({ watching: false }); // delayed pre-mutation snapshot — discarded
    gets[2]({ watching: true });  // relearn truth
    await waitFor(() => expect(screen.getByTestId('slot-watch-toggle').textContent).toMatch(/watching/i));
  });

  it('a REJECTED toggle relearns from the server — the mutation may still have applied', async () => {
    // The POST inserts the row server-side but the response is lost. Leaving
    // the old state would show "Notify me" for a live watch; instead the
    // catch forces a refetch, which reads the row's real state.
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(OTHER_OWNED);
    vi.mocked(api.fetchPrPreviewWatch)
      .mockResolvedValueOnce({ watching: false })
      .mockResolvedValueOnce({ watching: true }); // truth after the lost response
    vi.mocked(api.watchPrPreview).mockRejectedValueOnce(new Error('response lost'));
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    fireEvent.click(await screen.findByTestId('slot-watch-toggle'));
    await waitFor(() => expect(api.fetchPrPreviewWatch).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByTestId('slot-watch-toggle').textContent).toMatch(/watching/i));
  });

  it('renders no bell at all against an older server whose watch endpoint 404s', async () => {
    vi.mocked(api.fetchPrPreviewState).mockResolvedValue(OTHER_OWNED);
    vi.mocked(api.fetchPrPreviewWatch).mockRejectedValue(new Error('Request failed: 404'));
    render(<MemoryRouter><PrPreviewButton projectId="proj_1" branch={BRANCH} /></MemoryRouter>);
    await screen.findByTestId('slot-note-link');
    await waitFor(() => expect(api.fetchPrPreviewWatch).toHaveBeenCalled());
    expect(screen.queryByTestId('slot-watch-toggle')).toBeNull();
  });
});
