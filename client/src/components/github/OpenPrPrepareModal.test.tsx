// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import type { BranchWorkState } from '@runhq/server-protocol';
import { OpenPrPrepareModal } from './OpenPrPrepareModal';

const openPr = vi.fn();
beforeEach(() => {
  openPr.mockReset();
  (window as any).server = { jobs: { openPr } };
});
afterEach(cleanup);

const state = (classification: BranchWorkState['classification'], over: Partial<BranchWorkState> = {}): BranchWorkState => ({
  branch: 'ticket-abc', uncommittedFiles: classification === 'uncommitted' ? 3 : 0,
  aheadOfBase: classification === 'empty' ? 0 : 2, pushedUpToDate: false, classification, ...over,
});

function renderModal(workState: BranchWorkState | null, onOpened = vi.fn(), onClose = vi.fn()) {
  render(
    <OpenPrPrepareModal jobId="job_1" taskTitle="Add CSV export" workState={workState} onClose={onClose} onOpened={onOpened} />,
  );
  return { onOpened, onClose };
}

describe('OpenPrPrepareModal', () => {
  it('uncommitted → prefilled commit message + commits/pushes/opens on Proceed', async () => {
    openPr.mockResolvedValueOnce({ success: true, prNumber: 7 });
    const { onOpened } = renderModal(state('uncommitted'));

    const input = screen.getByPlaceholderText('Describe the work being committed') as HTMLInputElement;
    expect(input.value).toBe('WIP: Add CSV export');
    expect(screen.getByText(/3 uncommitted changes/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Commit, push & open PR/ }));
    await waitFor(() => expect(openPr).toHaveBeenCalledWith('job_1', { commitMessage: 'WIP: Add CSV export' }));
    await waitFor(() => expect(onOpened).toHaveBeenCalledWith({ success: true, prNumber: 7 }));
  });

  it('unpushed → confirms a push WITHOUT authorizing a commit', async () => {
    // The dialog hid the commit-message field, so the user consented to a push
    // and nothing else. It must not smuggle its unused default message to the
    // server — presence of a commit message is what AUTHORIZES committing the
    // working tree, and the tree can go dirty between this click and the server
    // reading it (the agent is often still running).
    openPr.mockResolvedValueOnce({ success: true, prNumber: 9 });
    renderModal(state('unpushed'));

    expect(screen.queryByPlaceholderText('Describe the work being committed')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Push & open PR/ }));
    await waitFor(() => expect(openPr).toHaveBeenCalledWith('job_1', {}));
  });

  it('explains an outdated workspace server instead of repeating "not pushed"', async () => {
    // An older workspace server treats a commit message as the confirmation
    // signal and doesn't understand `confirmed`, so it answers a push-only
    // confirmation with the same needs_push it sent for the first click. Echoing
    // its "hasn't been pushed yet" text would read as the button doing nothing;
    // say what's actually wrong and what to do about it.
    openPr.mockResolvedValueOnce({ success: false, code: 'needs_push', error: 'This branch has work that hasn’t been pushed yet.' });
    renderModal(state('unpushed'));

    fireEvent.click(screen.getByRole('button', { name: /Push & open PR/ }));
    await waitFor(() => expect(screen.getByText(/older version/i)).toBeTruthy());
    expect(screen.queryByText(/hasn’t been pushed yet/)).toBeNull();
  });

  it('empty → explains, offers no Proceed, never calls openPr', () => {
    renderModal(state('empty'));
    expect(screen.getByText(/no committed work on this branch yet/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /open PR/i })).toBeNull();
    expect(screen.getByRole('button', { name: 'Got it' })).toBeTruthy();
    expect(openPr).not.toHaveBeenCalled();
  });

  it('surfaces the server error and refreshes state when the attempt fails', async () => {
    openPr.mockResolvedValueOnce({ success: false, error: 'Permission denied (publickey)', workState: state('unpushed') });
    renderModal(state('uncommitted'));

    fireEvent.click(screen.getByRole('button', { name: /Commit, push & open PR/ }));
    await waitFor(() => expect(screen.getByText(/Permission denied/)).toBeTruthy());
  });

  it('blocks an empty commit message', () => {
    renderModal(state('uncommitted'));
    const input = screen.getByPlaceholderText('Describe the work being committed') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: /Commit, push & open PR/ }));
    expect(screen.getByText('Enter a commit message.')).toBeTruthy();
    expect(openPr).not.toHaveBeenCalled();
  });

  it('falls back to a generic WIP message when the task title is blank', () => {
    render(<OpenPrPrepareModal jobId="job_1" taskTitle="" workState={state('uncommitted')} onClose={vi.fn()} onOpened={vi.fn()} />);
    const input = screen.getByPlaceholderText('Describe the work being committed') as HTMLInputElement;
    expect(input.value).toBe('WIP: work in progress');
  });
});
