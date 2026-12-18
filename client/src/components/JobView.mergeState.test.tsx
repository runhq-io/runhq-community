// @vitest-environment jsdom
/**
 * The job header's Merge button must be honest about whether it is processing.
 *
 * Regression: the button looked stuck, and switching to another job and back
 * reset it to its idle Merge state — then the PR flipped to a purple "merged" a while later. Root cause: the in-flight flag and
 * the failure message were `useState` inside `JobView`, which is REUSED (not
 * remounted) across job switches and explicitly reset both on `job.id` change.
 * So a merge that was still running lost its spinner, the button re-enabled, and
 * a second click could fire a merge GitHub could only refuse.
 *
 * The state now lives in `prMergeStore`, keyed by the pull request, so it
 * outlives the view. These tests drive `JobHeaderActions` through exactly that
 * job-switch sequence with a merge left in flight.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Job, Todo, ProjectGithubLink } from '@runhq/server-protocol';
import { useConnectionStore } from '@runhq/ui';
import { JobHeaderActions } from './JobView';
import { usePrMergeStore } from '../stores/prMergeStore';
import { useAuthStore } from '@runhq/ui';

const link = { id: 'lnk_1', repoFullName: 'acme/app' } as unknown as ProjectGithubLink;

// One controllable merge request. `settle` resolves/rejects whichever call is
// outstanding, so a test can hold a merge "in flight" across job switches.
let settle: { resolve: (v: unknown) => void; reject: (e: unknown) => void } | null = null;
const mergePullRequest = vi.fn(
  () => new Promise((resolve, reject) => { settle = { resolve, reject }; }),
);
const probeConflicts = vi.fn();

vi.mock('../hooks/useProjectGithub', () => ({
  useProjectGithub: () => ({
    link,
    loading: false,
    fetchPrAudits: vi.fn(),
    mergePullRequest,
    requestConflictResolution: vi.fn(),
    requestBaseSync: vi.fn(),
    requestAuditFix: vi.fn(),
  }),
}));

// Each branch has its own open PR, so a merge failure recorded for one job's PR
// can be checked NOT to bleed onto the other job's.
const PR_BY_BRANCH: Record<string, number> = { 'feature/x': 40, 'feature/y': 41 };
vi.mock('../hooks/useLiveBranchPr', () => ({
  useLiveBranchPr: ({ gitBranch }: { gitBranch: string | null }) => ({
    pr: {
      number: PR_BY_BRANCH[gitBranch ?? ''] ?? 0,
      state: 'open',
      isDraft: false,
      baseRef: 'master',
      headRef: gitBranch,
      url: `https://github.com/acme/app/pull/${PR_BY_BRANCH[gitBranch ?? ''] ?? 0}`,
    },
    markMerged: vi.fn(),
    mergedIntoBase: false,
    mergedIntoBaseAt: null,
    conflictsWithBase: false,
    ahead: 2,
    statusLoading: false,
    mergeControlsReady: true,
    refresh: vi.fn(),
    probeConflicts,
  }),
}));
vi.mock('../hooks/usePrAudit', () => ({ usePrAudit: () => ({ audit: null, refresh: vi.fn() }) }));
vi.mock('../pages/useServerHomeNav', () => ({ useServerHomeNav: () => undefined }));

const jobA = { id: 'job_a', projectId: 'proj_1', gitBranch: 'feature/x' } as unknown as Job;
const jobB = { id: 'job_b', projectId: 'proj_1', gitBranch: 'feature/y' } as unknown as Job;
const todo = { id: 'todo_1', title: 'A', channelId: 'chan_1', status: 'in_progress' } as unknown as Todo;

// Matches "Merge", "Merging…", and the attributed "<name> is merging…".
const mergeBtn = () => screen.getAllByRole('button')
  .find((b) => /^(Merge|Merging…|.+ is merging…)$/.test(b.textContent?.trim() ?? '')) as HTMLButtonElement;

const view = (job: Job) => <MemoryRouter><JobHeaderActions job={job} todo={todo} /></MemoryRouter>;

beforeEach(() => {
  settle = null;
  mergePullRequest.mockClear();
  probeConflicts.mockClear();
  usePrMergeStore.setState({ merges: new Map() });
  useConnectionStore.setState({ serverId: 'srv_1' } as never);
});
afterEach(() => cleanup());

describe('a merge somebody else started', () => {
  const refPr40 = { serverId: 'srv_1', projectId: 'proj_1', prNumber: 40 };

  it('shows it as busy and names who has it, without us ever clicking', () => {
    useAuthStore.setState({ user: { id: 'me' } } as never);
    usePrMergeStore.getState().applyServerState(refPr40, { userId: 'someone_else', userName: 'Alex', startedAt: 1 });
    render(view(jobA));
    expect(mergeBtn().disabled).toBe(true);
    expect(mergeBtn().textContent).toContain('Alex is merging…');
  });

  it('shows OUR own merge as a plain "Merging…", not as somebody else’s', () => {
    useAuthStore.setState({ user: { id: 'me' } } as never);
    usePrMergeStore.getState().applyServerState(refPr40, { userId: 'me', userName: 'Me', startedAt: 1 });
    render(view(jobA));
    expect(mergeBtn().textContent).toContain('Merging…');
    expect(mergeBtn().textContent).not.toContain('is merging');
  });

  it('does not blame an unattributed merge on somebody else', () => {
    // authMode 'none' — the server knows a merge is running but not whose.
    useAuthStore.setState({ user: { id: 'me' } } as never);
    usePrMergeStore.getState().applyServerState(refPr40, { userId: null, userName: null, startedAt: 1 });
    render(view(jobA));
    expect(mergeBtn().disabled).toBe(true);
    expect(mergeBtn().textContent).toContain('Merging…');
    expect(mergeBtn().textContent).not.toContain('is merging');
  });
});

describe('JobHeaderActions — merge state is the pull request’s, not the view’s', () => {
  it('names the in-flight state instead of spinning under an unchanged "Merge" label', async () => {
    render(view(jobA));
    expect(mergeBtn().textContent).toContain('Merge');

    fireEvent.click(mergeBtn());
    await waitFor(() => expect(mergePullRequest).toHaveBeenCalledTimes(1));

    expect(mergeBtn().textContent).toContain('Merging…');
    await act(async () => { settle?.resolve({ merged: true, message: 'ok', baseSync: null }); });
  });

  it('keeps the button busy when the user switches jobs mid-merge and comes back', async () => {
    const r = render(view(jobA));

    fireEvent.click(mergeBtn());
    await waitFor(() => expect(mergePullRequest).toHaveBeenCalledTimes(1));
    expect(mergeBtn().disabled).toBe(true);

    // JobView is reused, not remounted, so this is a prop change — the exact
    // sequence that used to reset the spinner.
    r.rerender(view(jobB));
    expect(mergeBtn().disabled).toBe(false); // the OTHER job's PR is not merging
    r.rerender(view(jobA));

    expect(mergeBtn().disabled).toBe(true);
    expect(mergeBtn().textContent).toContain('Merging…');

    // …and the still-enabled-looking button can no longer fire a second merge.
    fireEvent.click(mergeBtn());
    expect(mergePullRequest).toHaveBeenCalledTimes(1);

    await act(async () => { settle?.resolve({ merged: true, message: 'ok', baseSync: null }); });
    expect(usePrMergeStore.getState().merges.size).toBe(0); // success drops the entry
  });

  it('keeps a merge failure on the PR it belongs to across a job switch', async () => {
    const r = render(view(jobA));

    fireEvent.click(mergeBtn());
    await waitFor(() => expect(mergePullRequest).toHaveBeenCalledTimes(1));
    await act(async () => { settle?.reject(new Error('Pull Request is not mergeable')); });

    expect(screen.getByText(/merge failed/i)).toBeTruthy();
    expect(probeConflicts).toHaveBeenCalled();

    // The other job's header must NOT inherit it…
    r.rerender(view(jobB));
    expect(screen.queryByText(/merge failed/i)).toBeNull();
    // …and coming back must not have lost it.
    r.rerender(view(jobA));
    expect(screen.getByText(/merge failed/i)).toBeTruthy();
  });
});
