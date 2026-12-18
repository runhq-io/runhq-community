// @vitest-environment jsdom
/**
 * A base move the user never clicked for (a push to main, a PR merged on
 * github.com) that the workspace could NOT apply to its checkout must be
 * raised in the user's face — the preview is still showing old code and
 * nothing else on screen says why.
 */
import React from 'react';
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { act, cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';

const requestJson = vi.fn();
// The store moved to @runhq/ui and reads through ITS repoApi module.
vi.mock('../../../../packages/ui/src/git/repoApi', async (orig) => ({
  ...(await orig<object>()),
  requestJson: (...args: unknown[]) => requestJson(...args),
}));
const requestProjectBaseSync = vi.fn();
vi.mock('@runhq/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@runhq/ui')>()),
  requestProjectBaseSync: (...args: unknown[]) => requestProjectBaseSync(...args),
}));

const { BaseBranchSyncAlert } = await import('./BaseBranchSyncAlert');
const { useBaseBranchSyncStore } = await import('../../stores/baseBranchSyncStore');
const { useConnectionStore, useServerStatusStore, useJobStore, useTabStore } = await import('@runhq/ui');

beforeEach(() => {
  useBaseBranchSyncStore.getState().clearAll();
  requestJson.mockReset();
  requestJson.mockResolvedValue(null);
  requestProjectBaseSync.mockReset();
  useConnectionStore.setState({ connected: true });
  useServerStatusStore.setState({ features: { githubJobDispatch: true } });
  useJobStore.setState({ jobs: new Map(), selectedJobId: null } as never);
  useTabStore.setState({ layouts: {} } as never);
});

/** Put job `id` (on `gitBranch`) of project p1 on screen: selected, Jobs tab
 *  active. Like every job with a coder, it has a channel to drive. */
function lookAtJob(id: string, gitBranch: string, projectId = 'p1', name = id, channelId: string | null = `ch-${id}`) {
  const jobs = new Map(useJobStore.getState().jobs);
  jobs.set(id, { id, projectId, gitBranch, name, channelId } as never);
  useJobStore.setState({ jobs, selectedJobId: id } as never);
  useTabStore.getState().select(projectId, { kind: 'tab', tab: 'jobs' });
}
afterEach(() => { cleanup(); useBaseBranchSyncStore.getState().clearAll(); });

