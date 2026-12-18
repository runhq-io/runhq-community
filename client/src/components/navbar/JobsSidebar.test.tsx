// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { JobsSidebar } from './JobsSidebar';
import { useConnectionStore } from '@runhq/ui';
import { useJobStore } from '@runhq/ui';
import { useAuthStore } from '@runhq/ui';
import { useUserDirectoryStore } from '@runhq/ui';
import { usePresenceStore } from '@runhq/ui';
import { useTodoStore } from '../../stores/todoStore';
import type { Job } from '@runhq/server-protocol';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}));

const WS_ID = 'ws-123';
const PROJECT_ID = 'proj-abc';

// Two jobs in the same project. Both have ownerUserId=null so they land in the
// single "System" bucket → groupJobsByOwner yields one group → no owner headers.
function makeJob(over: Partial<Job>): Job {
  return {
    id: 'job-x',
    serverId: WS_ID,
    projectId: PROJECT_ID,
    agentId: null,
    name: 'Job X',
    status: 'idle',
    ownerUserId: null,
    channelId: null,
    sortOrder: 0,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  } as Job;
}

const jobA = makeJob({ id: 'job-a', name: 'Alpha Job', sortOrder: 0 });
const jobB = makeJob({ id: 'job-b', name: 'Beta Job', sortOrder: 1 });

