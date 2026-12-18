// @vitest-environment jsdom
/**
 * Ctrl+Shift+M must merge the job on screen even while the PREVIOUS job's merge
 * is still running.
 *
 * Regression: merging several jobs in a row from the keyboard
 * (Ctrl+Shift+M, Ctrl+Shift+Down, Ctrl+Shift+M, …) did nothing after the first
 * switch; only selecting the job with the mouse and clicking Merge worked.
 * Root cause: `JobView` is reused (not remounted) across job switches, and the
 * guard that kept a shortcut request from dispatching twice was a single
 * view-wide ref held for the whole duration of a merge. A merge takes seconds,
 * so the next job's request arrived while the ref was still set and was dropped
 * — and, since the request entry stayed in the store with an unchanged value,
 * every further press for that job was dropped too. The Merge button never went
 * through that guard, which is why clicking it worked.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Job, Todo, ProjectGithubLink } from '@runhq/server-protocol';
import { useConnectionStore } from '@runhq/ui';
import { JobHeaderActions } from './JobView';
import { usePrMergeStore } from '../stores/prMergeStore';
import { useJobMergeControlStore } from '../stores/jobMergeControlStore';

const link = { id: 'lnk_1', repoFullName: 'acme/app' } as unknown as ProjectGithubLink;

// Every merge call stays in flight until the test resolves it, so the first
// job's merge is still running when the shortcut is pressed for the next one.
const pending: Array<(v: unknown) => void> = [];
const mergePullRequest = vi.fn(
  () => new Promise((resolve) => { pending.push(resolve); }),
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

const view = (job: Job) => <MemoryRouter><JobHeaderActions job={job} todo={todo} /></MemoryRouter>;
const merges = () => useJobMergeControlStore.getState();

beforeEach(() => {
  pending.length = 0;
  mergePullRequest.mockClear();
  usePrMergeStore.setState({ merges: new Map() });
  useJobMergeControlStore.setState({ gates: new Map(), requestedMerge: new Map() });
  useConnectionStore.setState({ serverId: 'srv_1' } as never);
});
afterEach(() => cleanup());

describe('Ctrl+Shift+M across a keyboard job switch', () => {
  it('merges the next job while the previous job\'s merge is still in flight', async () => {
    const r = render(view(jobA));

    act(() => merges().requestMerge('job_a'));
    await waitFor(() => expect(mergePullRequest).toHaveBeenCalledTimes(1));

    // Alt+Down: the same JobView now shows job B; A's merge is running.
    r.rerender(view(jobB));
    act(() => merges().requestMerge('job_b'));

    await waitFor(() => expect(mergePullRequest).toHaveBeenCalledTimes(2));
    expect(mergePullRequest.mock.calls.map((c) => (c as unknown[])[2])).toEqual([
      { baseRef: 'master', headRef: 'feature/x' },
      { baseRef: 'master', headRef: 'feature/y' },
    ]);
    expect(merges().requestedMerge.size).toBe(0);

    await act(async () => { pending.forEach((resolve) => resolve({ merged: true, message: 'ok', baseSync: null })); });
  });

  it('fires one merge per press, never two', async () => {
    render(view(jobA));

    act(() => merges().requestMerge('job_a'));
    act(() => merges().requestMerge('job_a')); // pressed again while it runs
    await waitFor(() => expect(mergePullRequest).toHaveBeenCalledTimes(1));
    expect(merges().requestedMerge.size).toBe(0);

    await act(async () => { pending.forEach((resolve) => resolve({ merged: true, message: 'ok', baseSync: null })); });
    expect(mergePullRequest).toHaveBeenCalledTimes(1);
  });
});
