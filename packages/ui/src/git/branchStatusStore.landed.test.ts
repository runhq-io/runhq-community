// @vitest-environment jsdom
/**
 * What the client believes about a branch it did not measure itself.
 *
 * Two ways the store used to hold a belief it had no business holding, both
 * ending in the same place — a job header with no merge affordance and nothing
 * where one should be:
 *
 *  1. A workspace server that predates the landing rule answers
 *     `mergedIntoBase: false` for EVERY branch that landed by a merge commit,
 *     while still reporting the landing time it measured. Taken literally, a
 *     merged branch is "not in base, nothing ahead" — which draws no Merge
 *     button, no Already-merged chip, and no "New PR".
 *  2. A PR-list read that never happened (no workspace connection → `githubCall`
 *     answers `null`) was recorded as a successful, empty, fresh list: the
 *     header then states, with confidence, that the branch has no pull request.
 */
import { describe, it, expect, vi, beforeEach, type Mock } from 'vitest';
import type { RepoPullRequest, RepoBranchStatus } from '@runhq/server-protocol';

vi.mock('./githubApi', () => ({ githubCall: vi.fn() }));
vi.mock('./repoApi', () => ({
  fetchBranchStatuses: vi.fn(),
  bulkStatusUnsupported: () => false,
  resetRepoApiCapabilities: () => undefined,
}));

import { githubCall } from './githubApi';
import { fetchBranchStatuses } from './repoApi';
import { useBranchStatusStore, branchKey, applyLandingRule } from './branchStatusStore';

const call = githubCall as unknown as Mock;
const bulk = fetchBranchStatuses as unknown as Mock;

const status = (over: Partial<RepoBranchStatus> = {}): RepoBranchStatus => ({
  branch: 'ticket-a', baseBranch: 'main', ahead: 0, mergedIntoBase: false,
  mergedIntoBaseAt: null, conflictsWithBase: null, ...over,
});
const pull = (over: Partial<RepoPullRequest>): RepoPullRequest => ({
  number: 1, title: '', state: 'open', isDraft: false, author: '', headRef: 'ticket-a', baseRef: 'main', url: 'u', ...over,
});
const entry = (p: string, b: string) => useBranchStatusStore.getState().branches.get(branchKey(p, b));

beforeEach(() => {
  useBranchStatusStore.getState().clearAll();
  call.mockReset();
  bulk.mockReset();
  call.mockResolvedValue([]);
  bulk.mockImplementation(async (_p: string, branches: string[], opts?: { conflictsFor?: string[] }) => ({
    statuses: branches.map((b) => status({ branch: b })),
    unknown: [],
    conflictsComputedFor: opts?.conflictsFor ?? [],
  }));
});

describe('applyLandingRule', () => {
  // The server's own rule (ProjectRepoService.landingSignals): with nothing
  // ahead, the branch landed iff base carries a commit that brought it in.
  it('calls a 0-ahead branch with a landing time merged, whatever the server said', () => {
    expect(applyLandingRule(status({ ahead: 0, mergedIntoBase: false, mergedIntoBaseAt: 1_700_000_000_000 })))
      .toMatchObject({ mergedIntoBase: true });
  });

  it('leaves a 0-ahead branch with NO landing evidence alone (cut from base, never committed)', () => {
    expect(applyLandingRule(status({ ahead: 0, mergedIntoBase: false, mergedIntoBaseAt: null })))
      .toMatchObject({ mergedIntoBase: false });
  });

  it('never overrides the server while the branch still has commits of its own', () => {
    // ahead > 0 is patch-equivalence territory — only the workspace can answer
    // it, and "merged, then new commits" must keep reading as not-merged.
    expect(applyLandingRule(status({ ahead: 3, mergedIntoBase: false, mergedIntoBaseAt: 1_700_000_000_000 })))
      .toMatchObject({ mergedIntoBase: false });
  });

  it('leaves an unknown ahead-count alone rather than guessing', () => {
    expect(applyLandingRule(status({ ahead: null, mergedIntoBase: null, mergedIntoBaseAt: 1_700_000_000_000 })))
      .toMatchObject({ mergedIntoBase: null });
  });

  it('is a no-op for a status the server already got right', () => {
    const s = status({ ahead: 0, mergedIntoBase: true, mergedIntoBaseAt: 1_700_000_000_000 });
    expect(applyLandingRule(s)).toBe(s);
  });
});

describe('a landed branch read from an old workspace server', () => {
  it('is held as merged, so the header can say so', async () => {
    bulk.mockImplementation(async (_p: string, branches: string[]) => ({
      statuses: branches.map((b) => status({ branch: b, ahead: 0, mergedIntoBase: false, mergedIntoBaseAt: 1_789_833_146_000 })),
      unknown: [],
      conflictsComputedFor: [],
    }));
    await useBranchStatusStore.getState().ensureStatus('p', 'ticket-a');
    expect(entry('p', 'ticket-a')?.status?.mergedIntoBase).toBe(true);
    expect(entry('p', 'ticket-a')?.status?.mergedIntoBaseAt).toBe(1_789_833_146_000);
  });
});

describe('a PR-list read that never happened', () => {
  it('is not recorded as "this project has no pull requests"', async () => {
    // `githubCall` answers null when there is no workspace connection to ask.
    call.mockResolvedValue(null);
    await useBranchStatusStore.getState().ensurePulls('p');

    const pulls = useBranchStatusStore.getState().pulls.get('p');
    // Never read ⇒ still loading, so every merge control stays withheld (and the
    // header shows its "checking / unavailable" chip) instead of stating that the
    // branch has no PR.
    expect(pulls?.fetchedAt).toBe(null);
    expect(pulls?.fetching).toBe(false);
  });

  it('keeps the last-known list rather than emptying it', async () => {
    call.mockResolvedValue([pull({ number: 68, state: 'open' })]);
    await useBranchStatusStore.getState().ensurePulls('p');
    expect(useBranchStatusStore.getState().pulls.get('p')?.byHeadRef.get('ticket-a')).toHaveLength(1);

    call.mockResolvedValue(null);
    await useBranchStatusStore.getState().ensurePulls('p', { force: true });
    expect(useBranchStatusStore.getState().pulls.get('p')?.byHeadRef.get('ticket-a')).toHaveLength(1);
  });

  it('still records a genuinely empty list as an answer', async () => {
    call.mockResolvedValue([]);
    await useBranchStatusStore.getState().ensurePulls('p');
    expect(useBranchStatusStore.getState().pulls.get('p')?.fetchedAt).not.toBe(null);
  });
});
