// @vitest-environment jsdom
/**
 * End Session → "Also delete the worktree".
 *
 * The offer is driven entirely by the server's own guard
 * (`GET /jobs/:id/worktree-cleanup`) rather than by anything the client derives,
 * so the checkbox can never promise a cleanup the close path then declines.
 * When the guard says no, no checkbox appears at all and ending a session
 * behaves exactly as it always has.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { JobsSidebar } from '../navbar/JobsSidebar';
import { JobNoticeHost, useJobNoticeStore } from './JobConfirmDialog';
import { useConnectionStore, useJobStore, useAuthStore } from '@runhq/ui';
import type { Job } from '@runhq/server-protocol';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}));

const WS_ID = 'ws-123';
const PROJECT_ID = 'proj-abc';

function makeJob(over: Partial<Job>): Job {
  return {
    id: 'job-a',
    serverId: WS_ID,
    projectId: PROJECT_ID,
    agentId: null,
    name: 'Alpha Job',
    status: 'working',
    ownerUserId: null,
    gitBranch: 'ticket-abc',
    gitWorktreePath: '/wt/ticket-abc',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...over,
  } as unknown as Job;
}

describe('End Session — worktree cleanup offer', () => {
  let container: HTMLDivElement;
  let root: Root;
  let endJob: ReturnType<typeof vi.fn>;
  let worktreeCleanupVerdict: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    // Fake timers for the whole file, so nothing a test schedules can fire
    // during a later one against whichever spy the store holds by then.
    vi.useFakeTimers();
    useConnectionStore.setState({ serverId: WS_ID, isOwner: true, isLocalDev: false, myPermissions: null });
    useAuthStore.setState({ user: { id: 'u-1', name: 'Me' } as any });
    // The store's shape on an ordinary successful close: ended, no cleanup outcome.
    endJob = vi.fn().mockResolvedValue({ worktree: null });
    useJobStore.setState({ jobs: new Map(), selectedJobId: null, quickTaskProjectId: null, endJob, deleteJob: vi.fn() } as any);
    worktreeCleanupVerdict = vi.fn().mockResolvedValue({ safe: true, reason: 'merged', branch: 'ticket-abc' });
    (window as any).server = { jobs: { worktreeCleanupVerdict } };
    useJobNoticeStore.setState({ notices: [] });
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    document.body.removeChild(container);
    delete (window as any).server;
    vi.useRealTimers();
  });

  function openEndSession(job: Job) {
    useJobStore.setState({ jobs: new Map([[job.id, job]]) });
    act(() => { root.render(<><JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} /><JobNoticeHost /></>); });
    const row = Array.from(container.querySelectorAll('a')).find((a) => a.textContent?.includes(job.name));
    act(() => {
      row!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    });
    const end = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes('endSession'));
    act(() => { end!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  }

  const cleanupBox = () => document.body.querySelector('input[type="checkbox"][data-testid="cleanup-worktree"]') as HTMLInputElement | null;
  const confirmBtn = () => Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Confirm') as HTMLButtonElement;

  it('offers cleanup, checked, when the server says the worktree is safe to remove', async () => {
    openEndSession(makeJob({}));
    await act(async () => { await Promise.resolve(); });

    expect(worktreeCleanupVerdict).toHaveBeenCalledWith('job-a');
    const box = cleanupBox();
    expect(box, 'the cleanup checkbox should be offered').toBeTruthy();
    expect(box!.checked, 'and checked by default').toBe(true);
  });

  it('asks the server to clean up when confirmed with the box ticked', async () => {
    openEndSession(makeJob({}));
    await act(async () => { await Promise.resolve(); });

    await act(async () => {
      confirmBtn().dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(endJob).toHaveBeenCalledWith('job-a', { cleanupWorktree: true, discardWork: false });
  });

  it('leaves the worktree alone when the box is unticked', async () => {
    openEndSession(makeJob({}));
    await act(async () => { await Promise.resolve(); });

    // A real click — React maps a checkbox's onChange off the click event, so
    // assigning `.checked` directly would be reverted by the controlled input.
    const box = cleanupBox()!;
    act(() => { box.click(); });
    expect(box.checked, 'the click should have unticked it').toBe(false);
    await act(async () => {
      confirmBtn().dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(endJob).toHaveBeenCalledWith('job-a', { cleanupWorktree: false, discardWork: false });
  });

  it('offers nothing when the branch still has unmerged work', async () => {
    worktreeCleanupVerdict.mockResolvedValue({ safe: false, reason: 'unmerged', branch: 'ticket-abc' });
    openEndSession(makeJob({}));
    await act(async () => { await Promise.resolve(); });

    expect(cleanupBox(), 'no cleanup offer for unmerged work').toBeFalsy();

    await act(async () => {
      confirmBtn().dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(endJob).toHaveBeenCalledWith('job-a', { cleanupWorktree: false, discardWork: false });
  });

  // A change can turn out not worth merging or keeping: the server
  // says only the job's own work stands in the way, so the box is offered —
  // unticked, and ticking it discards that work.
  it('offers cleanup UNticked when only the job\'s own unmerged work would be lost', async () => {
    worktreeCleanupVerdict.mockResolvedValue({ safe: false, reason: 'unmerged', branch: 'ticket-abc', discardable: true });
    openEndSession(makeJob({}));
    await act(async () => { await Promise.resolve(); });

    const box = cleanupBox();
    expect(box, 'the cleanup checkbox should be offered').toBeTruthy();
    expect(box!.checked, 'unchecked by default').toBe(false);
    expect(document.body.textContent).toContain('ticket-abc has commits not in the base branch');

    await act(async () => {
      confirmBtn().dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(endJob).toHaveBeenCalledWith('job-a', { cleanupWorktree: false, discardWork: false });
  });

  it('asks the server to discard the work when that box is ticked', async () => {
    worktreeCleanupVerdict.mockResolvedValue({ safe: false, reason: 'unmerged', branch: 'ticket-abc', discardable: true });
    endJob.mockResolvedValue({ worktree: { deleted: true, reason: 'unmerged', branch: 'ticket-abc' } });
    openEndSession(makeJob({}));
    await act(async () => { await Promise.resolve(); });

    act(() => { cleanupBox()!.click(); });
    await act(async () => {
      confirmBtn().dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(endJob).toHaveBeenCalledWith('job-a', { cleanupWorktree: true, discardWork: true });
  });

  it('does not ask about a job with no worktree', async () => {
    openEndSession(makeJob({ gitWorktreePath: null, gitBranch: null }));
    await act(async () => { await Promise.resolve(); });

    expect(worktreeCleanupVerdict).not.toHaveBeenCalled();
    expect(cleanupBox()).toBeFalsy();
  });

  it('offers nothing when the verdict cannot be fetched', async () => {
    // A failed probe must not be read as permission to delete.
    worktreeCleanupVerdict.mockRejectedValue(new Error('offline'));
    openEndSession(makeJob({}));
    await act(async () => { await Promise.resolve(); });

    expect(cleanupBox()).toBeFalsy();
  });

  // ── The server may decline what the dialog offered ────────────────────────
  // The verdict was "safe" when the dialog opened; by confirm time a file had
  // appeared, so the unforced removal was refused. The user ticked a box that
  // did not happen — silently closing would be a lie.
  it('tells the user when the ticked cleanup was declined, then still finishes ending the session', async () => {
    const deleteJob = vi.fn().mockResolvedValue(undefined);
    endJob.mockResolvedValue({ worktree: { deleted: false, reason: 'uncommitted', branch: 'ticket-abc' } });
    useJobStore.setState({ endJob, deleteJob } as any);
    openEndSession(makeJob({}));
    await act(async () => { await Promise.resolve(); });

    await act(async () => {
      confirmBtn().dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(endJob).toHaveBeenCalledWith('job-a', { cleanupWorktree: true, discardWork: false });
    const notice = document.body.querySelector('[data-testid="cleanup-notice"]');
    expect(notice, 'a notice should explain the worktree was kept').toBeTruthy();
    expect(notice!.textContent).toMatch(/kept/i);
    expect(notice!.textContent).toMatch(/uncommitted/i);
    // Ending the session is still what the user asked for — and only that:
    // the job itself is kept for its task to continue.
    act(() => { vi.advanceTimersByTime(600); });
    expect(deleteJob).not.toHaveBeenCalled();
  });

  it('shows no notice when the cleanup went through', async () => {
    endJob.mockResolvedValue({ worktree: { deleted: true, reason: 'merged', branch: 'ticket-abc' } });
    openEndSession(makeJob({}));
    await act(async () => { await Promise.resolve(); });

    await act(async () => {
      confirmBtn().dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.body.querySelector('[data-testid="cleanup-notice"]')).toBeFalsy();
  });

  it('ends an ordinary session (no cleanup offered) with no notice and closes the menu', async () => {
    // The common path. The store resolves `{ worktree: null }` here — which must
    // never be mistaken for a failed request.
    worktreeCleanupVerdict.mockResolvedValue({ safe: false, reason: 'unmerged', branch: 'ticket-abc' });
    endJob.mockResolvedValue({ worktree: null });
    openEndSession(makeJob({}));
    await act(async () => { await Promise.resolve(); });

    await act(async () => {
      confirmBtn().dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(document.body.querySelector('[data-testid="cleanup-notice"]')).toBeFalsy();
  });


  it('does not claim the session ended when the close request itself failed', async () => {
    // endJob resolves null on a failed request (409 from a concurrent close,
    // network, 503). Nothing happened — the worktree wasn't "kept", the session
    // didn't end. Saying "Session ended" would be a lie.
    const deleteJob = vi.fn().mockResolvedValue(undefined);
    endJob.mockResolvedValue(null);
    useJobStore.setState({ endJob, deleteJob } as any);
    openEndSession(makeJob({}));
    await act(async () => { await Promise.resolve(); });

    await act(async () => {
      confirmBtn().dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const notice = document.body.querySelector('[data-testid="cleanup-notice"]');
    expect(notice, 'the failure must be surfaced').toBeTruthy();
    expect(notice!.textContent).not.toMatch(/kept/i);
    expect(document.body.textContent).not.toMatch(/Session ended/);
    expect(document.body.textContent).toMatch(/could not be ended|couldn.t be ended/i);
    act(() => { vi.advanceTimersByTime(600); });
    expect(deleteJob, 'a failed close must not be followed by a delete').not.toHaveBeenCalled();
  });


  // ── The offer must be KNOWN before the user can confirm ───────────────────
  // A checkbox landing after the dialog is a layout shift; worse, Confirm was
  // live before the choice existed, so a fast click ended the session without
  // the user ever seeing the option. The dialog now reserves the slot and holds
  // Confirm until the server has answered — or until it clearly won't.
  describe('while the verdict is pending', () => {
    const pendingLine = () => document.body.querySelector('[data-testid="cleanup-pending"]');
    const reasonLine = () => document.body.querySelector('[data-testid="cleanup-kept"]');

    it('disables Confirm and shows a placeholder until the server answers', async () => {
      let resolveVerdict!: (v: unknown) => void;
      worktreeCleanupVerdict.mockReturnValue(new Promise((r) => { resolveVerdict = r; }));
      openEndSession(makeJob({}));
      await act(async () => { await Promise.resolve(); });

      expect(pendingLine(), 'a placeholder should hold the slot').toBeTruthy();
      expect(confirmBtn().disabled, 'Confirm must wait for the verdict').toBe(true);
      expect(cleanupBox()).toBeFalsy();

      await act(async () => { resolveVerdict({ safe: true, reason: 'merged', branch: 'ticket-abc' }); await Promise.resolve(); });

      expect(pendingLine()).toBeFalsy();
      expect(cleanupBox()).toBeTruthy();
      expect(confirmBtn().disabled).toBe(false);
    });

    it('fills the slot with why the worktree stays when the verdict is unsafe, then enables Confirm', async () => {
      worktreeCleanupVerdict.mockResolvedValue({ safe: false, reason: 'unmerged', branch: 'ticket-abc' });
      openEndSession(makeJob({}));
      await act(async () => { await Promise.resolve(); });

      expect(cleanupBox()).toBeFalsy();
      expect(reasonLine(), 'the slot explains itself instead of collapsing').toBeTruthy();
      expect(reasonLine()!.textContent).toMatch(/kept/i);
      expect(confirmBtn().disabled).toBe(false);
    });

    it('enables Confirm when the probe fails', async () => {
      worktreeCleanupVerdict.mockRejectedValue(new Error('offline'));
      openEndSession(makeJob({}));
      await act(async () => { await Promise.resolve(); });

      expect(pendingLine()).toBeFalsy();
      expect(confirmBtn().disabled).toBe(false);
    });

    it('gives up on a probe that never answers, rather than locking the dialog', async () => {
      worktreeCleanupVerdict.mockReturnValue(new Promise(() => {}));
      openEndSession(makeJob({}));
      await act(async () => { await Promise.resolve(); });
      expect(confirmBtn().disabled).toBe(true);

      await act(async () => { vi.advanceTimersByTime(10_500); await Promise.resolve(); });

      expect(confirmBtn().disabled, 'a slow git status must not hold End Session hostage').toBe(false);
      expect(cleanupBox(), 'and silence is never permission').toBeFalsy();
    });

    // A probe that ran out of time, or never reached the workspace, has no
    // verdict at all. Saying the worktree "couldn't be confirmed as safe" read
    // as a judgement about the worktree, for one git had already called merged.
    it('says the check took too long, not that the worktree is unsafe, when the probe times out', async () => {
      worktreeCleanupVerdict.mockReturnValue(new Promise(() => {}));
      openEndSession(makeJob({}));
      await act(async () => { await Promise.resolve(); });
      await act(async () => { vi.advanceTimersByTime(10_500); await Promise.resolve(); });

      expect(reasonLine()!.textContent).toMatch(/took too long/i);
    });

    it('says the workspace could not be asked when the probe fails', async () => {
      worktreeCleanupVerdict.mockResolvedValue(null);
      openEndSession(makeJob({}));
      await act(async () => { await Promise.resolve(); });

      expect(reasonLine()!.textContent).toMatch(/couldn't be asked/i);
    });

    it("names git's own reason when it can't tell whether the branch landed", async () => {
      worktreeCleanupVerdict.mockResolvedValue({ safe: false, reason: 'unknown', branch: 'ticket-abc' });
      openEndSession(makeJob({}));
      await act(async () => { await Promise.resolve(); });

      expect(reasonLine()!.textContent).toMatch(/git couldn't tell/i);
    });

    it('never holds Confirm for a job that has no worktree', async () => {
      openEndSession(makeJob({ gitWorktreePath: null, gitBranch: null }));
      await act(async () => { await Promise.resolve(); });

      expect(pendingLine()).toBeFalsy();
      expect(confirmBtn().disabled).toBe(false);
    });
  });

});

// The checkbox used to appear on End session only. A job that had already
// finished (or was ended without the cleanup) offered a bare "Delete this
// session?", so its merged worktree stayed on disk with nothing left in the app
// pointing at it. Delete now asks the same guard.
describe('Delete — worktree cleanup offer', () => {
  let container: HTMLDivElement;
  let root: Root;
  let deleteJob: ReturnType<typeof vi.fn>;
  let worktreeCleanupVerdict: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    useConnectionStore.setState({ serverId: WS_ID, isOwner: true, isLocalDev: false, myPermissions: null });
    useAuthStore.setState({ user: { id: 'u-1', name: 'Me' } as any });
    deleteJob = vi.fn().mockResolvedValue({ worktree: null });
    useJobStore.setState({ jobs: new Map(), selectedJobId: null, quickTaskProjectId: null, endJob: vi.fn(), deleteJob } as any);
    worktreeCleanupVerdict = vi.fn().mockResolvedValue({ safe: true, reason: 'merged', branch: 'ticket-abc' });
    (window as any).server = { jobs: { worktreeCleanupVerdict } };
    useJobNoticeStore.setState({ notices: [] });
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    document.body.removeChild(container);
    delete (window as any).server;
  });

  function openDelete(job: Job) {
    useJobStore.setState({ jobs: new Map([[job.id, job]]) });
    act(() => { root.render(<><JobsSidebar projectId={PROJECT_ID} onSelectJob={vi.fn()} /><JobNoticeHost /></>); });
    const row = Array.from(container.querySelectorAll('a')).find((a) => a.textContent?.includes(job.name));
    act(() => {
      row!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    });
    const del = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Delete');
    expect(del, 'a finished job offers Delete').toBeTruthy();
    act(() => { del!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  }

  const cleanupBox = () => document.body.querySelector('input[type="checkbox"][data-testid="cleanup-worktree"]') as HTMLInputElement | null;
  const confirmBtn = () => Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.trim() === 'Confirm') as HTMLButtonElement;

  it('offers the checkbox for a finished worktree job, and deletes with cleanup when confirmed', async () => {
    openDelete(makeJob({ status: 'completed' }));
    await act(async () => { await Promise.resolve(); });

    expect(worktreeCleanupVerdict).toHaveBeenCalledWith('job-a');
    expect(cleanupBox(), 'Delete must offer the same cleanup as End session').toBeTruthy();
    expect(cleanupBox()!.checked).toBe(true);

    await act(async () => {
      confirmBtn().dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(deleteJob).toHaveBeenCalledWith('job-a', { cleanupWorktree: true, discardWork: false });
  });

  it('deletes without cleanup when the box is unticked', async () => {
    openDelete(makeJob({ status: 'completed' }));
    await act(async () => { await Promise.resolve(); });
    act(() => { cleanupBox()!.click(); });

    await act(async () => {
      confirmBtn().dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(deleteJob).toHaveBeenCalledWith('job-a', { cleanupWorktree: false, discardWork: false });
  });

  it('asks nothing for a job that has no worktree', async () => {
    openDelete(makeJob({ status: 'completed', gitWorktreePath: null, gitBranch: null }));
    await act(async () => { await Promise.resolve(); });

    expect(worktreeCleanupVerdict).not.toHaveBeenCalled();
    expect(cleanupBox()).toBeFalsy();
  });
});
