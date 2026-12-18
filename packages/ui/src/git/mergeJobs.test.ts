import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RepoPullRequest } from '@runhq/server-protocol';

const githubCall = vi.fn();
vi.mock('./githubApi', () => ({ githubCall: (...args: unknown[]) => githubCall(...args) }));

import { jobMergeTarget, mergeJobs } from './mergeJobs';
import { branchKey, useBranchStatusStore } from './branchStatusStore';
import { usePrMergeStore, prMergeKey } from './prMergeStore';
import { useJobNoticeStore } from '../jobs/jobConfirm';
import { useConnectionStore } from '../stores/connectionStore';

const P = 'p1';
const pr = (over: Partial<RepoPullRequest>): RepoPullRequest => ({
  number: 1, title: 'PR', state: 'open', isDraft: false, author: 'me', headRef: 'b1', baseRef: 'master', url: 'https://gh/1', ...over,
} as RepoPullRequest);

function caches(prs: RepoPullRequest[], statuses: Record<string, { mergedIntoBase: boolean | null } | null>, loaded = true) {
  const byHeadRef = new Map<string, RepoPullRequest[]>();
  for (const p of prs) byHeadRef.set(p.headRef, [...(byHeadRef.get(p.headRef) ?? []), p]);
  return {
    pulls: new Map([[P, { byHeadRef, fetchedAt: loaded ? 1 : null, fetching: false, stale: false, pushed: new Map() }]]),
    branches: new Map(Object.entries(statuses).map(([branch, status]) => [
      branchKey(P, branch),
      { status: status && { ahead: 1, behind: 0, mergedIntoBaseAt: null, conflictsWithBase: null, ...status }, fetchedAt: 1, fetching: false, stale: false, hasConflicts: false, epoch: 0 },
    ])),
  } as never;
}

const job = (id: string, gitBranch: string | null) => ({ id, projectId: P, gitBranch });

describe('jobMergeTarget — the job header\'s Merge gate', () => {
  it('takes an open, ready PR on a branch not yet in base', () => {
    const c = caches([pr({ number: 7, headRef: 'b1' })], { b1: { mergedIntoBase: false } });
    expect(jobMergeTarget(job('j', 'b1'), c)).toEqual({
      jobId: 'j', projectId: P, gitBranch: 'b1', pr: { number: 7, baseRef: 'master', headRef: 'b1' },
    });
  });

  it.each([
    ['a draft', [pr({ isDraft: true })], { b1: { mergedIntoBase: false } }, true],
    ['a merged PR', [pr({ state: 'merged' })], { b1: { mergedIntoBase: true } }, true],
    ['a closed PR', [pr({ state: 'closed' })], { b1: { mergedIntoBase: false } }, true],
    ['no PR', [], { b1: { mergedIntoBase: false } }, true],
    ['a branch already in base', [pr({})], { b1: { mergedIntoBase: true } }, true],
    ['an unread branch status', [pr({})], { b1: null }, true],
    ['an unloaded PR list', [pr({})], { b1: { mergedIntoBase: false } }, false],
  ] as const)('offers nothing for %s', (_, prs, statuses, loaded) => {
    expect(jobMergeTarget(job('j', 'b1'), caches([...prs], statuses, loaded))).toBeNull();
  });

  it('offers nothing for a job with no branch', () => {
    expect(jobMergeTarget(job('j', null), caches([pr({})], { b1: { mergedIntoBase: false } }))).toBeNull();
  });
});

describe('mergeJobs', () => {
  const target = (n: number, branch: string) => ({ jobId: `j${n}`, projectId: P, gitBranch: branch, pr: { number: n, baseRef: 'master', headRef: branch } });

  beforeEach(() => {
    githubCall.mockReset();
    useConnectionStore.setState({ serverId: 'ws' } as never);
    useJobNoticeStore.setState({ notices: [] });
    usePrMergeStore.setState({ merges: new Map() } as never);
  });
  afterEach(() => vi.restoreAllMocks());

  it('merges one at a time, in order, and marks each merged', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    githubCall.mockImplementation(async () => {
      inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight -= 1;
      return { merged: true, message: 'ok', baseSync: null };
    });
    const markMerged = vi.spyOn(useBranchStatusStore.getState(), 'markMerged');
    useBranchStatusStore.setState({ markMerged } as never);

    await mergeJobs([target(1, 'b1'), target(2, 'b2')], (k: string) => k);

    expect(maxInFlight).toBe(1);
    expect(githubCall.mock.calls.map((c) => c[1])).toEqual([
      `/api/projects/${P}/github/pulls/1/merge`,
      `/api/projects/${P}/github/pulls/2/merge`,
    ]);
    expect(githubCall.mock.calls[0][2]).toEqual({ method: 'merge', baseRef: 'master', headRef: 'b1' });
    expect(markMerged.mock.calls).toEqual([[P, 'b1', 1], [P, 'b2', 2]]);
    expect(useJobNoticeStore.getState().notices).toEqual([]);
  });

  it('goes on past a refused merge, keeps its reason on the PR, and reports it in one notice', async () => {
    githubCall
      .mockResolvedValueOnce({ merged: false, message: 'Pull Request is not mergeable' })
      .mockResolvedValueOnce({ merged: true, message: 'ok' });

    await mergeJobs([target(1, 'b1'), target(2, 'b2')], (k: string) => k);

    expect(githubCall).toHaveBeenCalledTimes(2);
    expect(usePrMergeStore.getState().merges.get(prMergeKey({ serverId: 'ws', projectId: P, prNumber: 1 }))?.error).toBe('Pull Request is not mergeable');
    const notices = useJobNoticeStore.getState().notices;
    expect(notices).toHaveLength(1);
    expect(notices[0]).toEqual({ title: 'Merge', message: '1 of 2 jobs couldn\'t be merged — open a job to see why.' });
  });
});
