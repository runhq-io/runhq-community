// @vitest-environment jsdom
/**
 * The reload path, end to end through real client code.
 *
 * This is the gap server-side tracking exists to close: before it, a browser
 * that reloaded while a merge was running knew nothing, so it drew a live,
 * clickable Merge button for a pull request that was mid-merge. The websocket
 * event can't help — it only reaches clients that were already connected.
 *
 * So the answer rides on the pull request itself. This test starts from the
 * exact JSON the workspace server's `GET /projects/:id/github/pulls` route
 * returns (asserted server-side in `repo.pulls.test.ts` — "annotates the list so
 * a reloading client paints the busy button") and drives the REAL
 * `branchStatusStore.ensurePulls` and the REAL `JobHeaderActions`, with nothing
 * stubbed in between. What it asserts is what a user would see one second after
 * hitting reload.
 */
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Job, Todo, ProjectGithubLink } from '@runhq/server-protocol';
import { useConnectionStore, useAuthStore } from '@runhq/ui';

// The branch-status / audit stores live in @runhq/ui and import their transport
// from its own modules, so the mock goes there (the client's api/ files re-export it).
vi.mock('../../../packages/ui/src/git/githubApi', async (orig) => ({ ...(await orig() as object), githubCall: vi.fn() }));
vi.mock('../../../packages/ui/src/git/repoApi', async (orig) => ({
  ...(await orig() as object),
  fetchBranchStatuses: vi.fn(async (_p: string, branches: string[]) => ({
    statuses: branches.map((branch) => ({
      branch, baseBranch: 'master', ahead: 2,
      mergedIntoBase: false, mergedIntoBaseAt: null, conflictsWithBase: null,
    })),
    unknown: [],
    conflictsComputedFor: [],
  })),
  bulkStatusUnsupported: () => false,
  resetRepoApiCapabilities: () => undefined,
}));

const link = { id: 'lnk_1', repoFullName: 'acme/app' } as unknown as ProjectGithubLink;
vi.mock('../hooks/useProjectGithub', () => ({
  useProjectGithub: () => ({
    link, loading: false,
    fetchPrAudits: vi.fn(), mergePullRequest: vi.fn(),
    requestConflictResolution: vi.fn(), requestBaseSync: vi.fn(), requestAuditFix: vi.fn(),
  }),
}));
vi.mock('../hooks/usePrAudit', () => ({ usePrAudit: () => ({ audit: null, refresh: vi.fn() }) }));
vi.mock('../pages/useServerHomeNav', () => ({ useServerHomeNav: () => undefined }));

import { githubCall } from '../api/githubApi';
import { useBranchStatusStore } from '../stores/branchStatusStore';
import { usePrMergeStore } from '../stores/prMergeStore';
import { JobHeaderActions } from './JobView';

const call = githubCall as unknown as Mock;

/** Exactly what the workspace server returns while Alex is merging PR #40. */
const PULLS_RESPONSE_MID_MERGE = [{
  number: 40,
  title: 'Fix the thing',
  state: 'open' as const,
  isDraft: false,
  author: 'alex',
  headRef: 'feature/x',
  baseRef: 'master',
  url: 'https://github.com/acme/app/pull/40',
  mergeInFlight: { userId: 'user_alex', userName: 'Alex', startedAt: 1_700_000_000_000 },
}];

const job = { id: 'job_a', projectId: 'proj_1', gitBranch: 'feature/x' } as unknown as Job;
const todo = { id: 'todo_1', title: 'A', channelId: 'chan_1', status: 'in_progress' } as unknown as Todo;

const findMergeBtn = () => screen.getAllByRole('button')
  .find((b) => /^(Merge|Merging…|.+ is merging…)$/.test(b.textContent?.trim() ?? '')) as HTMLButtonElement | undefined;
/** The real useLiveBranchPr fetches branch status on mount, so the merge
 *  controls appear a tick after render — wait for them like a user would. */
const mergeBtn = async () => {
  await waitFor(() => expect(findMergeBtn()).toBeTruthy());
  return findMergeBtn()!;
};

beforeEach(() => {
  call.mockReset();
  usePrMergeStore.setState({ merges: new Map() });
  useBranchStatusStore.getState().clearAll();
  useConnectionStore.setState({ serverId: 'srv_1' } as never);
  // The reloading user is NOT the one merging.
  useAuthStore.setState({ user: { id: 'user_me' } } as never);
});
afterEach(() => cleanup());

describe('reloading mid-merge', () => {
  it('paints a disabled, attributed Merge button straight off the PR load', async () => {
    // A freshly reloaded browser: the store is empty, exactly as after F5.
    expect(usePrMergeStore.getState().merges.size).toBe(0);

    call.mockResolvedValue(PULLS_RESPONSE_MID_MERGE);
    await useBranchStatusStore.getState().ensurePulls('proj_1', { force: true });

    render(<MemoryRouter><JobHeaderActions job={job} todo={todo} /></MemoryRouter>);

    const btn = await mergeBtn();
    expect(btn.disabled).toBe(true);
    expect(btn.textContent).toContain('Alex is merging…');
    expect(btn.getAttribute('aria-busy')).toBe('true');
    // The state is announced, not merely drawn.
    expect(screen.getByRole('status').textContent).toMatch(/Alex is merging/);
  });

  it('shows a live Merge button when the server says nobody is merging', async () => {
    // The control: same path, same code, `mergeInFlight: null`.
    call.mockResolvedValue([{ ...PULLS_RESPONSE_MID_MERGE[0], mergeInFlight: null }]);
    await useBranchStatusStore.getState().ensurePulls('proj_1', { force: true });

    render(<MemoryRouter><JobHeaderActions job={job} todo={todo} /></MemoryRouter>);

    const btn = await mergeBtn();
    expect(btn.disabled).toBe(false);
    expect(btn.textContent?.trim()).toBe('Merge');
  });

  it('recovers to a live button when the merge finishes', async () => {
    call.mockResolvedValue(PULLS_RESPONSE_MID_MERGE);
    await useBranchStatusStore.getState().ensurePulls('proj_1', { force: true });
    render(<MemoryRouter><JobHeaderActions job={job} todo={todo} /></MemoryRouter>);
    expect((await mergeBtn()).disabled).toBe(true);

    // The server's release event lands — the same call the websocket bridge makes.
    usePrMergeStore.getState().applyServerState(
      { serverId: 'srv_1', projectId: 'proj_1', prNumber: 40 },
      null,
    );

    expect((await mergeBtn()).disabled).toBe(false);
    expect((await mergeBtn()).textContent?.trim()).toBe('Merge');
  });
});
