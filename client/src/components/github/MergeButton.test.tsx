// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { MergeButton, MergeErrorChip, MergeStatusHint, mergeErrorIsConflict, DRAFT_PR_MERGE_DISABLED_REASON } from './MergeButton';

afterEach(cleanup);

describe('DRAFT_PR_MERGE_DISABLED_REASON', () => {
  it('explains the draft honestly without sending the user on a status-flip riddle', () => {
    // The old copy ("Change its task status to Done to take it out of draft")
    // read as a dead-end instruction. The new copy states WHY it's a draft and
    // that it clears automatically — the action lives in the "Mark ready" button.
    expect(DRAFT_PR_MERGE_DISABLED_REASON).toMatch(/draft because its coding task isn’t marked done/i);
    expect(DRAFT_PR_MERGE_DISABLED_REASON).toMatch(/automatically/i);
    expect(DRAFT_PR_MERGE_DISABLED_REASON).not.toMatch(/change its task status/i);
  });
});

describe('MergeButton draft state', () => {
  it('renders a one-click "Mark ready" action when a draft can be un-drafted', () => {
    const onMarkReady = vi.fn();
    render(
      <MergeButton busy={false} disabled disabledReason={DRAFT_PR_MERGE_DISABLED_REASON} onMerge={vi.fn()} onMarkReady={onMarkReady} />,
    );
    // The Merge control itself stays locked...
    expect((screen.getByRole('button', { name: /^Merge$/ }) as HTMLButtonElement).disabled).toBe(true);
    // ...but the adjacent action is live and wired.
    fireEvent.click(screen.getByRole('button', { name: /Mark ready/i }));
    expect(onMarkReady).toHaveBeenCalledTimes(1);
  });

  it('omits the "Mark ready" action when the caller has no way to un-draft (no onMarkReady)', () => {
    render(<MergeButton busy={false} disabled disabledReason={DRAFT_PR_MERGE_DISABLED_REASON} onMerge={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /Mark ready/i })).toBeNull();
  });

  it('shows a spinner and blocks re-clicks while the un-draft is in flight', () => {
    const onMarkReady = vi.fn();
    render(
      <MergeButton busy={false} disabled disabledReason={DRAFT_PR_MERGE_DISABLED_REASON} onMerge={vi.fn()} onMarkReady={onMarkReady} markReadyBusy />,
    );
    const btn = screen.getByRole('button', { name: /Marking…/i }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.click(btn);
    expect(onMarkReady).not.toHaveBeenCalled();
  });

  it('does not render the "Mark ready" action on an enabled (non-draft) button', () => {
    render(<MergeButton busy={false} onMerge={vi.fn()} onMarkReady={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /Mark ready/i })).toBeNull();
  });
});