describe('BaseBranchSyncAlert', () => {
  it('raises the modal for a failed push-driven sync of THIS project, naming the files in the way', () => {
    render(<BaseBranchSyncAlert projectId="p1" serverId="s1" />);
    act(() => useBaseBranchSyncStore.getState().apply({
      projectId: 'p1', trigger: 'push',
      sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] },
    }));

    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText("main moved on GitHub — local main wasn't updated")).toBeTruthy();
    expect(screen.getByText(/would overwrite your local \.env/)).toBeTruthy();
  });

  it('uses the merge wording when a PR merged on github.com moved the base', () => {
    render(<BaseBranchSyncAlert projectId="p1" serverId="s1" />);
    act(() => useBaseBranchSyncStore.getState().apply({
      projectId: 'p1', trigger: 'pr_merged',
      sync: { baseBranch: 'main', outcome: 'diverged' },
    }));

    expect(screen.getByText("Merged on GitHub — local main wasn't updated")).toBeTruthy();
  });

  it('shows nothing for another project, or for a successful sync', () => {
    render(<BaseBranchSyncAlert projectId="p1" serverId="s1" />);
    act(() => useBaseBranchSyncStore.getState().apply({
      projectId: 'p2', trigger: 'push',
      sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] },
    }));
    expect(screen.queryByRole('dialog')).toBeNull();

    act(() => useBaseBranchSyncStore.getState().apply({
      projectId: 'p1', trigger: 'push', sync: { baseBranch: 'main', outcome: 'fast_forwarded' },
    }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('"Got it" dismisses it, and the checkout catching up later does not bring it back', () => {
    render(<BaseBranchSyncAlert projectId="p1" serverId="s1" />);
    act(() => useBaseBranchSyncStore.getState().apply({
      projectId: 'p1', trigger: 'push',
      sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] },
    }));
    fireEvent.click(screen.getByText('Got it'));
    expect(screen.queryByRole('dialog')).toBeNull();

    act(() => useBaseBranchSyncStore.getState().apply({
      projectId: 'p1', trigger: 'push', sync: { baseBranch: 'main', outcome: 'fast_forwarded' },
    }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('asks the workspace for the latest outcome when the project is opened — as a standing chip, NOT a modal — and again on reconnect', async () => {
    // A page load is not the moment the failure happened; popping the modal on
    // every load, for a condition that has stood for hours, is noise. The read
    // feeds the chip; the chip's click raises this modal.
    requestJson.mockResolvedValue({ projectId: 'p1', trigger: 'boot', sync: { baseBranch: 'main', outcome: 'diverged' } });
    render(<BaseBranchSyncAlert projectId="p1" serverId="s1" />);

    await waitFor(() => expect(requestJson).toHaveBeenCalledTimes(1));
    expect(useBaseBranchSyncStore.getState().alerts.p1?.trigger).toBe('boot');
    expect(screen.queryByRole('dialog')).toBeNull();

    act(() => useBaseBranchSyncStore.getState().raise('p1'));
    expect(screen.getByText("main moved on GitHub while this workspace was off — local main wasn't updated")).toBeTruthy();

    // Disconnect → reconnect: the checkout caught up meanwhile.
    requestJson.mockResolvedValue({ projectId: 'p1', trigger: 'push', sync: { baseBranch: 'main', outcome: 'fast_forwarded' } });
    act(() => useConnectionStore.setState({ connected: false }));
    act(() => useConnectionStore.setState({ connected: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(requestJson).toHaveBeenCalledTimes(2);
    expect(useBaseBranchSyncStore.getState().alerts.p1).toBeUndefined();
  });

  describe('a failure that stems from a job belongs to that job', () => {
    // The report: Merge pressed on job A; while it runs the user switches to
    // job B; the modal pops over B and "Sync in a job" writes A's work order
    // into B's coder. The failure is A's — it is shown at A, and its fix goes
    // to A, whichever job the user happens to be looking at when it lands.
    const sync = { baseBranch: 'main', outcome: 'dirty' as const, blockedPaths: ['README.md'] };

    it('is NOT raised over another job; switching to its own job shows it', () => {
      lookAtJob('jobA', 'ticket-a');
      lookAtJob('jobB', 'ticket-b');
      render(<BaseBranchSyncAlert projectId="p1" serverId="s1" onOpenJob={vi.fn()} />);
      act(() => useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'pr_merged', sync, branch: 'ticket-a' }));
      expect(screen.queryByRole('dialog')).toBeNull();

      act(() => useJobStore.getState().selectJob('jobA'));
      expect(screen.getByRole('dialog')).toBeTruthy();
      expect(screen.getByText("Merged on GitHub — local main wasn't updated")).toBeTruthy();

      // Leaving the job (another tab of the project) takes the modal with it.
      act(() => useTabStore.getState().select('p1', { kind: 'tab', tab: 'commits' }));
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('the push broadcast of the merge lands first, unattributed: the merge response still claims it for job A', () => {
      // GitHub's push webhook reaches the workspace before the merge's own HTTP
      // response returns. Both report the same refusal; the second arrival
      // knows which branch merged. That knowledge must not be thrown away.
      requestProjectBaseSync.mockResolvedValue({ jobId: 'jobA', channelId: 'chA', dispatched: true });
      lookAtJob('jobA', 'ticket-a');
      lookAtJob('jobB', 'ticket-b');
      render(<BaseBranchSyncAlert projectId="p1" serverId="s1" onOpenJob={vi.fn()} />);
      act(() => useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'push', sync }));
      act(() => useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'pr_merged', sync, branch: 'ticket-a' }));

      // Attributed now: not over job B …
      expect(screen.queryByRole('dialog')).toBeNull();
      // … but at job A, with the merge wording and the fix bound to A's branch.
      act(() => useJobStore.getState().selectJob('jobA'));
      expect(screen.getByText("Merged on GitHub — local main wasn't updated")).toBeTruthy();
      fireEvent.click(screen.getByText('Sync in a job'));
      expect(requestProjectBaseSync).toHaveBeenCalledWith('p1', 'main', 'dirty', 'ticket-a', 'jobA');
    });

    it('summoned by the chip over another job, the work order still goes to the job it stems from — and the modal says so', async () => {
      // Regression: while job A was merging, switching to job B showed A's
      // modal over B, and "Sync in a job" put the prompt into job B. The
      // chip is on every surface of the project, so the modal can be summoned
      // over B — but B is in the middle of its own work: writing A's work order
      // into B's coder hijacks it. The failure is A's; A's coder takes it, and
      // the modal names A so the target is never a guess.
      requestProjectBaseSync.mockResolvedValue({ jobId: 'jobA', channelId: 'chA', dispatched: true });
      const onOpenJob = vi.fn();
      lookAtJob('jobA', 'ticket-a', 'p1', 'Support login through SSO');
      lookAtJob('jobB', 'ticket-b', 'p1', 'Pull the latest so we ship');
      render(<BaseBranchSyncAlert projectId="p1" serverId="s1" onOpenJob={onOpenJob} />);
      act(() => useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'pr_merged', sync, branch: 'ticket-a' }));
      expect(screen.queryByRole('dialog')).toBeNull();

      act(() => useBaseBranchSyncStore.getState().raise('p1'));
      expect(screen.getByRole('dialog')).toBeTruthy();
      expect(screen.getByText(/Support login through SSO/)).toBeTruthy();
      expect(screen.queryByText(/Pull the latest so we ship/)).toBeNull();
      fireEvent.click(screen.getByText('Sync in a job'));
      expect(requestProjectBaseSync).toHaveBeenCalledWith('p1', 'main', 'dirty', 'ticket-a', 'jobA');
      await waitFor(() => expect(onOpenJob).toHaveBeenCalledWith('p1', 'jobA'));
    });

    it('replays the reported sequence: boot catch-up, A merges, B merges — nothing over B, and B is never handed the order', async () => {
      // As it happened on the reporter's workspace: local main was already stuck
      // after a reboot (a job-less boot failure, a chip on every job); merging A
      // made it worse (A's own files now in the way); B merged 3s later and
      // reported the SAME files. The user is on B throughout.
      requestProjectBaseSync.mockResolvedValue({ jobId: 'jobA', channelId: 'chA', dispatched: true });
      lookAtJob('jobA', 'ticket-a', 'p1', 'fix background voice notification issue');
      lookAtJob('jobB', 'ticket-b', 'p1', 'undo redo irreversible fix');
      render(<BaseBranchSyncAlert projectId="p1" serverId="s1" onOpenJob={vi.fn()} />);
      const boot = { baseBranch: 'main', outcome: 'dirty' as const, blockedPaths: ['apps/extension/static/options.html', 'apps/web/build.mjs'] };
      const afterA = { baseBranch: 'main', outcome: 'dirty' as const, blockedPaths: ['apps/extension/src/background.ts', ...boot.blockedPaths, 'packages/shared/src/settings.ts'] };
      act(() => useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'boot', sync: boot }, { live: false }));
      act(() => useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'pr_merged', sync: afterA, branch: 'ticket-a' }));
      act(() => useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'pr_merged', sync: afterA, branch: 'ticket-b' }));
      expect(screen.queryByRole('dialog')).toBeNull();

      // The chip on B's header is clicked.
      act(() => useBaseBranchSyncStore.getState().raise('p1'));
      expect(screen.getByText(/fix background voice notification issue/)).toBeTruthy();
      fireEvent.click(screen.getByText('Sync in a job'));
      expect(requestProjectBaseSync).toHaveBeenCalledWith('p1', 'main', 'dirty', 'ticket-a', 'jobA');
    });

    it('the job it stems from has no coder to drive: the order goes by ITS branch, never to the job on screen', () => {
      requestProjectBaseSync.mockResolvedValue({ needsAgent: true, todoId: 't1' });
      lookAtJob('jobA', 'ticket-a', 'p1', 'Support login through SSO', null);
      lookAtJob('jobB', 'ticket-b', 'p1', 'Pull the latest so we ship');
      render(<BaseBranchSyncAlert projectId="p1" serverId="s1" onOpenJob={vi.fn()} />);
      act(() => useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'pr_merged', sync, branch: 'ticket-a' }));
      act(() => useBaseBranchSyncStore.getState().raise('p1'));

      expect(screen.queryByText(/Pull the latest so we ship/)).toBeNull();
      fireEvent.click(screen.getByText('Sync in a job'));
      expect(requestProjectBaseSync).toHaveBeenCalledWith('p1', 'main', 'dirty', 'ticket-a', undefined);
    });

    it('the workspace finds the base already current: nothing was sent, and the warning closes — chip too — with no error', async () => {
      // Regression: the checkout was caught up (by a coder,
      // by hand) and the workspace announced it, but this browser missed that
      // frame. Its "Sync in a job" gets the workspace's fresh verdict instead.
      requestProjectBaseSync.mockResolvedValue({ alreadyCurrent: true });
      const onOpenJob = vi.fn();
      lookAtJob('jobA', 'ticket-a', 'p1', 'Support login through SSO');
      render(<BaseBranchSyncAlert projectId="p1" serverId="s1" onOpenJob={onOpenJob} />);
      act(() => useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'pr_merged', sync, branch: 'ticket-a' }));
      expect(screen.getByRole('dialog')).toBeTruthy();

      fireEvent.click(screen.getByText('Sync in a job'));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(useBaseBranchSyncStore.getState().alerts.p1).toBeUndefined();
      expect(screen.queryByText(/Couldn’t start a job/)).toBeNull();
      expect(onOpenJob).not.toHaveBeenCalled();
    });

    it('a late "already current" answer never clears a newer failure that arrived meanwhile', async () => {
      // Codex review: the answer is about the failure the request was sent for.
      let answer: (v: unknown) => void = () => {};
      requestProjectBaseSync.mockReturnValue(new Promise((r) => { answer = r; }));
      lookAtJob('jobA', 'ticket-a', 'p1', 'Support login through SSO');
      render(<BaseBranchSyncAlert projectId="p1" serverId="s1" onOpenJob={vi.fn()} />);
      act(() => useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'pr_merged', sync, branch: 'ticket-a' }));
      fireEvent.click(screen.getByText('Sync in a job'));

      const newer = { baseBranch: 'main', outcome: 'diverged' as const };
      act(() => useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'push', sync: newer }));
      await act(async () => { answer({ alreadyCurrent: true }); });

      expect(useBaseBranchSyncStore.getState().alerts.p1?.sync).toEqual(newer);
    });

    it('summoned where no job is on screen, it falls back to the job the failure stems from', async () => {
      // The chip also lives on the Git tab and the task panel, where there is no
      // job in view. Then the owning job — the merged branch's — is the target,
      // and it too is named in the modal.
      requestProjectBaseSync.mockResolvedValue({ jobId: 'jobA', channelId: 'chA', dispatched: true });
      const onOpenJob = vi.fn();
      lookAtJob('jobA', 'ticket-a', 'p1', 'Support login through SSO');
      render(<BaseBranchSyncAlert projectId="p1" serverId="s1" onOpenJob={onOpenJob} />);
      act(() => useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'pr_merged', sync, branch: 'ticket-a' }));
      act(() => useTabStore.getState().select('p1', { kind: 'tab', tab: 'commits' }));

      act(() => useBaseBranchSyncStore.getState().raise('p1'));
      expect(screen.getByText(/Support login through SSO/)).toBeTruthy();
      fireEvent.click(screen.getByText('Sync in a job'));
      expect(requestProjectBaseSync).toHaveBeenCalledWith('p1', 'main', 'dirty', 'ticket-a', 'jobA');
      await waitFor(() => expect(onOpenJob).toHaveBeenCalledWith('p1', 'jobA'));
    });

    it('a job on screen with no coder to drive is not claimed as the target', async () => {
      // The workspace passes over a job with no channel, so naming it here would
      // be the same lie in the other direction: the order would land elsewhere
      // while the modal said otherwise. The owning job takes it, and says so.
      requestProjectBaseSync.mockResolvedValue({ jobId: 'jobA', channelId: 'chA', dispatched: true });
      lookAtJob('jobA', 'ticket-a', 'p1', 'Support login through SSO');
      lookAtJob('jobB', 'ticket-b', 'p1', 'Pull the latest so we ship', null);
      render(<BaseBranchSyncAlert projectId="p1" serverId="s1" onOpenJob={vi.fn()} />);
      act(() => useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'pr_merged', sync, branch: 'ticket-a' }));
      act(() => useBaseBranchSyncStore.getState().raise('p1'));

      expect(screen.getByText(/Support login through SSO/)).toBeTruthy();
      expect(screen.queryByText(/Pull the latest so we ship/)).toBeNull();
      fireEvent.click(screen.getByText('Sync in a job'));
      expect(requestProjectBaseSync).toHaveBeenCalledWith('p1', 'main', 'dirty', 'ticket-a', 'jobA');
    });

    it('a move no job stems from (a push, the boot catch-up) is still raised wherever the user is', () => {
      lookAtJob('jobB', 'ticket-b');
      render(<BaseBranchSyncAlert projectId="p1" serverId="s1" />);
      act(() => useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'push', sync }));
      expect(screen.getByRole('dialog')).toBeTruthy();
    });
  });

  describe('"Sync in a job" — the same one-click fix the merge-click modal offers', () => {
    // The clicker's modal has always offered it; this one — what a TEAMMATE sees,
    // and what the clicker sees first because the broadcast beats the HTTP
    // response — showed only "Got it". Same failure, same fix, same button.
    const merged = {
      projectId: 'p1', trigger: 'pr_merged' as const, branch: 'ticket-7',
      sync: { baseBranch: 'main', outcome: 'dirty' as const, blockedPaths: ['README.md'] },
    };

    // The failure is ticket-7's job's, so it is shown at that job.
    beforeEach(() => lookAtJob('job7', 'ticket-7'));

    it('hands the fix to the merged branch\'s job and opens that job', async () => {
      requestProjectBaseSync.mockResolvedValue({ jobId: 'job9', channelId: 'ch9', dispatched: true });
      const onOpenJob = vi.fn();
      render(<BaseBranchSyncAlert projectId="p1" serverId="s1" onOpenJob={onOpenJob} />);
      act(() => useBaseBranchSyncStore.getState().apply(merged));

      fireEvent.click(screen.getByText('Sync in a job'));

      expect(requestProjectBaseSync).toHaveBeenCalledWith('p1', 'main', 'dirty', 'ticket-7', 'job7');
      await waitFor(() => expect(onOpenJob).toHaveBeenCalledWith('p1', 'job9'));
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('says so, and stays, when the job was reopened but its coder could not be started', async () => {
      requestProjectBaseSync.mockResolvedValue({ jobId: 'job9', channelId: 'ch9', dispatched: false });
      const onOpenJob = vi.fn();
      render(<BaseBranchSyncAlert projectId="p1" serverId="s1" onOpenJob={onOpenJob} />);
      act(() => useBaseBranchSyncStore.getState().apply(merged));

      fireEvent.click(screen.getByText('Sync in a job'));

      await waitFor(() => expect(screen.getByText(/couldn’t be started automatically/)).toBeTruthy());
      expect(screen.getByRole('dialog')).toBeTruthy();
      expect(onOpenJob).not.toHaveBeenCalled();
    });

    it('a push or the boot catch-up names no branch: the job ON SCREEN takes it', () => {
      // "main moved while this workspace was off" with only "Got it" — while the
      // user is looking at a job whose coder could do it — is the report this
      // closes. The selected job of THIS project is the target.
      requestProjectBaseSync.mockResolvedValue({ jobId: 'job3', channelId: 'ch3', dispatched: true });
      lookAtJob('job3', 'ticket-3');
      render(<BaseBranchSyncAlert projectId="p1" serverId="s1" onOpenJob={vi.fn()} />);
      act(() => useBaseBranchSyncStore.getState().apply({
        projectId: 'p1', trigger: 'boot', sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['README.md'] },
      }));

      fireEvent.click(screen.getByText('Sync in a job'));
      expect(requestProjectBaseSync).toHaveBeenCalledWith('p1', 'main', 'dirty', 'ticket-3', 'job3');
    });

    it('a job selected in ANOTHER project is not the target; the server picks one of this project\'s coders', () => {
      requestProjectBaseSync.mockResolvedValue({ jobId: 'job9', channelId: 'ch9', dispatched: true });
      lookAtJob('jobX', 'ticket-x', 'p2');
      render(<BaseBranchSyncAlert projectId="p1" serverId="s1" onOpenJob={vi.fn()} />);
      act(() => useBaseBranchSyncStore.getState().apply({
        projectId: 'p1', trigger: 'push', sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] },
      }));

      fireEvent.click(screen.getByText('Sync in a job'));
      expect(requestProjectBaseSync).toHaveBeenCalledWith('p1', 'main', 'dirty', undefined, undefined);
    });

    it('is not offered on a server that cannot dispatch a job', () => {
      useServerStatusStore.setState({ features: {} });
      render(<BaseBranchSyncAlert projectId="p1" serverId="s1" onOpenJob={vi.fn()} />);
      act(() => useBaseBranchSyncStore.getState().apply(merged));
      expect(screen.getByRole('dialog')).toBeTruthy();
      expect(screen.queryByText('Sync in a job')).toBeNull();
    });
  });
});