describe('JobsSidebar', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    // isOwner=true → useIsAdmin() returns true, so the admin-only New Job
    // button renders. (It would also default to true via myPermissions=null,
    // but we seed it explicitly so the admin assertions are unambiguous.)
    useConnectionStore.setState({ serverId: WS_ID, isOwner: true, isLocalDev: false, myPermissions: null });
    // `name` is required on the auth User type — presence self-avatar uses it.
    useAuthStore.setState({ user: { id: 'u-1', name: 'Me' } as any });
    useJobStore.setState({ jobs: new Map(), selectedJobId: null, quickTaskProjectId: null });
    usePresenceStore.setState({ users: [] });
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    document.body.removeChild(container);
  });

  function seedTwoJobs() {
    useJobStore.setState({ jobs: new Map([[jobA.id, jobA], [jobB.id, jobB]]) });
  }

  it('renders both job names with no owner headers (single bucket)', () => {
    seedTwoJobs();
    act(() => {
      root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />);
    });
    expect(container.textContent).toContain('Alpha Job');
    expect(container.textContent).toContain('Beta Job');
    // No owner header label (System) should appear when there is only one bucket.
    expect(container.textContent).not.toContain('System');
  });

  it('clicking a job row calls onSelectJob with that job id', () => {
    seedTwoJobs();
    const onSelectJob = vi.fn();
    act(() => {
      root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={onSelectJob} />);
    });
    const rows = Array.from(container.querySelectorAll('a'));
    const betaRow = rows.find((a) => a.textContent?.includes('Beta Job'));
    expect(betaRow, 'Beta Job row should exist').toBeTruthy();
    act(() => { betaRow!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(onSelectJob).toHaveBeenCalledWith('job-b');
  });

  it('selected job row gets the selected styling', () => {
    seedTwoJobs();
    useJobStore.setState({ selectedJobId: 'job-a' });
    act(() => {
      root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />);
    });
    const rows = Array.from(container.querySelectorAll('a'));
    const alphaRow = rows.find((a) => a.textContent?.includes('Alpha Job'));
    expect(alphaRow!.getAttribute('aria-current')).toBe('true');
    expect(alphaRow!.className).toContain('bg-slate-700/80');
  });

  it('renders an empty state when the project has no jobs', () => {
    // jobs map seeded with a job for a DIFFERENT project — none match PROJECT_ID.
    useJobStore.setState({ jobs: new Map([['other', makeJob({ id: 'other', projectId: 'other-proj' })]]) });
    act(() => {
      root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />);
    });
    expect(container.textContent).toContain('No jobs yet');
  });

  it('header renders a search control and an admin New Job control', () => {
    seedTwoJobs();
    act(() => {
      root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />);
    });
    expect(container.querySelector('button[aria-label="Search jobs"]'), 'search toggle should render').toBeTruthy();
    expect(container.querySelector('button[aria-label="New job"]'), 'admin New Job button should render').toBeTruthy();
  });

  it('hides the New Job control for non-admins (search stays visible)', () => {
    seedTwoJobs();
    // Non-owner with a permissions object that lacks administrator → not admin.
    useConnectionStore.setState({ isOwner: false, isLocalDev: false, myPermissions: { administrator: false } as any });
    act(() => {
      root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />);
    });
    expect(container.querySelector('button[aria-label="New job"]'), 'New Job hidden for non-admin').toBeFalsy();
    expect(container.querySelector('button[aria-label="Search jobs"]'), 'search still visible').toBeTruthy();
  });

  // New Job is the list's primary action; a bare 20px "+" glyph in the
  // header corner read as chrome and went unnoticed (on phones it wasn't even
  // a touch target). It is a labelled, filled button at every breakpoint.
  it('the New Job control is a labelled, filled button at every size', () => {
    seedTwoJobs();
    act(() => {
      root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />);
    });
    const newJobBtn = container.querySelector('button[aria-label="New job"]') as HTMLButtonElement;
    expect(newJobBtn.textContent).toBe('New job');
    const label = newJobBtn.querySelector('span')!;
    expect(label.className, 'label must not be hidden at any breakpoint').not.toMatch(/\bhidden\b/);
    expect(newJobBtn.className, 'filled at every size').toMatch(/\bbg-blue-300\b/);
    expect(newJobBtn.className, 'desktop must not fall back to a transparent glyph').not.toMatch(/lg:bg-transparent/);
  });

  it('clicking New Job sets quickTaskProjectId to the project id', () => {
    seedTwoJobs();
    act(() => {
      root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />);
    });
    const newJobBtn = container.querySelector('button[aria-label="New job"]') as HTMLButtonElement;
    expect(newJobBtn).toBeTruthy();
    act(() => { newJobBtn.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(useJobStore.getState().quickTaskProjectId).toBe(PROJECT_ID);
  });

  it('with search open and a query, only jobs matching by name render', () => {
    seedTwoJobs();
    act(() => {
      root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />);
    });
    // Open search.
    const searchToggle = container.querySelector('button[aria-label="Search jobs"]') as HTMLButtonElement;
    act(() => { searchToggle.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    const input = container.querySelector('input[type="text"]') as HTMLInputElement;
    expect(input, 'search input should appear').toBeTruthy();
    // Type "alpha" → only "Alpha Job" should remain.
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, 'alpha');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).toContain('Alpha Job');
    expect(container.textContent).not.toContain('Beta Job');
  });

  it('shows "No matching jobs" when a query matches nothing', async () => {
    seedTwoJobs();
    act(() => {
      root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />);
    });
    const searchToggle = container.querySelector('button[aria-label="Search jobs"]') as HTMLButtonElement;
    act(() => { searchToggle.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    const input = container.querySelector('input[type="text"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, 'zzzz-nope');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await vi.waitFor(() => expect(container.textContent).toContain('No matching jobs'));
  });

  it('a typed search shows an in-field clear button that empties it and keeps focus', () => {
    seedTwoJobs();
    act(() => {
      root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />);
    });
    const searchToggle = container.querySelector('button[aria-label="Search jobs"]') as HTMLButtonElement;
    act(() => { searchToggle.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    const input = container.querySelector('input[type="text"]') as HTMLInputElement;
    expect(container.querySelector('button[aria-label="Clear search"]'), 'no clear button while empty').toBeFalsy();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      setter.call(input, 'alpha');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.textContent).not.toContain('Beta Job');
    const clear = container.querySelector('button[aria-label="Clear search"]') as HTMLButtonElement;
    expect(clear, 'clear button should appear once text is typed').toBeTruthy();
    act(() => { clear.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(input.value).toBe('');
    expect(document.activeElement).toBe(input);
    expect(container.textContent).toContain('Alpha Job');
    expect(container.textContent).toContain('Beta Job');
    expect(container.querySelector('button[aria-label="Clear search"]')).toBeFalsy();
  });

  it('shows a job count in each owner group header', () => {
    // Seed the user directory so two owners resolve to names → two buckets, and
    // owner headers render. u-1 (current user) owns two jobs, u-2 owns one.
    useUserDirectoryStore.setState({
      byServer: new Map([[WS_ID, new Map([
        ['u-1', { name: 'Me', avatarUrl: null }],
        ['u-2', { name: 'Pat', avatarUrl: null }],
      ])]]),
    });
    useJobStore.setState({
      jobs: new Map([
        ['j1', makeJob({ id: 'j1', name: 'One', ownerUserId: 'u-1', sortOrder: 0 })],
        ['j2', makeJob({ id: 'j2', name: 'Two', ownerUserId: 'u-1', sortOrder: 1 })],
        ['j3', makeJob({ id: 'j3', name: 'Three', ownerUserId: 'u-2', sortOrder: 2 })],
      ]),
    });
    act(() => {
      root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />);
    });
    // Group header buttons carry the `select-none` class.
    const headers = Array.from(container.querySelectorAll('button.select-none'));
    const meHeader = headers.find((b) => b.textContent?.includes('Me'));
    const patHeader = headers.find((b) => b.textContent?.includes('Pat'));
    expect(meHeader?.textContent).toContain('2');
    expect(patHeader?.textContent).toContain('1');
  });

  // ── Presence avatars (who is viewing each job) ────────────────────────────
  // The legacy sidebar marked jobs with an AvatarStack of the humans currently
  // focused on them (presence `focusedJobId`). The Jobs-tab sidebar must show
  // the same marker — these tests pin that behavior.

  it('shows an avatar on a job row for a remote user focused on that job', () => {
    seedTwoJobs();
    usePresenceStore.setState({
      users: [{ userId: 'u-2', name: 'Pat', focusedChannelId: null, focusedJobId: 'job-a', connectedAt: new Date(0) }],
    });
    act(() => {
      root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />);
    });
    const rows = Array.from(container.querySelectorAll('a'));
    const alphaRow = rows.find((a) => a.textContent?.includes('Alpha Job'));
    const betaRow = rows.find((a) => a.textContent?.includes('Beta Job'));
    expect(alphaRow!.querySelector('[title="Pat"]'), "Pat's avatar should appear on the watched job").toBeTruthy();
    expect(betaRow!.querySelector('[title="Pat"]'), "Pat's avatar should not appear on other jobs").toBeFalsy();
  });

  it("shows the current user's own avatar on their selected job", () => {
    seedTwoJobs();
    useAuthStore.setState({ user: { id: 'u-1', name: 'Me' } as any });
    useJobStore.setState({ selectedJobId: 'job-b' });
    act(() => {
      root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />);
    });
    const rows = Array.from(container.querySelectorAll('a'));
    const betaRow = rows.find((a) => a.textContent?.includes('Beta Job'));
    expect(betaRow!.querySelector('[title="Me"]'), 'own avatar should appear on the selected job').toBeTruthy();
  });

  it("shows the linked ticket's lifecycle indicator on the job row (not an unread count)", () => {
    // job-a is linked to a ticket that has been reviewed → the row should surface
    // a "Reviewed" status icon where the old blue unread count used to be.
    useTodoStore.setState({
      todos: new Map([[
        'todo-1',
        { id: 'todo-1', projectId: PROJECT_ID, channelId: 'c1', title: 'T', status: 'reviewed', upvotes: 0, createdAt: 1, updatedAt: 1 } as any,
      ]]),
    });
    useJobStore.setState({ jobs: new Map([[jobA.id, { ...jobA, todoId: 'todo-1' }]]) });
    act(() => {
      root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />);
    });
    const rows = Array.from(container.querySelectorAll('a'));
    const alphaRow = rows.find((a) => a.textContent?.includes('Alpha Job'));
    expect(alphaRow!.querySelector('[aria-label="Reviewed"]'), 'lifecycle icon should render on the row').toBeTruthy();
    // The replaced unread badge used a bg-blue-500 numeric pill — it must be gone.
    expect(alphaRow!.querySelector('.bg-blue-500')).toBeFalsy();
  });

  it('surfaces a job matched by chat content even when its name does not match', async () => {
    seedTwoJobs();
    // Query that matches NO job name; the server reports job-b matches by chat.
    const searchChat = vi.fn().mockResolvedValue(['job-b']);
    (window as any).server = { jobs: { searchChat } };
    try {
      act(() => {
        root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />);
      });
      const searchToggle = container.querySelector('button[aria-label="Search jobs"]') as HTMLButtonElement;
      act(() => { searchToggle.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
      const input = container.querySelector('input[type="text"]') as HTMLInputElement;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
      act(() => {
        setter.call(input, 'needle');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      // Let the 200ms debounce fire + the resolved promise + the re-render flush.
      await act(async () => { await new Promise((r) => setTimeout(r, 260)); });

      expect(searchChat).toHaveBeenCalledWith(PROJECT_ID, 'needle');
      // Beta Job has no name match — it only shows because of the chat match.
      expect(container.textContent).toContain('Beta Job');
      // Alpha Job neither name-matches nor chat-matches → hidden.
      expect(container.textContent).not.toContain('Alpha Job');
    } finally {
      delete (window as any).server;
    }
  });
});

// ─── Context menu (right-click on a job row) ─────────────────────────────────
//
// The legacy left sidebar offered a right-click menu on job rows
// (Rename / Update Status / End Session / Delete). The Jobs-tab sidebar must
// offer the same menu — these tests pin that behavior.
describe('JobsSidebar context menu', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useConnectionStore.setState({ serverId: WS_ID, isOwner: true, isLocalDev: false, myPermissions: null });
    // `name` is required on the auth User type — presence self-avatar uses it.
    useAuthStore.setState({ user: { id: 'u-1', name: 'Me' } as any });
    useJobStore.setState({ jobs: new Map(), selectedJobId: null, quickTaskProjectId: null });
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    document.body.removeChild(container);
    vi.useRealTimers();
  });

  function renderWithJob(job: Job) {
    useJobStore.setState({ jobs: new Map([[job.id, job]]) });
    act(() => {
      root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />);
    });
  }

  function rightClickRow(name: string) {
    const rows = Array.from(container.querySelectorAll('a'));
    const row = rows.find((a) => a.textContent?.includes(name));
    expect(row, `${name} row should exist`).toBeTruthy();
    act(() => {
      row!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    });
  }

  /**
   * A menu item by its EXACT label. `menuItem` matches on a substring, which is
   * ambiguous for "Archive" — the sidebar's own "Archived" section header is a
   * button in the same document.
   */
  function exactMenuItem(label: string): HTMLButtonElement | undefined {
    return Array.from(document.body.querySelectorAll('button'))
      .find((b) => b.textContent?.trim() === label) as HTMLButtonElement | undefined;
  }

  /** The menu portals to document.body — find a menu item button by its text. */
  function menuItem(label: string): HTMLButtonElement | undefined {
    return Array.from(document.body.querySelectorAll('button'))
      .find((b) => b.textContent?.trim() === label || b.textContent?.includes(label)) as HTMLButtonElement | undefined;
  }

  it('opens the menu for a plain member on their own job — Archive there, Delete not (that takes Manage jobs)', () => {
    // The reported case: her own job, and nothing in the list to bring it back with.
    useConnectionStore.setState({ serverId: WS_ID, isOwner: false, isLocalDev: false, myPermissions: {} });
    useAuthStore.setState({ user: { id: 'u_joyce' } } as never);
    renderWithJob(makeJob({ id: 'job-a', name: 'Alpha Job', status: 'completed', startedByUserId: 'u_joyce', ownerUserId: 'u_joyce' }));
    rightClickRow('Alpha Job');
    expect(exactMenuItem('Archive'), 'Archive should appear on her own job').toBeTruthy();
    expect(menuItem('Delete'), 'Delete takes manage_jobs').toBeFalsy();
  });

  it('opens no menu for a plain member on a teammate’s job', () => {
    useConnectionStore.setState({ serverId: WS_ID, isOwner: false, isLocalDev: false, myPermissions: {} });
    useAuthStore.setState({ user: { id: 'u_teammate' } } as never);
    renderWithJob(makeJob({ id: 'job-a', name: 'Alpha Job', status: 'completed', startedByUserId: 'u_joyce', ownerUserId: 'u_joyce' }));
    rightClickRow('Alpha Job');
    expect(menuItem('Rename')).toBeFalsy();
  });

  it('right-click on an active job opens a menu with Rename + End Session (no Delete)', () => {
    renderWithJob(makeJob({ id: 'job-a', name: 'Alpha Job', status: 'working' }));
    rightClickRow('Alpha Job');
    expect(menuItem('Rename'), 'Rename item should appear').toBeTruthy();
    expect(menuItem('endSession'), 'End Session item should appear').toBeTruthy();
    expect(menuItem('Delete'), 'Delete should not appear for an active job').toBeFalsy();
  });

  it('right-click on a completed job offers Delete instead of End Session', () => {
    renderWithJob(makeJob({ id: 'job-a', name: 'Alpha Job', status: 'completed' }));
    rightClickRow('Alpha Job');
    expect(menuItem('Delete'), 'Delete item should appear').toBeTruthy();
    expect(menuItem('endSession'), 'End Session should not appear for a completed job').toBeFalsy();
  });

  it('does not open the menu for non-admins', () => {
    useConnectionStore.setState({ isOwner: false, isLocalDev: false, myPermissions: { administrator: false } as any });
    renderWithJob(makeJob({ id: 'job-a', name: 'Alpha Job', status: 'working' }));
    rightClickRow('Alpha Job');
    expect(menuItem('Rename'), 'no menu for non-admin').toBeFalsy();
  });

  it('End Session → Confirm ends the job (session closed, archived) and never deletes it', async () => {
    const endJob = vi.fn().mockResolvedValue({ worktree: null });
    const deleteJob = vi.fn().mockResolvedValue(undefined);
    useJobStore.setState({ endJob, deleteJob } as any);
    renderWithJob(makeJob({ id: 'job-a', name: 'Alpha Job', status: 'working' }));
    rightClickRow('Alpha Job');
    act(() => { menuItem('endSession')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    const confirmBtn = menuItem('Confirm');
    expect(confirmBtn, 'confirm modal should appear').toBeTruthy();
    await act(async () => {
      confirmBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    // Ending always states its worktree intent; with no cleanup on offer
    // (no verdict fetched here) that intent is "leave it alone".
    expect(endJob).toHaveBeenCalledWith('job-a', { cleanupWorktree: false, discardWork: false });
    // The job's conversation is what its task continues from later.
    expect(deleteJob).not.toHaveBeenCalled();
  });

  it('Delete → Confirm deletes a completed job', async () => {
    const deleteJob = vi.fn().mockResolvedValue({ worktree: null });
    useJobStore.setState({ deleteJob } as any);
    renderWithJob(makeJob({ id: 'job-a', name: 'Alpha Job', status: 'completed' }));
    rightClickRow('Alpha Job');
    act(() => { menuItem('Delete')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    const confirmBtn = menuItem('Confirm');
    expect(confirmBtn, 'confirm modal should appear').toBeTruthy();
    await act(async () => {
      confirmBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(deleteJob).toHaveBeenCalledWith('job-a', { cleanupWorktree: false, discardWork: false });
  });

  it('Pin → setJobPinned(true); the menu closes', () => {
    const setJobPinned = vi.fn().mockResolvedValue(true);
    useJobStore.setState({ setJobPinned } as any);
    renderWithJob(makeJob({ id: 'job-a', name: 'Alpha Job', status: 'completed', pinnedAt: null }));
    rightClickRow('Alpha Job');
    const pin = menuItem('Pin');
    expect(pin, 'Pin item should appear on an unpinned job').toBeTruthy();
    expect(menuItem('Unpin'), 'no Unpin on an unpinned job').toBeFalsy();
    act(() => { pin!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(setJobPinned).toHaveBeenCalledWith('job-a', true);
    expect(menuItem('Rename'), 'menu should close after pinning').toBeFalsy();
  });

  it('a pinned job offers Unpin instead of Pin', () => {
    const setJobPinned = vi.fn().mockResolvedValue(true);
    useJobStore.setState({ setJobPinned } as any);
    renderWithJob(makeJob({ id: 'job-a', name: 'Alpha Job', status: 'completed', pinnedAt: 1000 }));
    rightClickRow('Alpha Job');
    const unpin = menuItem('Unpin');
    expect(unpin, 'Unpin item should appear on a pinned job').toBeTruthy();
    act(() => { unpin!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(setJobPinned).toHaveBeenCalledWith('job-a', false);
  });

  it('Archive → setJobArchived(true); the menu closes', () => {
    const setJobArchived = vi.fn().mockResolvedValue(true);
    useJobStore.setState({ setJobArchived } as any);
    renderWithJob(makeJob({ id: 'job-a', name: 'Alpha Job', status: 'completed' }));
    rightClickRow('Alpha Job');
    const archive = exactMenuItem('Archive');
    expect(archive, 'Archive item should appear on a live job').toBeTruthy();
    expect(exactMenuItem('Unarchive'), 'no Unarchive on a live job').toBeFalsy();
    act(() => { archive!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(setJobArchived).toHaveBeenCalledWith('job-a', true);
    expect(menuItem('Rename'), 'menu should close after archiving').toBeFalsy();
  });

  it('an archived job offers Unarchive — the way back from a job a deploy took away', () => {
    const setJobArchived = vi.fn().mockResolvedValue(true);
    useJobStore.setState({ setJobArchived } as any);
    const job = makeJob({ id: 'job-a', name: 'Alpha Job', status: 'completed', archivedAt: 1700 });
    useJobStore.setState({ jobs: new Map([[job.id, job]]), selectedJobId: job.id });
    act(() => { root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />); });

    rightClickRow('Alpha Job');
    const unarchive = exactMenuItem('Unarchive');
    expect(unarchive, 'Unarchive item should appear on an archived job').toBeTruthy();
    expect(exactMenuItem('Archive'), 'Archive and Unarchive are one slot, not two').toBeFalsy();
    act(() => { unarchive!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(setJobArchived).toHaveBeenCalledWith('job-a', false);
  });

  it('an archived row says WHY it was archived', () => {
    const job = makeJob({
      id: 'job-a',
      name: 'Alpha Job',
      status: 'completed',
      archivedAt: 1700,
      archiveReason: {
        kind: 'deploy_promotion',
        environmentId: 'denv_1',
        environmentName: 'production',
        deployId: 'dep_1',
        commitSha: '0123456789ab',
        gitBranch: 'ticket-e0000031',
        triggeredByUserId: null,
      },
    } as any);
    useJobStore.setState({ jobs: new Map([[job.id, job]]), selectedJobId: job.id });
    act(() => { root.render(<JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} />); });

    const glyph = container.querySelector('[aria-label="Archived job"]');
    expect(glyph, 'the archived glyph is on the row').toBeTruthy();
    act(() => {
      glyph!.parentElement!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    const explanation = document.body.querySelector('[role="tooltip"]')?.textContent ?? '';
    expect(explanation, 'the tooltip names the deploy that archived it').toContain('production');
    expect(explanation).toContain('ticket-e0000031');
  });

  it('a pinned job row shows the pin glyph', () => {
    renderWithJob(makeJob({ id: 'job-a', name: 'Alpha Job', status: 'completed', pinnedAt: 1000 }));
    expect(container.querySelector('[aria-label="Pinned"]'), 'pin glyph on the row').toBeTruthy();
  });

  it('Rename swaps the row to an input; Enter commits via renameJob', async () => {
    const renameJob = vi.fn().mockResolvedValue(undefined);
    useJobStore.setState({ renameJob } as any);
    renderWithJob(makeJob({ id: 'job-a', name: 'Alpha Job', status: 'working' }));
    rightClickRow('Alpha Job');
    act(() => { menuItem('Rename')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    const input = container.querySelector('input[type="text"], input:not([type])') as HTMLInputElement;
    expect(input, 'inline rename input should appear').toBeTruthy();
    expect(input.value).toBe('Alpha Job');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(input, 'Renamed Job');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await Promise.resolve();
    });
    expect(renameJob).toHaveBeenCalledWith('job-a', 'Renamed Job');
  });

  it('job linked to a todo offers Update Status; picking a status updates the todo', async () => {
    const updateTodo = vi.fn().mockResolvedValue(undefined);
    useTodoStore.setState({ updateTodo } as any);
    renderWithJob(makeJob({ id: 'job-a', name: 'Alpha Job', status: 'working', todoId: 'todo-1' } as Partial<Job>));
    rightClickRow('Alpha Job');
    const statusItem = menuItem('Job status');
    expect(statusItem, 'Task status item should appear').toBeTruthy();
    // Submenu opens on hover of the wrapper. React implements onMouseEnter via
    // delegated mouseover, so dispatch a bubbling mouseover.
    act(() => {
      statusItem!.parentElement!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    const inProgress = menuItem('statusInProgress');
    expect(inProgress, 'status options should appear').toBeTruthy();
    await act(async () => {
      inProgress!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(updateTodo).toHaveBeenCalledWith('todo-1', { status: 'in_progress' });
  });
});