describe('MergeButton busy state', () => {
  it('names the in-flight merge instead of spinning under an unchanged "Merge" label', () => {
    // A spinner beside a label that still says "Merge" reads as a stuck button —
    // the reported symptom. The merge takes seconds to tens of seconds, so the
    // state has to be spelled out.
    render(<MergeButton busy onMerge={vi.fn()} />);
    expect(screen.queryByRole('button', { name: /^Merge$/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Merging…/ })).toBeTruthy();
  });

  it('blocks both halves of the split button while a merge is in flight', () => {
    const onMerge = vi.fn();
    render(<MergeButton busy onMerge={onMerge} />);
    const merge = screen.getByRole('button', { name: /Merging…/ }) as HTMLButtonElement;
    const chevron = screen.getByRole('button', { name: 'Choose merge method' }) as HTMLButtonElement;
    expect(merge.disabled).toBe(true);
    expect(chevron.disabled).toBe(true);
    fireEvent.click(merge);
    fireEvent.click(chevron);
    expect(onMerge).not.toHaveBeenCalled();
  });

  it('exposes the in-flight state to assistive tech, not just visually', () => {
    // The busy state deliberately isn't dimmed (a faded button reads as blocked,
    // which is the bug being fixed), so the "you can't press this right now, work
    // is happening" signal has to be carried by state and text instead of looks.
    render(<MergeButton busy onMerge={vi.fn()} />);
    const merge = screen.getByRole('button', { name: /Merging…/ });
    expect(merge.getAttribute('aria-busy')).toBe('true');
    expect((merge as HTMLButtonElement).disabled).toBe(true);
    // …and the start of the merge is announced rather than only implied.
    const status = screen.getByRole('status');
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.textContent).toMatch(/Merging this pull request/);
  });

  it('carries no busy state — and makes no announcement — when idle', () => {
    render(<MergeButton busy={false} onMerge={vi.fn()} />);
    expect(screen.getByRole('button', { name: /^Merge$/ }).getAttribute('aria-busy')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('does not claim to be busy when it is merely locked as a draft', () => {
    // `aria-busy` on a draft PR would tell an AT user to wait for work that is
    // not happening; the draft is blocked, not in progress.
    render(<MergeButton busy={false} disabled disabledReason={DRAFT_PR_MERGE_DISABLED_REASON} onMerge={vi.fn()} />);
    expect(screen.getByRole('button', { name: /^Merge$/ }).getAttribute('aria-busy')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('');
  });

  it('stays green while busy — the muted/locked treatment is for draft PRs only', () => {
    // `busy` is "working", `disabled` is "you can't"; conflating them would make a
    // running merge look blocked.
    const { container } = render(<MergeButton busy onMerge={vi.fn()} />);
    expect(container.querySelector('.bg-green-700')).toBeTruthy();
    expect(container.querySelector('.bg-slate-700')).toBeNull();
  });
});

describe('MergeButton attribution', () => {
  it('names who is merging when the merge is not ours', () => {
    // A disabled button with no explanation reads as broken. Naming the holder
    // turns "why can't I press this" into "Sam has it".
    render(<MergeButton busy busyLabel="Sam is merging…" onMerge={vi.fn()} />);
    const btn = screen.getByRole('button', { name: /Sam is merging…/ }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute('aria-busy')).toBe('true');
    expect(screen.getByRole('status').textContent).toMatch(/Sam is merging/);
  });

  it('falls back to the plain busy label when no attribution is given', () => {
    render(<MergeButton busy onMerge={vi.fn()} />);
    expect(screen.getByRole('button', { name: /^Merging…$/ })).toBeTruthy();
  });

  it('ignores a busyLabel when it is not busy', () => {
    render(<MergeButton busy={false} busyLabel="Sam is merging…" onMerge={vi.fn()} />);
    expect(screen.getByRole('button', { name: /^Merge$/ })).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('');
  });
});

describe('mergeErrorIsConflict', () => {
  it('matches GitHub’s conflict verdict and our humanized copy', () => {
    expect(mergeErrorIsConflict('Pull Request has merge conflicts')).toBe(true);
    expect(mergeErrorIsConflict('GitHub won’t merge this PR as-is — it has merge conflicts, is missing required approvals.')).toBe(true);
    expect(mergeErrorIsConflict('This branch is conflicting with main')).toBe(true);
  });
  it('does not match check/approval failures or our own dispatch errors', () => {
    expect(mergeErrorIsConflict('Required status check "ci" is expected.')).toBe(false);
    expect(mergeErrorIsConflict('Couldn’t start a conflict-resolution job.')).toBe(false);
    expect(mergeErrorIsConflict(null)).toBe(false);
    expect(mergeErrorIsConflict('')).toBe(false);
  });
});

describe('MergeErrorChip', () => {
  it('reveals the real reason, a PR link, and a resolve action on click', () => {
    const onResolveConflicts = vi.fn();
    render(
      <MergeErrorChip
        message="GitHub won’t merge this PR as-is — it has merge conflicts."
        prUrl="https://github.com/o/r/pull/60"
        onResolveConflicts={onResolveConflicts}
      />,
    );
    // Collapsed to a chip until clicked.
    fireEvent.click(screen.getByTitle(/Merge failed/i));

    expect(screen.getByText(/merge conflicts/i)).toBeTruthy();
    const link = screen.getByRole('link', { name: /View pull request on GitHub/i }) as HTMLAnchorElement;
    expect(link.href).toBe('https://github.com/o/r/pull/60');

    fireEvent.click(screen.getByRole('button', { name: /Resolve conflicts in a job/i }));
    expect(onResolveConflicts).toHaveBeenCalledTimes(1);
  });

  it('omits the resolve action when the failure is not a conflict', () => {
    render(
      <MergeErrorChip
        message={'Required status check "ci" is expected.'}
        prUrl="https://github.com/o/r/pull/60"
      />,
    );
    fireEvent.click(screen.getByTitle(/Merge failed/i));
    expect(screen.queryByRole('button', { name: /Resolve conflicts/i })).toBeNull();
    // …but still links to the PR so the user can see GitHub's detail.
    expect(screen.getByRole('link', { name: /View pull request on GitHub/i })).toBeTruthy();
  });

  it('does not tell the user to fix the branch when GitHub failed the merge itself', () => {
    render(
      <MergeErrorChip
        message="We couldn’t confirm the merge with GitHub. The pull request still reads as open; check it before merging again."
        prUrl="https://github.com/o/r/pull/60"
        unconfirmed
      />,
    );
    fireEvent.click(screen.getByTitle(/Merge failed/i));
    expect(screen.getByText('GitHub didn’t finish the merge')).toBeTruthy();
    expect(screen.queryByText(/conflicts or required checks/i)).toBeNull();
    expect(screen.getByText(/Nothing to fix in the branch/i)).toBeTruthy();
  });

  it('does not fire the resolve action while a job is already starting', () => {
    const onResolveConflicts = vi.fn();
    render(
      <MergeErrorChip message="conflicts" onResolveConflicts={onResolveConflicts} resolving />,
    );
    fireEvent.click(screen.getByTitle(/Merge failed/i));
    const btn = screen.getByRole('button', { name: /Starting job/i }) as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    fireEvent.click(btn);
    expect(onResolveConflicts).not.toHaveBeenCalled();
  });
});

describe('MergeStatusHint', () => {
  it('collapses to a chip until clicked, then reveals the readiness checklist', () => {
    render(<MergeStatusHint githubLinked ahead={0} taskDone={false} />);
    // No checklist until opened.
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByTitle(/Not mergeable yet/i));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toBeTruthy();
    expect(screen.getByText(/GitHub repository linked/i)).toBeTruthy();
    expect(screen.getByText(/Branch pushed/i)).toBeTruthy();
    expect(screen.getByText(/Task marked Done/i)).toBeTruthy();
  });

  it('explains that nothing has been pushed yet when the branch has no commits', () => {
    render(<MergeStatusHint githubLinked ahead={0} taskDone={false} />);
    fireEvent.click(screen.getByTitle(/Not mergeable yet/i));
    expect(screen.getByText(/0 commits so far/i)).toBeTruthy();
    expect(screen.getByText(/hasn’t pushed any commits yet|hasn't pushed any commits yet/i)).toBeTruthy();
  });

  it('points an unlinked project at Project Settings', () => {
    render(<MergeStatusHint githubLinked={false} ahead={0} taskDone={false} />);
    fireEvent.click(screen.getByTitle(/Not mergeable yet/i));
    expect(screen.getByText(/Link a GitHub repository in Project Settings/i)).toBeTruthy();
  });

  it('once pushed, explains the draft PR un-drafts on done (auto or by hand)', () => {
    render(<MergeStatusHint githubLinked ahead={3} taskDone={false} />);
    fireEvent.click(screen.getByTitle(/Not mergeable yet/i));
    expect(screen.getByText(/un-drafts automatically when the coder marks the task done/i)).toBeTruthy();
  });
});
