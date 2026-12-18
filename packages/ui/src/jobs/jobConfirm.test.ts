import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import { useJobStore } from '../stores/jobStore';
import { useTodoStore } from '../stores/todoStore';
import { i18nResources } from '../i18n/resources';
import {
  closeAfterStatusConfirm,
  deleteJobConfirm,
  deleteTaskConfirm,
  endSessionConfirm,
  jobConfirmText,
  cleanupTickedByDefault,
  runConfirmed,
  useJobNoticeStore,
  worktreeCleanupChoice,
  worktreeCleanupDetail,
  worktreeKeptNotice,
  type WorktreeCleanupState,
} from './jobConfirm';

/** A test double like the client's: echoes the key (or a fallback string). */
const echo = (key: string, fallback?: unknown) => (typeof fallback === 'string' ? fallback : key);

describe('jobConfirm', () => {
  let endJob: ReturnType<typeof vi.fn>;
  let updateTodo: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    endJob = vi.fn().mockResolvedValue({ worktree: null });
    updateTodo = vi.fn().mockResolvedValue(undefined);
    useJobStore.setState({ endJob, getJob: () => ({ id: 'j1', todoId: 't1' }) } as never);
    useTodoStore.setState({ updateTodo } as never);
    useJobNoticeStore.setState({ notices: [] });
  });
  afterEach(() => vi.restoreAllMocks());

  it('falls back to the English catalog when the translator has none', () => {
    expect(jobConfirmText(echo, 'closeAfterStatusTitle', { status: 'Done' })).toBe('Task marked Done');
    expect(endSessionConfirm('j1', echo).message).toBe('End thisSession? The agent will stop working and the job moves to the archive.');
  });

  it('speaks Korean through a real i18next with the shared catalogs', async () => {
    const i18n = i18next.createInstance();
    await i18n.init({ resources: i18nResources, lng: 'ko', fallbackLng: 'en', defaultNS: 'sidebar', interpolation: { escapeValue: false } });
    const confirm = endSessionConfirm('j1', i18n.t.bind(i18n));
    expect(confirm.title).toBe('세션 종료');
    expect(confirm.message).toContain('이 세션');
    expect(worktreeKeptNotice('uncommitted', i18n.t.bind(i18n))).toContain('커밋되지 않은');
  });

  it('Delete job (no agent run) speaks through a translator bound to another namespace', async () => {
    // TaskContextMenu hands over `useTranslation('sidebar')`'s t, as JobContextMenu
    // does: the keys are asked for as `jobConfirm:<key>`, so the bound namespace
    // does not matter.
    const i18n = i18next.createInstance();
    await i18n.init({ resources: i18nResources, lng: 'en', fallbackLng: 'en', interpolation: { escapeValue: false } });
    const en = deleteTaskConfirm('t1', i18n.getFixedT('en', 'sidebar'));
    expect(en.title).toBe('Delete job');
    expect(en.message).toBe('Delete this job? This cannot be undone.');
    expect(en.failureMessage).toBe('Something went wrong — the request failed.');
    const ko = deleteTaskConfirm('t1', i18n.getFixedT('ko', 'sidebar'));
    expect(ko.title).toBe('작업 삭제');
    expect(ko.message).toBe('이 작업을 삭제할까요? 되돌릴 수 없습니다.');
  });

  it('End session archives through endJob, then sets the chosen task status', async () => {
    const confirm = endSessionConfirm('j1', echo);
    await runConfirmed(confirm, 'done', 'keep');
    expect(endJob).toHaveBeenCalledWith('j1', { cleanupWorktree: false, discardWork: false });
    expect(updateTodo).toHaveBeenCalledWith('t1', { status: 'done' });
    expect(useJobNoticeStore.getState().notices).toEqual([]);
  });

  it('a failed close says so and sets no status', async () => {
    endJob.mockResolvedValue(null);
    await runConfirmed(endSessionConfirm('j1', echo), 'done', 'if_safe');
    expect(updateTodo).not.toHaveBeenCalled();
    expect(useJobNoticeStore.getState().notices[0].message).toMatch(/couldn't be ended/);
  });

  it('a ticked cleanup the server declined leaves a notice saying why', async () => {
    endJob.mockResolvedValue({ worktree: { deleted: false, reason: 'in_use', branch: 'b' } });
    await runConfirmed(endSessionConfirm('j1', echo), undefined, 'if_safe');
    expect(useJobNoticeStore.getState().notices[0]).toEqual({
      title: 'Session ended',
      message: 'The worktree was kept — another job is still working in it.',
    });
  });

  it('a failed delete queues the failure notice', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    useJobStore.setState({ deleteJob: vi.fn().mockResolvedValue(null) } as never);
    await runConfirmed(deleteJobConfirm('j1', echo), undefined, 'keep');
    expect(useJobNoticeStore.getState().notices[0]).toEqual({ title: 'deleteSession', message: 'Something went wrong — the request failed.' });
  });

  // Delete offers the same guarded cleanup as End session: a finished job is
  // where a worktree was left behind, and once it is deleted nothing in the
  // app points at the checkout any more.
  it('delete offers the worktree cleanup, but not the status split-button', () => {
    const confirm = deleteJobConfirm('j1', echo);
    expect(confirm).toMatchObject({ jobId: 'j1', offerWorktreeCleanup: true });
    expect(confirm.offerStatus).toBeFalsy();
    expect(endSessionConfirm('j1', echo).offerStatus).toBe(true);
  });

  it('delete passes the ticked cleanup to the server, with no notice when it went', async () => {
    const deleteJob = vi.fn().mockResolvedValue({ worktree: { deleted: true, reason: 'merged', branch: 'b' } });
    useJobStore.setState({ deleteJob } as never);
    await runConfirmed(deleteJobConfirm('j1', echo), undefined, 'if_safe');
    expect(deleteJob).toHaveBeenCalledWith('j1', { cleanupWorktree: true, discardWork: false });
    expect(useJobNoticeStore.getState().notices).toEqual([]);
  });

  it('a delete whose ticked cleanup the server declined says why the worktree stayed', async () => {
    useJobStore.setState({ deleteJob: vi.fn().mockResolvedValue({ worktree: { deleted: false, reason: 'uncommitted', branch: 'b' } }) } as never);
    await runConfirmed(deleteJobConfirm('j1', echo), undefined, 'if_safe');
    expect(useJobNoticeStore.getState().notices[0]).toEqual({
      title: 'Job deleted',
      message: 'The worktree was kept — it has uncommitted changes that would have been lost.',
    });
  });

  it('a delete that lost to another running delete says so, not that it failed', async () => {
    useJobStore.setState({ deleteJob: vi.fn().mockResolvedValue('busy') } as never);
    await runConfirmed(deleteJobConfirm('j1', echo), undefined, 'if_safe');
    expect(useJobNoticeStore.getState().notices[0]).toEqual({ title: 'deleteSession', message: 'This job is already being deleted.' });
  });

  it('an unticked delete leaves the worktree and says nothing', async () => {
    const deleteJob = vi.fn().mockResolvedValue({ worktree: null });
    useJobStore.setState({ deleteJob } as never);
    await runConfirmed(deleteJobConfirm('j1', echo), undefined, 'keep');
    expect(deleteJob).toHaveBeenCalledWith('j1', { cleanupWorktree: false, discardWork: false });
    expect(useJobNoticeStore.getState().notices).toEqual([]);
  });

  it('close-after-status ends the job', async () => {
    const confirm = closeAfterStatusConfirm('j1', 'Cancelled', echo);
    expect(confirm.title).toBe('Task marked Cancelled');
    await runConfirmed(confirm, undefined, 'keep');
    expect(endJob).toHaveBeenCalledWith('j1');
  });

  it('names each reason a worktree was kept, and a default', () => {
    expect(worktreeKeptNotice('timeout', echo)).toMatch(/took too long/);
    expect(worktreeKeptNotice(null, echo)).toMatch(/couldn't be confirmed as safe/);
  });
  // A change the user decided isn't worth keeping: the checkbox is still
  // offered, UNticked, and ticking it asks the server to discard the work.
  describe('discarding the job\'s own work', () => {
    const unmerged = { safe: false, reason: 'unmerged', branch: 'ticket-x', discardable: true } as const;
    const discardable: WorktreeCleanupState = { state: 'discardable', verdict: unmerged };
    const offered: WorktreeCleanupState = { state: 'offered', verdict: { safe: true, reason: 'merged', branch: 'ticket-x', discardable: false } };

    it('starts unticked when work would be lost, ticked when nothing would', () => {
      expect(cleanupTickedByDefault(discardable)).toBe(false);
      expect(cleanupTickedByDefault(offered)).toBe(true);
      expect(cleanupTickedByDefault({ state: 'kept', why: 'in_use' })).toBe(false);
    });

    it('maps the checkbox to what the server is asked', () => {
      expect(worktreeCleanupChoice(discardable, false)).toBe('keep');
      expect(worktreeCleanupChoice(discardable, true)).toBe('discard');
      expect(worktreeCleanupChoice(offered, true)).toBe('if_safe');
      expect(worktreeCleanupChoice({ state: 'kept', why: 'in_use' }, true)).toBe('keep');
      expect(worktreeCleanupChoice({ state: 'pending' }, true)).toBe('keep');
    });

    it('names what goes with the worktree', () => {
      expect(worktreeCleanupDetail(unmerged, echo)).toBe('ticket-x has commits not in the base branch');
      expect(worktreeCleanupDetail({ ...unmerged, reason: 'uncommitted' }, echo)).toBe('ticket-x has uncommitted changes');
    });

    it('delete and End session send discardWork when ticked', async () => {
      const deleteJob = vi.fn().mockResolvedValue({ worktree: { deleted: true, reason: 'unmerged', branch: 'ticket-x' } });
      useJobStore.setState({ deleteJob } as never);
      await runConfirmed(deleteJobConfirm('j1', echo), undefined, 'discard');
      expect(deleteJob).toHaveBeenCalledWith('j1', { cleanupWorktree: true, discardWork: true });

      endJob.mockResolvedValue({ worktree: { deleted: true, reason: 'unmerged', branch: 'ticket-x' } });
      await runConfirmed(endSessionConfirm('j1', echo), undefined, 'discard');
      expect(endJob).toHaveBeenCalledWith('j1', { cleanupWorktree: true, discardWork: true });
      expect(useJobNoticeStore.getState().notices).toEqual([]);
    });

    it('a discard the server still refused says why', async () => {
      useJobStore.setState({ deleteJob: vi.fn().mockResolvedValue({ worktree: { deleted: false, reason: 'unmerged', branch: 'ticket-x' } }) } as never);
      await runConfirmed(deleteJobConfirm('j1', echo), undefined, 'discard');
      expect(useJobNoticeStore.getState().notices[0].message).toMatch(/commits that are not in the base branch/);
    });
  });
});
