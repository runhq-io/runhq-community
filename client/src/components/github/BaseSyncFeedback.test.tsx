// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { BaseBranchSyncResult } from '@runhq/server-protocol';
import { BaseSyncChip, BaseSyncModal, baseSyncNote } from './BaseSyncFeedback';
import { useBaseBranchSyncStore, pendingAlertFor } from '../../stores/baseBranchSyncStore';

const dirtySync: BaseBranchSyncResult = { baseBranch: 'main', outcome: 'dirty' };
const modal = (sync: BaseBranchSyncResult, extra: Partial<React.ComponentProps<typeof BaseSyncModal>> = {}) =>
  render(<BaseSyncModal sync={sync} detail={baseSyncNote(sync)!} onClose={vi.fn()} {...extra} />);

beforeEach(() => useBaseBranchSyncStore.getState().clearAll());
afterEach(() => { cleanup(); useBaseBranchSyncStore.getState().clearAll(); });

describe('BaseSyncModal', () => {
  it('shows the manual instructions for a failing local sync', () => {
    modal(dirtySync);
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText(/wasn't updated/i)).toBeTruthy();
    expect(screen.getByText(/commit or stash them, then pull/i)).toBeTruthy();
  });

  it('offers the "Sync in a job" action only when one is passed', () => {
    modal(dirtySync, { onResolveInJob: vi.fn() });
    expect(screen.getByRole('button', { name: /sync in a job/i })).toBeTruthy();
  });

  it('names the job the work order goes to, and stays generic when there is none to name', () => {
    // A one-click action that starts work in a job the user can't see is a
    // surprise: the prompt went to a different job than the one the modal was
    // about. Where it lands is now on the modal.
    modal(dirtySync, { onResolveInJob: vi.fn(), targetJob: 'Pull the latest so we ship' });
    expect(screen.getByText(/The coder in “Pull the latest so we ship” can fetch, rebase, and push it/)).toBeTruthy();

    cleanup();
    modal(dirtySync, { onResolveInJob: vi.fn() });
    expect(screen.getByText(/start a job to fetch/i)).toBeTruthy();
  });

  it('a server without the capability gets NO sync action and CANNOT show the older-version lie', () => {
    // The caller withholds onResolveInJob when the connected server does not
    // advertise githubJobDispatch. The modal then has no action to dispatch into
    // a 404, so the false "older version" message can never be produced.
    modal(dirtySync);
    expect(screen.queryByRole('button', { name: /sync in a job/i })).toBeNull();
    expect(screen.queryByText(/older version/i)).toBeNull();
    expect(screen.queryByText(/start a job to fetch/i)).toBeNull();
  });

  it('does not blame your uncommitted changes when git itself failed', () => {
    modal({ baseBranch: 'main', outcome: 'merge_failed', error: 'external filter git-lfs smudge failed' });
    expect(screen.getByText(/git failed: external filter git-lfs smudge failed/i)).toBeTruthy();
    expect(screen.queryByText(/commit or stash/i)).toBeNull();
  });

  it('names the files whose uncommitted changes blocked the merge', () => {
    modal({ baseBranch: 'main', outcome: 'dirty', blockedPaths: ['dist/bundle.js'] });
    expect(screen.getByText(/the merge would overwrite your local dist\/bundle\.js/i)).toBeTruthy();
    expect(screen.getByText(/commit, stash, or move it, then pull/i)).toBeTruthy();
  });

  it('summarises a long blocking-file list instead of dumping every path', () => {
    modal({ baseBranch: 'main', outcome: 'dirty', blockedPaths: ['a.ts', 'b.ts', 'c.ts', 'd.ts'] });
    expect(screen.getByText(/a\.ts, b\.ts and 2 more/i)).toBeTruthy();
    expect(screen.getByText(/commit, stash, or move them, then pull/i)).toBeTruthy();
  });
});

describe('BaseSyncChip', () => {
  // The chip used to be view-local state in each header — gone on a tab
  // switch, a job switch, a reload — for a condition that had not gone
  // anywhere. It now reads the project's standing failure from the store.
  const failure = { projectId: 'p1', trigger: 'pr_merged' as const, sync: { ...dirtySync, blockedPaths: ['README.md'] } };

  it('renders nothing while the base is current', () => {
    render(<BaseSyncChip projectId="p1" scope="project" />);
    expect(screen.queryByText(/not updated/)).toBeNull();
  });

  it('shows the standing failure, even one that arrived on page load, and after "Got it"', () => {
    render(<BaseSyncChip projectId="p1" scope="project" />);
    act(() => useBaseBranchSyncStore.getState().apply(failure, { live: false }));
    expect(screen.getByText('Local main not updated')).toBeTruthy();

    act(() => useBaseBranchSyncStore.getState().apply(failure, { live: true }));
    act(() => useBaseBranchSyncStore.getState().dismiss('p1'));
    expect(screen.getByText('Local main not updated')).toBeTruthy();
  });

  it('clicking it raises the modal for the failure', () => {
    render(<BaseSyncChip projectId="p1" scope="project" />);
    act(() => useBaseBranchSyncStore.getState().apply(failure, { live: false }));
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1')).toBeNull();
    fireEvent.click(screen.getByText('Local main not updated'));
    expect(pendingAlertFor(useBaseBranchSyncStore.getState(), 'p1')?.sync.blockedPaths).toEqual(['README.md']);
  });

  it('goes away when the workspace reports the base current again', () => {
    render(<BaseSyncChip projectId="p1" scope="project" />);
    act(() => useBaseBranchSyncStore.getState().apply(failure, { live: true }));
    act(() => useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'push', sync: { baseBranch: 'main', outcome: 'fast_forwarded' } }));
    expect(screen.queryByText(/not updated/)).toBeNull();
  });

  it('is per project', () => {
    render(<BaseSyncChip projectId="p2" scope="project" />);
    act(() => useBaseBranchSyncStore.getState().apply(failure, { live: true }));
    expect(screen.queryByText(/not updated/)).toBeNull();
  });

  // Regression: a job that had not merged showed "Local main not updated" beside
  // its Merge button, reading as its own merge's outcome. The failure came from
  // a push straight to main (no job's), and the header drew the project's
  // standing failure whatever it stemmed from. A job / PR surface speaks only
  // for its own branch; the project-wide failure has its home on the Git tab.
  describe('on a surface about one branch', () => {
    it("shows the failure that stems from that branch's merge", () => {
      render(<BaseSyncChip projectId="p1" scope={{ branch: 'ticket-a' }} />);
      act(() => useBaseBranchSyncStore.getState().apply({ ...failure, branch: 'ticket-a' }, { live: true }));
      expect(screen.getByText('Local main not updated')).toBeTruthy();
    });

    it("does not show another job's failure", () => {
      render(<BaseSyncChip projectId="p1" scope={{ branch: 'ticket-b' }} />);
      act(() => useBaseBranchSyncStore.getState().apply({ ...failure, branch: 'ticket-a' }, { live: true }));
      expect(screen.queryByText(/not updated/)).toBeNull();
    });

    it('does not show a failure no job stems from (a push, the boot catch-up)', () => {
      render(<BaseSyncChip projectId="p1" scope={{ branch: 'ticket-b' }} />);
      act(() => useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'push', sync: dirtySync, branch: null }, { live: true }));
      expect(screen.queryByText(/not updated/)).toBeNull();
    });

    it('a job with no branch has no failure of its own', () => {
      render(<BaseSyncChip projectId="p1" scope={{ branch: null }} />);
      act(() => useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'push', sync: dirtySync, branch: null }, { live: true }));
      expect(screen.queryByText(/not updated/)).toBeNull();
    });

    it("shows a failure another job's merge left once this branch's merge runs into it, and leaves the owner as is", () => {
      // A's merge left local main stuck; B then merged into it. B's work is not
      // in local main either — but the fix still belongs to A.
      render(<>
        <BaseSyncChip projectId="p1" scope={{ branch: 'ticket-a' }} />
        <BaseSyncChip projectId="p1" scope={{ branch: 'ticket-b' }} />
      </>);
      act(() => useBaseBranchSyncStore.getState().apply({ ...failure, branch: 'ticket-a' }, { live: true }));
      expect(screen.getAllByText('Local main not updated')).toHaveLength(1);
      act(() => useBaseBranchSyncStore.getState().apply({ ...failure, branch: 'ticket-b' }, { live: true }));
      expect(screen.getAllByText('Local main not updated')).toHaveLength(2);
      expect(useBaseBranchSyncStore.getState().alerts.p1?.branch).toBe('ticket-a');
    });

    it('picks the failure up once it is attributed to the branch (its own merge hits the standing failure)', () => {
      render(<BaseSyncChip projectId="p1" scope={{ branch: 'ticket-b' }} />);
      act(() => useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'push', sync: dirtySync, branch: null }, { live: true }));
      expect(screen.queryByText(/not updated/)).toBeNull();
      act(() => useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'pr_merged', sync: dirtySync, branch: 'ticket-b' }, { live: true }));
      expect(screen.getByText('Local main not updated')).toBeTruthy();
    });
  });

  it('on the project surface, shows the standing failure whatever it stems from', () => {
    render(<BaseSyncChip projectId="p1" scope="project" />);
    act(() => useBaseBranchSyncStore.getState().apply({ projectId: 'p1', trigger: 'push', sync: dirtySync, branch: null }, { live: true }));
    expect(screen.getByText('Local main not updated')).toBeTruthy();
  });
});
