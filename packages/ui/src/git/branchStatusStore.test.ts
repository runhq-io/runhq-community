// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import type { RepoPullRequest, RepoBranchStatus } from '@runhq/server-protocol';

vi.mock('./githubApi', () => ({ githubCall: vi.fn() }));
vi.mock('./repoApi', () => ({
  fetchBranchStatuses: vi.fn(),
  bulkStatusUnsupported: () => false,
  resetRepoApiCapabilities: () => undefined,
}));

import { githubCall } from './githubApi';
import { fetchBranchStatuses } from './repoApi';
import { useBranchStatusStore, branchKey, pickHeaderPr } from './branchStatusStore';
import { usePrMergeStore, prMergeKey } from './prMergeStore';
import { shouldOfferOpenPr } from './jobPrStatus';
import { useProjectStore } from '../stores/projectStore';

const call = githubCall as unknown as Mock;
const bulk = fetchBranchStatuses as unknown as Mock;

function pull(over: Partial<RepoPullRequest>): RepoPullRequest {
  return { number: 1, title: '', state: 'open', isDraft: false, author: '', headRef: 'ticket-a', baseRef: 'main', url: 'u', ...over };
}
function status(branch: string, over: Partial<RepoBranchStatus> = {}): RepoBranchStatus {
  return { branch, baseBranch: 'main', ahead: 1, mergedIntoBase: false, mergedIntoBaseAt: null, conflictsWithBase: null, ...over };
}
/** Answer a bulk request with a status for each branch it asked about. */
function bulkEchoes(over: (b: string) => Partial<RepoBranchStatus> = () => ({})) {
  bulk.mockImplementation(async (_p: string, branches: string[], opts?: { conflictsFor?: string[] }) => ({
    statuses: branches.map((b) => status(b, over(b))),
    unknown: [],
    conflictsComputedFor: opts?.conflictsFor ?? [],
  }));
}
const entry = (p: string, b: string) => useBranchStatusStore.getState().branches.get(branchKey(p, b));

beforeEach(() => {
  useBranchStatusStore.getState().clearAll();
  call.mockReset();
  bulk.mockReset();
  call.mockResolvedValue([]);
  bulkEchoes();
});
afterEach(() => { delete (window as any).server; });

describe('branchStatusStore — the project-wide PR list', () => {
  it('is fetched ONCE and shared by every branch, not re-fetched per job', async () => {
    call.mockResolvedValue([pull({ number: 1, headRef: 'ticket-a' }), pull({ number: 2, headRef: 'ticket-b' })]);
    const s = useBranchStatusStore.getState();

    // Two different jobs' headers mount and each declares interest.
    await Promise.all([s.ensurePulls('p'), s.ensurePulls('p')]);
    // …and a third asks after they've resolved, still inside the TTL.
    await s.ensurePulls('p');

    expect(call).toHaveBeenCalledTimes(1);
    const byRef = useBranchStatusStore.getState().pulls.get('p')!.byHeadRef;
    expect(pickHeaderPr(byRef.get('ticket-a'))?.number).toBe(1);
    expect(pickHeaderPr(byRef.get('ticket-b'))?.number).toBe(2);
  });

  it('prefers the open PR over a resolved one for the same branch', async () => {
    call.mockResolvedValue([
      pull({ number: 5, state: 'merged', headRef: 'ticket-a' }),
      pull({ number: 6, state: 'open', headRef: 'ticket-a' }),
    ]);
    await useBranchStatusStore.getState().ensurePulls('p');
    const byRef = useBranchStatusStore.getState().pulls.get('p')!.byHeadRef;
    expect(pickHeaderPr(byRef.get('ticket-a'))?.number).toBe(6);
  });

  it('keeps the last-known list when a refresh fails, rather than flickering to "no PR"', async () => {
    call.mockResolvedValue([pull({ number: 1, headRef: 'ticket-a' })]);
    await useBranchStatusStore.getState().ensurePulls('p');
    call.mockRejectedValue(new Error('network'));
    await useBranchStatusStore.getState().ensurePulls('p', { force: true });
    const byRef = useBranchStatusStore.getState().pulls.get('p')!.byHeadRef;
    expect(pickHeaderPr(byRef.get('ticket-a'))?.number).toBe(1);
  });
});

describe('branchStatusStore — bulk git status', () => {
  it('coalesces branches requested in the same tick into ONE bulk request', async () => {
    const s = useBranchStatusStore.getState();
    await Promise.all([
      s.ensureStatus('p', 'ticket-a'),
      s.ensureStatus('p', 'ticket-b'),
      s.ensureStatus('p', 'ticket-c'),
    ]);
    expect(bulk).toHaveBeenCalledTimes(1);
    expect([...bulk.mock.calls[0][1]].sort()).toEqual(['ticket-a', 'ticket-b', 'ticket-c']);
    expect(entry('p', 'ticket-b')?.status?.branch).toBe('ticket-b');
  });

  it('asks for the expensive conflict probe ONLY for the branches that opted in', async () => {
    const s = useBranchStatusStore.getState();
    await Promise.all([
      s.ensureStatus('p', 'ticket-a', { conflicts: true }),
      s.ensureStatus('p', 'ticket-b'),
    ]);
    expect(bulk.mock.calls[0][2]).toEqual({ conflictsFor: ['ticket-a'] });
  });

  it('serves a cached branch without re-requesting it (that is what makes re-open instant)', async () => {
    const s = useBranchStatusStore.getState();
    await s.ensureStatus('p', 'ticket-a');
    expect(bulk).toHaveBeenCalledTimes(1);
    await s.ensureStatus('p', 'ticket-a');
    expect(bulk).toHaveBeenCalledTimes(1); // still one — served from the store
  });

  it('settles a first-seen branch whose fetch FAILS, instead of spinning forever', async () => {
    bulk.mockRejectedValue(new Error('409 no repo folder'));
    await useBranchStatusStore.getState().ensureStatus('p', 'ticket-a');
    const e = entry('p', 'ticket-a')!;
    expect(e.fetchedAt).not.toBeNull(); // → the header's `statusLoading` is false
    expect(e.status).toBeNull();
    expect(e.fetching).toBe(false);
    expect(e.stale).toBe(true); // and the next ensure retries immediately
  });

  it('records a branch the server could not resolve as "no status", not as loading', async () => {
    bulk.mockResolvedValue({ statuses: [], unknown: ['ticket-gone'], conflictsComputedFor: [] });
    await useBranchStatusStore.getState().ensureStatus('p', 'ticket-gone');
    const e = entry('p', 'ticket-gone')!;
    expect(e.fetchedAt).not.toBeNull();
    expect(e.status).toBeNull();
  });
});

describe('branchStatusStore — markMerged is branch-keyed (the cross-job leak)', () => {
  it('flips every signal for the merged branch and leaves other branches untouched', async () => {
    bulkEchoes(() => ({ ahead: 3, mergedIntoBase: false }));
    const s = useBranchStatusStore.getState();
    await Promise.all([s.ensureStatus('p', 'ticket-a'), s.ensureStatus('p', 'ticket-b')]);

    // A merge on job A resolves — possibly long after the user switched to job B.
    useBranchStatusStore.getState().markMerged('p', 'ticket-a', 1);

    const a = entry('p', 'ticket-a')!.status!;
    expect(a.mergedIntoBase).toBe(true);
    expect(a.ahead).toBe(0);
    expect(a.conflictsWithBase).toBe(false);
    expect(a.mergedIntoBaseAt).not.toBeNull();

    // Job B — the one now on screen — must be completely unaffected.
    const b = entry('p', 'ticket-b')!.status!;
    expect(b.mergedIntoBase).toBe(false);
    expect(b.ahead).toBe(3);
  });

  it('resolves the merged branch\'s open PR to `merged` without touching another branch\'s PR', async () => {
    call.mockResolvedValue([
      pull({ number: 1, state: 'open', headRef: 'ticket-a' }),
      pull({ number: 2, state: 'open', headRef: 'ticket-b' }),
    ]);
    const s = useBranchStatusStore.getState();
    await s.ensurePulls('p');
    s.markMerged('p', 'ticket-a', 1);

    const byRef = useBranchStatusStore.getState().pulls.get('p')!.byHeadRef;
    expect(pickHeaderPr(byRef.get('ticket-a'))?.state).toBe('merged');
    expect(pickHeaderPr(byRef.get('ticket-b'))?.state).toBe('open');
  });
});

describe('branchStatusStore — pr:linked is guarded by projectId', () => {
  it('ignores a push for a same-named branch in a DIFFERENT project', async () => {
    call.mockResolvedValue([pull({ number: 1, state: 'open', headRef: 'ticket-x' })]);
    const s = useBranchStatusStore.getState();
    await s.ensurePulls('p1');
    await s.ensurePulls('p2');

    // The server broadcasts pr:linked workspace-wide on the 'jobs' channel, so a
    // push for p2's `ticket-x` reaches every client — it must not rewrite p1's.
    s.applyPrLinked({ projectId: 'p2', branch: 'ticket-x', number: 99, url: 'u99', state: 'merged' } as any);

    const p1 = useBranchStatusStore.getState().pulls.get('p1')!.byHeadRef;
    expect(pickHeaderPr(p1.get('ticket-x'))?.number).toBe(1);
    expect(pickHeaderPr(p1.get('ticket-x'))?.state).toBe('open');
  });

  it('applies a push for the matching project', async () => {
    call.mockResolvedValue([]);
    const s = useBranchStatusStore.getState();
    await s.ensurePulls('p1');
    s.applyPrLinked({ projectId: 'p1', branch: 'ticket-x', number: 9, url: 'u9', state: 'open', isDraft: true });
    const p1 = useBranchStatusStore.getState().pulls.get('p1')!.byHeadRef;
    expect(pickHeaderPr(p1.get('ticket-x'))?.number).toBe(9);
  });
});

describe('branchStatusStore — pr:linked carries the draft flag', () => {
  // The Merge button is locked exactly while `isDraft` is true, so the push
  // must be able to set it in BOTH directions: a freshly opened draft must
  // arrive locked, and the un-draft that follows "Mark ready" / task Done must
  // unlock it — without waiting for the next GitHub list refetch.
  it('a push for a PR the client has never seen takes isDraft from the push (a new draft arrives locked)', async () => {
    call.mockResolvedValue([]);
    const s = useBranchStatusStore.getState();
    await s.ensurePulls('p1');
    s.applyPrLinked({ projectId: 'p1', branch: 'ticket-x', number: 9, url: 'u9', state: 'open', isDraft: true });
    expect(pickHeaderPr(useBranchStatusStore.getState().pulls.get('p1')!.byHeadRef.get('ticket-x'))?.isDraft).toBe(true);
  });

  it('a push for a cached DRAFT with isDraft:false unlocks it (the un-draft after Mark ready)', async () => {
    call.mockResolvedValue([pull({ number: 9, state: 'open', headRef: 'ticket-x', isDraft: true })]);
    const s = useBranchStatusStore.getState();
    await s.ensurePulls('p1');
    s.applyPrLinked({ projectId: 'p1', branch: 'ticket-x', number: 9, url: 'u9', state: 'open', isDraft: false });
    expect(pickHeaderPr(useBranchStatusStore.getState().pulls.get('p1')!.byHeadRef.get('ticket-x'))?.isDraft).toBe(false);
  });

  it('a push for a cached ready PR with isDraft:true re-locks it (converted to draft on github.com)', async () => {
    call.mockResolvedValue([pull({ number: 9, state: 'open', headRef: 'ticket-x', isDraft: false })]);
    const s = useBranchStatusStore.getState();
    await s.ensurePulls('p1');
    s.applyPrLinked({ projectId: 'p1', branch: 'ticket-x', number: 9, url: 'u9', state: 'open', isDraft: true });
    expect(pickHeaderPr(useBranchStatusStore.getState().pulls.get('p1')!.byHeadRef.get('ticket-x'))?.isDraft).toBe(true);
  });

  it('a push WITHOUT the flag for an UNSEEN open PR is not applied (never guess) — the list is re-read instead', async () => {
    // Deploy skew: a workspace server that predates the field strips it. The
    // old behaviour fabricated `isDraft: false` here — an enabled Merge button
    // on a draft. Now nothing is invented: the PR is painted by a fresh read.
    call.mockResolvedValue([]);
    const s = useBranchStatusStore.getState();
    await s.ensurePulls('p1');
    call.mockClear();
    call.mockResolvedValue([pull({ number: 9, state: 'open', headRef: 'ticket-x', isDraft: true })]);
    s.applyPrLinked({ projectId: 'p1', branch: 'ticket-x', number: 9, url: 'u9', state: 'open' });
    // Not fabricated…
    expect(useBranchStatusStore.getState().pulls.get('p1')!.byHeadRef.get('ticket-x')).toBeUndefined();
    // …but re-read right away (the list was inside its TTL, so this is a forced read).
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(pickHeaderPr(useBranchStatusStore.getState().pulls.get('p1')!.byHeadRef.get('ticket-x'))?.isDraft).toBe(true));
  });

  it('that re-read starts AFTER an in-flight list read, so it cannot return a list from before the PR existed', async () => {
    // Fetch 1 is in flight (started before the PR was opened). A plain forced
    // ensure would dedupe onto it and paint a list without the PR; the push's
    // re-read must wait for it and read again.
    let resolveFirst!: (v: RepoPullRequest[]) => void;
    call.mockImplementationOnce(() => new Promise<RepoPullRequest[]>((r) => { resolveFirst = r; }));
    const s = useBranchStatusStore.getState();
    const first = s.ensurePulls('p1');
    s.applyPrLinked({ projectId: 'p1', branch: 'ticket-x', number: 9, url: 'u9', state: 'open' });
    call.mockResolvedValueOnce([pull({ number: 9, state: 'open', headRef: 'ticket-x', isDraft: true })]);
    resolveFirst([]);
    await first;
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(pickHeaderPr(useBranchStatusStore.getState().pulls.get('p1')!.byHeadRef.get('ticket-x'))?.isDraft).toBe(true));
  });

  it('that deferred re-read is dropped if the store was cleared (workspace switch) while it waited', async () => {
    // A project id from workspace A must never be read again once the store
    // belongs to workspace B — the read would go out over B's connection and
    // could paint B with A's PRs if the ids collide.
    let resolveFirst!: (v: RepoPullRequest[]) => void;
    call.mockImplementationOnce(() => new Promise<RepoPullRequest[]>((r) => { resolveFirst = r; }));
    const s = useBranchStatusStore.getState();
    const first = s.ensurePulls('p1');
    s.applyPrLinked({ projectId: 'p1', branch: 'ticket-x', number: 9, url: 'u9', state: 'open' });
    useBranchStatusStore.getState().clearAll();
    resolveFirst([]);
    await first;
    await new Promise((r) => setTimeout(r, 0));
    expect(call).toHaveBeenCalledTimes(1);
    expect(useBranchStatusStore.getState().pulls.get('p1')).toBeUndefined();
  });

  it('a push WITHOUT the flag for an unseen CLOSED/MERGED PR still applies (the flag is moot)', async () => {
    call.mockResolvedValue([]);
    const s = useBranchStatusStore.getState();
    await s.ensurePulls('p1');
    call.mockClear();
    s.applyPrLinked({ projectId: 'p1', branch: 'ticket-x', number: 9, url: 'u9', state: 'merged' });
    expect(pickHeaderPr(useBranchStatusStore.getState().pulls.get('p1')!.byHeadRef.get('ticket-x'))?.state).toBe('merged');
    expect(call).not.toHaveBeenCalled();
  });

  it('a push WITHOUT the flag (older workspace server) keeps the cached value rather than guessing', async () => {
    call.mockResolvedValue([pull({ number: 9, state: 'open', headRef: 'ticket-x', isDraft: true })]);
    const s = useBranchStatusStore.getState();
    await s.ensurePulls('p1');
    s.applyPrLinked({ projectId: 'p1', branch: 'ticket-x', number: 9, url: 'u9', state: 'open' });
    expect(pickHeaderPr(useBranchStatusStore.getState().pulls.get('p1')!.byHeadRef.get('ticket-x'))?.isDraft).toBe(true);
  });
});

describe('branchStatusStore — invalidation and warming', () => {
  it('revalidates an invalidated branch WITH the conflict probe it already carried', async () => {
    const s = useBranchStatusStore.getState();
    await s.ensureStatus('p', 'ticket-a', { conflicts: true });
    expect(entry('p', 'ticket-a')!.hasConflicts).toBe(true);
    bulk.mockClear();

    // A merge moved the base → the server invalidates the whole project.
    useBranchStatusStore.getState().invalidate({ projectId: 'p', branches: null });
    await vi.waitFor(() => expect(bulk).toHaveBeenCalled());

    // Re-reading without `conflictsFor` would return conflictsWithBase: null and
    // silently strip "Resolve conflicts" from the header the user is looking at.
    expect(bulk.mock.calls[0][2]).toEqual({ conflictsFor: ['ticket-a'] });
  });

  it('only revalidates branches it already tracks — never does git work for unopened jobs', async () => {
    const s = useBranchStatusStore.getState();
    await s.ensureStatus('p', 'ticket-a');
    bulk.mockClear();
    useBranchStatusStore.getState().invalidate({ projectId: 'p', branches: null });
    await vi.waitFor(() => expect(bulk).toHaveBeenCalled());
    expect([...bulk.mock.calls[0][1]]).toEqual(['ticket-a']);
  });

  it('ignores an invalidation for a different project', async () => {
    const s = useBranchStatusStore.getState();
    await s.ensureStatus('p1', 'ticket-a');
    bulk.mockClear();
    useBranchStatusStore.getState().invalidate({ projectId: 'p2', branches: null });
    await Promise.resolve();
    expect(entry('p1', 'ticket-a')!.stale).toBe(false);
    expect(bulk).not.toHaveBeenCalled();
  });

  it('warming skips branches it already holds fresh', async () => {
    const s = useBranchStatusStore.getState();
    await s.ensureStatus('p', 'ticket-a');
    bulk.mockClear();
    // The warm effect re-runs on every job switch; it must not re-request.
    await useBranchStatusStore.getState().warm('p', ['ticket-a']);
    expect(bulk).not.toHaveBeenCalled();
  });

  it('warming fetches never-seen branches so their first open is instant', async () => {
    await useBranchStatusStore.getState().warm('p', ['ticket-a', 'ticket-b']);
    expect(bulk).toHaveBeenCalledTimes(1);
    expect(entry('p', 'ticket-a')?.status?.branch).toBe('ticket-a');
    // Warming must NOT pay for the expensive merge-tree probe.
    expect(bulk.mock.calls[0][2]).toEqual({ conflictsFor: [] });
  });

  it('warming does nothing while the tab is hidden', async () => {
    const spy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await useBranchStatusStore.getState().warm('p', ['ticket-a']);
    expect(bulk).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('branchStatusStore — regressions found in review', () => {
  /** A realistic server: it only answers `conflictsWithBase` when asked to probe. */
  function bulkWithRealConflicts(conflicting: string[]) {
    bulk.mockImplementation(async (_p: string, branches: string[], opts?: { conflictsFor?: string[] }) => ({
      statuses: branches.map((b) => status(b, {
        conflictsWithBase: opts?.conflictsFor?.includes(b) ? conflicting.includes(b) : null,
      })),
      unknown: [],
      conflictsComputedFor: opts?.conflictsFor ?? [],
    }));
  }

  it('a background warm must NOT erase the conflict probe of the branch on screen', async () => {
    bulkWithRealConflicts(['ticket-a']);
    const s = useBranchStatusStore.getState();
    // The foreground header asked for conflicts and got an answer.
    await s.ensureStatus('p', 'ticket-a', { conflicts: true });
    expect(entry('p', 'ticket-a')!.status!.conflictsWithBase).toBe(true);

    // ServerPage's warm effect re-runs (job switch) and the entry is now stale.
    useBranchStatusStore.getState().invalidate({ projectId: 'p', branches: ['ticket-a'] });
    await useBranchStatusStore.getState().warm('p', ['ticket-a']);

    // Losing this silently strips "Resolve conflicts" from the header.
    expect(entry('p', 'ticket-a')!.status!.conflictsWithBase).toBe(true);
    expect(entry('p', 'ticket-a')!.hasConflicts).toBe(true);
  });

  it('a warm started while another is still reading does not read the same branches again', async () => {
    // The 60s poll (or a focus) firing mid-sweep: on the dogfood workspace two
    // sweeps ran side by side, every branch read twice (ticket e0100024).
    let releaseFirst!: (v: any) => void;
    bulk.mockImplementationOnce(() => new Promise((r) => { releaseFirst = r; }));
    const first = useBranchStatusStore.getState().warm('p', ['ticket-a', 'ticket-b']);
    await useBranchStatusStore.getState().warm('p', ['ticket-a', 'ticket-b', 'ticket-c']);
    expect(bulk).toHaveBeenCalledTimes(2);
    expect(bulk.mock.calls[1][1]).toEqual(['ticket-c']);

    releaseFirst({ statuses: [status('ticket-a'), status('ticket-b')], unknown: [], conflictsComputedFor: [] });
    await first;
    expect(entry('p', 'ticket-a')!.fetchedAt).not.toBeNull();
    // Released once answered: a later, due warm reads it again.
    useBranchStatusStore.getState().invalidate({ projectId: 'p', branches: ['ticket-a'] });
    await vi.waitFor(() => expect(bulk).toHaveBeenCalledTimes(3));
    expect(bulk.mock.calls[2][1]).toEqual(['ticket-a']);
  });

  it('a warm response landing AFTER the foreground conflict answer never clobbers it', async () => {
    // The exact interleaving: warm is issued first (no probe), the foreground
    // conflict read resolves first, then warm's older answer arrives carrying
    // `conflictsWithBase: null` — which means "not asked", not "no conflict".
    let releaseWarm!: (v: any) => void;
    bulk.mockImplementationOnce(() => new Promise((r) => { releaseWarm = r; }));
    const warming = useBranchStatusStore.getState().warm('p', ['ticket-a']);

    bulk.mockResolvedValueOnce({
      statuses: [status('ticket-a', { conflictsWithBase: true })],
      unknown: [],
      conflictsComputedFor: ['ticket-a'],
    });
    await useBranchStatusStore.getState().ensureStatus('p', 'ticket-a', { conflicts: true });
    expect(entry('p', 'ticket-a')!.status!.conflictsWithBase).toBe(true);

    releaseWarm({ statuses: [status('ticket-a')], unknown: [], conflictsComputedFor: [] });
    await warming;

    expect(entry('p', 'ticket-a')!.status!.conflictsWithBase).toBe(true);
    expect(entry('p', 'ticket-a')!.hasConflicts).toBe(true);
  });

  it('warming re-requests the conflict probe for branches that already carry one', async () => {
    const s = useBranchStatusStore.getState();
    await s.ensureStatus('p', 'ticket-a', { conflicts: true });
    await s.ensureStatus('p', 'ticket-b');
    bulk.mockClear();

    // Both go stale; only the conflict-carrying one should re-probe.
    useBranchStatusStore.getState().invalidate({ projectId: 'p', branches: null });
    await vi.waitFor(() => expect(bulk).toHaveBeenCalled());
    expect(bulk.mock.calls[0][2]).toEqual({ conflictsFor: ['ticket-a'] });
  });

  it('an invalidation does NOT refetch the PR list (it would clobber the authoritative pr:linked push)', async () => {
    const s = useBranchStatusStore.getState();
    await s.ensurePulls('p');
    await s.ensureStatus('p', 'ticket-a');
    call.mockClear();

    // The server pushed pr:linked (authoritative) — GitHub's list may still lag.
    s.applyPrLinked({ projectId: 'p', branch: 'ticket-a', number: 42, url: 'u', state: 'open', isDraft: false });
    useBranchStatusStore.getState().invalidate({ projectId: 'p', branches: null });
    await vi.waitFor(() => expect(bulk).toHaveBeenCalled());

    expect(call).not.toHaveBeenCalled(); // no PR-list refetch
    const byRef = useBranchStatusStore.getState().pulls.get('p')!.byHeadRef;
    expect(pickHeaderPr(byRef.get('ticket-a'))?.number).toBe(42); // push survives
  });

  it('a status response that lands after clearAll() must not repopulate the store', async () => {
    let release!: (v: any) => void;
    bulk.mockImplementationOnce(() => new Promise((r) => { release = r; }));
    const pending = useBranchStatusStore.getState().ensureStatus('p', 'ticket-a');
    // Let the coalescing microtask actually issue the request, so it is genuinely
    // in flight (not merely queued) when the workspace switches underneath it.
    await Promise.resolve();
    expect(bulk).toHaveBeenCalledTimes(1);

    useBranchStatusStore.getState().clearAll();

    release({ statuses: [status('ticket-a', { ahead: 9 })], unknown: [], conflictsComputedFor: [] });
    await pending;
    // The old workspace's git state must not leak into the new one.
    expect(useBranchStatusStore.getState().branches.size).toBe(0);
  });

  it('a PR-list response that lands after clearAll() must not repopulate the store', async () => {
    let release!: (v: any) => void;
    call.mockImplementationOnce(() => new Promise((r) => { release = r; }));
    const pending = useBranchStatusStore.getState().ensurePulls('p');

    useBranchStatusStore.getState().clearAll();

    release([pull({ number: 1, headRef: 'ticket-a' })]);
    await pending;
    expect(useBranchStatusStore.getState().pulls.size).toBe(0);
  });
});

describe('branchStatusStore — regressions found in the re-review', () => {
  it('a lagging PR-list read never reverts a PR we already know is merged', async () => {
    const s = useBranchStatusStore.getState();
    call.mockResolvedValue([pull({ number: 7, state: 'open', headRef: 'ticket-a' })]);
    await s.ensurePulls('p');

    // The authoritative push (or our own optimistic merge) lands first…
    s.applyPrLinked({ projectId: 'p', branch: 'ticket-a', number: 7, url: 'u', state: 'merged' } as any);

    // …then GitHub's list, which lags, still reports it open.
    await useBranchStatusStore.getState().ensurePulls('p', { force: true });

    const byRef = useBranchStatusStore.getState().pulls.get('p')!.byHeadRef;
    expect(pickHeaderPr(byRef.get('ticket-a'))?.state).toBe('merged');
  });

  it('markMerged marks ONLY the PR that merged, not every open PR on the branch', async () => {
    // A branch can carry several open PRs (e.g. one per base). Marking them all
    // merged would, with the terminal rule below, stick a never-merged PR forever.
    call.mockResolvedValue([
      pull({ number: 7, state: 'open', headRef: 'ticket-a', baseRef: 'main' }),
      pull({ number: 8, state: 'open', headRef: 'ticket-a', baseRef: 'release' }),
    ]);
    const s = useBranchStatusStore.getState();
    await s.ensurePulls('p');

    s.markMerged('p', 'ticket-a', 7);

    const prs = useBranchStatusStore.getState().pulls.get('p')!.byHeadRef.get('ticket-a')!;
    expect(prs.find((pr) => pr.number === 7)!.state).toBe('merged');
    expect(prs.find((pr) => pr.number === 8)!.state).toBe('open');

    // …and the terminal rule must not resurrect #8 as merged on the next read.
    await useBranchStatusStore.getState().ensurePulls('p', { force: true });
    const after = useBranchStatusStore.getState().pulls.get('p')!.byHeadRef.get('ticket-a')!;
    expect(after.find((pr) => pr.number === 8)!.state).toBe('open');
  });

  // `merged` is terminal AND absorbing: a PR can be closed, reopened, then merged,
  // so a delayed `closed` from that earlier close must not un-merge it either.
  it.each(['open', 'closed'] as const)(
    'a stale out-of-order pr:linked(%s) never un-merges a PR we know is merged',
    async (staleState) => {
      const s = useBranchStatusStore.getState();
      call.mockResolvedValue([pull({ number: 7, state: 'open', headRef: 'ticket-a' })]);
      await s.ensurePulls('p');
      s.applyPrLinked({ projectId: 'p', branch: 'ticket-a', number: 7, url: 'u', state: 'merged' } as any);

      s.applyPrLinked({ projectId: 'p', branch: 'ticket-a', number: 7, url: 'u', state: staleState } as any);

      const byRef = useBranchStatusStore.getState().pulls.get('p')!.byHeadRef;
      expect(pickHeaderPr(byRef.get('ticket-a'))?.state).toBe('merged');
    },
  );

  it.each(['open', 'closed'] as const)(
    'a lagging PR-list read reporting %s never un-merges a PR we know is merged',
    async (staleState) => {
      const s = useBranchStatusStore.getState();
      call.mockResolvedValue([pull({ number: 7, state: 'open', headRef: 'ticket-a' })]);
      await s.ensurePulls('p');
      s.applyPrLinked({ projectId: 'p', branch: 'ticket-a', number: 7, url: 'u', state: 'merged' } as any);

      call.mockResolvedValue([pull({ number: 7, state: staleState, headRef: 'ticket-a' })]);
      await useBranchStatusStore.getState().ensurePulls('p', { force: true });

      const byRef = useBranchStatusStore.getState().pulls.get('p')!.byHeadRef;
      expect(pickHeaderPr(byRef.get('ticket-a'))?.state).toBe('merged');
    },
  );

  it('but a closed PR MAY reopen (only `merged` is terminal)', async () => {
    const s = useBranchStatusStore.getState();
    call.mockResolvedValue([pull({ number: 7, state: 'closed', headRef: 'ticket-a' })]);
    await s.ensurePulls('p');

    call.mockResolvedValue([pull({ number: 7, state: 'open', headRef: 'ticket-a' })]);
    await useBranchStatusStore.getState().ensurePulls('p', { force: true });

    const byRef = useBranchStatusStore.getState().pulls.get('p')!.byHeadRef;
    expect(pickHeaderPr(byRef.get('ticket-a'))?.state).toBe('open');
  });

  it('markMerged must not resurrect the old workspace after clearAll()', async () => {
    const s = useBranchStatusStore.getState();
    await s.ensurePulls('p');
    await s.ensureStatus('p', 'ticket-a');

    // The user clicks Merge, then switches workspace servers before it resolves.
    useBranchStatusStore.getState().clearAll();
    // …and the old merge handler finally resumes.
    useBranchStatusStore.getState().markMerged('p', 'ticket-a', 1);

    expect(useBranchStatusStore.getState().branches.size).toBe(0);
    expect(useBranchStatusStore.getState().pulls.size).toBe(0);
  });

  it('markMerged still applies for a project we DO track', async () => {
    const s = useBranchStatusStore.getState();
    await s.ensureStatus('p', 'ticket-a');
    useBranchStatusStore.getState().markMerged('p', 'ticket-a', 1);
    expect(entry('p', 'ticket-a')!.status!.mergedIntoBase).toBe(true);
  });

  it('a stale PR-list request settling must not deregister the new generation\'s fetch', async () => {
    let releaseOld!: (v: any) => void;
    call.mockImplementationOnce(() => new Promise((r) => { releaseOld = r; }));
    const old = useBranchStatusStore.getState().ensurePulls('p');

    useBranchStatusStore.getState().clearAll();

    // A new workspace happens to reuse the project id and starts its own fetch.
    let releaseNew!: (v: any) => void;
    call.mockImplementationOnce(() => new Promise((r) => { releaseNew = r; }));
    void useBranchStatusStore.getState().ensurePulls('p');
    expect(call).toHaveBeenCalledTimes(2);

    // The OLD request settles. It must not evict the new one's in-flight slot.
    releaseOld([]);
    await old;

    // A third caller must dedupe onto the still-pending new fetch, not start another.
    void useBranchStatusStore.getState().ensurePulls('p');
    expect(call).toHaveBeenCalledTimes(2);
    releaseNew([]);
  });
});

describe('branchStatusStore — listener wiring', () => {
  it('subscribes to pr:linked and branch-status:invalidated, and unsubscribes on teardown', () => {
    const unsubA = vi.fn();
    const unsubB = vi.fn();
    (window as any).server = {
      github: {
        onPrLinked: vi.fn(() => unsubA),
        onBranchStatusInvalidated: vi.fn(() => unsubB),
      },
    };
    const teardown = useBranchStatusStore.getState().setupListeners();
    expect((window as any).server.github.onPrLinked).toHaveBeenCalled();
    expect((window as any).server.github.onBranchStatusInvalidated).toHaveBeenCalled();
    teardown();
    expect(unsubA).toHaveBeenCalled();
    expect(unsubB).toHaveBeenCalled();
  });
});

describe('a PR list load seeds the in-flight merge state', () => {
  const ref = { serverId: null, projectId: 'p1', prNumber: 1 };

  it('repaints a merge that started before this client loaded', async () => {
    // THE reload case: our browser knows nothing, but the server does, and it
    // ships the answer on the PR object every surface already fetches.
    usePrMergeStore.setState({ merges: new Map() });
    call.mockResolvedValue([pull({ number: 1, mergeInFlight: { userId: 'u2', userName: 'Alex', startedAt: 7 } })]);
    await useBranchStatusStore.getState().ensurePulls('p1', { force: true });
    expect(usePrMergeStore.getState().merges.get(prMergeKey(ref))?.serverInFlight)
      .toEqual({ userId: 'u2', userName: 'Alex' });
  });

  it('clears a stale in-flight state when the server reports nobody is merging', async () => {
    usePrMergeStore.setState({ merges: new Map() });
    usePrMergeStore.getState().applyServerState(ref, { userId: 'u2', userName: 'Alex', startedAt: 7 });
    call.mockResolvedValue([pull({ number: 1, mergeInFlight: null })]);
    await useBranchStatusStore.getState().ensurePulls('p1', { force: true });
    expect(usePrMergeStore.getState().merges.get(prMergeKey(ref))).toBeUndefined();
  });

  it('leaves a local merge alone when the source does not report the field', async () => {
    // An older server, or the BE's cross-server listing: no field at all. It
    // must not be read as "nobody is merging" and wipe our own spinner.
    usePrMergeStore.setState({ merges: new Map() });
    usePrMergeStore.getState().begin(ref);
    call.mockResolvedValue([pull({ number: 1 })]);
    await useBranchStatusStore.getState().ensurePulls('p1', { force: true });
    expect(usePrMergeStore.getState().merges.get(prMergeKey(ref))?.localMerging).toBe(true);
  });
});

describe('branchStatusStore — a pushed merge flips the git signals too (the "New PR" flash)', () => {
  // The bug: a PR merged on github.com (or by the in-app button, whose
  // `pr:linked` push beats its own HTTP response) reaches the client as
  // `pr:linked {merged}` while the branch's cached git status still predates
  // the merge — `mergedIntoBase: false, ahead: N`. Read together, that is the
  // "merged, then new commits" verdict, so the header offers a "New PR" button
  // for work that just landed, until the server has fetched origin and pushed
  // `branch-status:invalidated` (seconds later, longer on a slow fetch).
  it('a `merged` push for a tracked branch reads as merged AND in base, with nothing left to open a PR for', async () => {
    bulkEchoes(() => ({ ahead: 2, mergedIntoBase: false }));
    call.mockResolvedValue([pull({ number: 7, state: 'open', headRef: 'ticket-a' })]);
    const s = useBranchStatusStore.getState();
    await Promise.all([s.ensurePulls('p'), s.ensureStatus('p', 'ticket-a'), s.ensureStatus('p', 'ticket-b')]);

    // Both producers of a merged push invalidate the project first (they just
    // moved origin/<base>), so the client is owed a read when the push lands.
    useBranchStatusStore.getState().invalidate({ projectId: 'p', branches: null });
    s.applyPrLinked({ projectId: 'p', branch: 'ticket-a', number: 7, url: 'u', state: 'merged' } as any);

    const byRef = useBranchStatusStore.getState().pulls.get('p')!.byHeadRef;
    const pr = pickHeaderPr(byRef.get('ticket-a'));
    expect(pr?.state).toBe('merged');
    const a = entry('p', 'ticket-a')!.status!;
    expect(a.mergedIntoBase).toBe(true);
    expect(a.ahead).toBe(0);
    expect(a.conflictsWithBase).toBe(false);
    expect(a.mergedIntoBaseAt).not.toBeNull();
    expect(shouldOfferOpenPr(pr, a)).toBe(false);

    // A sibling branch's signals are its own — the push says nothing about them
    // (the server's `branch-status:invalidated` re-measures the whole project).
    const b = entry('p', 'ticket-b')!.status!;
    expect(b.mergedIntoBase).toBe(false);
    expect(b.ahead).toBe(2);
  });

  it('a `merged` push for a branch NOT yet tracked seeds its entry, so its first open paints merged instead of "Checking…"', async () => {
    call.mockResolvedValue([pull({ number: 7, state: 'open', headRef: 'ticket-a' })]);
    const s = useBranchStatusStore.getState();
    await s.ensurePulls('p');

    s.applyPrLinked({ projectId: 'p', branch: 'ticket-a', number: 7, url: 'u', state: 'merged' } as any);

    const a = entry('p', 'ticket-a')!;
    expect(a.status?.mergedIntoBase).toBe(true);
    expect(a.status?.ahead).toBe(0);
    expect(a.fetchedAt).not.toBeNull();
  });

  it('a `merged` push does NOT overwrite a fresh answer the client is not owed a re-read for', async () => {
    // Two projects share the repo: project A's invalidation went out, its
    // re-read landed (real refs: the PR merged into a base that is not this
    // project's, so it is NOT in base), then project B's slow sync finished
    // and the push for A arrived. The measured answer is post-fetch and beats
    // the guess; the flip is a placeholder for a read still owed, not a fact.
    bulkEchoes(() => ({ ahead: 2, mergedIntoBase: false }));
    call.mockResolvedValue([pull({ number: 7, state: 'open', headRef: 'ticket-a', baseRef: 'develop' })]);
    const s = useBranchStatusStore.getState();
    await Promise.all([s.ensurePulls('p'), s.ensureStatus('p', 'ticket-a')]);
    useBranchStatusStore.getState().invalidate({ projectId: 'p', branches: null });
    await vi.waitFor(() => expect(entry('p', 'ticket-a')!.stale).toBe(false)); // the re-read landed

    s.applyPrLinked({ projectId: 'p', branch: 'ticket-a', number: 7, url: 'u', state: 'merged', refsFetched: true } as any);

    expect(pickHeaderPr(useBranchStatusStore.getState().pulls.get('p')!.byHeadRef.get('ticket-a'))?.state).toBe('merged');
    const a = entry('p', 'ticket-a')!;
    expect(a.status!.mergedIntoBase).toBe(false);
    expect(a.status!.ahead).toBe(2);
    expect(a.stale).toBe(false);
  });

  it('a `merged` push WITHOUT `refsFetched` (an older workspace server) flips even over a fresh entry', async () => {
    // Every server image before this build announces the merge BEFORE it
    // fetches, so a fresh-looking entry there is pre-merge by construction.
    // The client ships independently of the fleet: without the field it must
    // do what it did before the gate existed, or the original "New PR" flash
    // comes back on every workspace that has not updated.
    bulkEchoes(() => ({ ahead: 2, mergedIntoBase: false }));
    call.mockResolvedValue([pull({ number: 7, state: 'open', headRef: 'ticket-a' })]);
    const s = useBranchStatusStore.getState();
    await Promise.all([s.ensurePulls('p'), s.ensureStatus('p', 'ticket-a')]);
    expect(entry('p', 'ticket-a')!.stale).toBe(false);

    s.applyPrLinked({ projectId: 'p', branch: 'ticket-a', number: 7, url: 'u', state: 'merged' } as any);

    const a = entry('p', 'ticket-a')!.status!;
    expect(a.mergedIntoBase).toBe(true);
    expect(a.ahead).toBe(0);
    expect(shouldOfferOpenPr(pickHeaderPr(useBranchStatusStore.getState().pulls.get('p')!.byHeadRef.get('ticket-a')), a)).toBe(false);
  });

  it('a REPEATED `merged` push does not erase real divergence measured since the merge', async () => {
    // Merged, then the coder pushed two more commits: the server re-measured
    // and the header rightly offers "New PR". A late/duplicate delivery of the
    // same merge push (webhook retry, second viewer) is not news about the
    // branch's git state and must not knock `ahead` back to 0.
    bulkEchoes(() => ({ ahead: 2, mergedIntoBase: false }));
    call.mockResolvedValue([pull({ number: 7, state: 'merged', headRef: 'ticket-a' })]);
    const s = useBranchStatusStore.getState();
    await Promise.all([s.ensurePulls('p'), s.ensureStatus('p', 'ticket-a')]);

    s.applyPrLinked({ projectId: 'p', branch: 'ticket-a', number: 7, url: 'u', state: 'merged' } as any);

    const a = entry('p', 'ticket-a')!.status!;
    expect(a.mergedIntoBase).toBe(false);
    expect(a.ahead).toBe(2);
    expect(shouldOfferOpenPr(pickHeaderPr(useBranchStatusStore.getState().pulls.get('p')!.byHeadRef.get('ticket-a')), a)).toBe(true);
  });

  it('a `closed` push (or an `open` one) never touches the branch\'s git signals', async () => {
    bulkEchoes(() => ({ ahead: 2, mergedIntoBase: false }));
    call.mockResolvedValue([pull({ number: 7, state: 'open', headRef: 'ticket-a' })]);
    const s = useBranchStatusStore.getState();
    await Promise.all([s.ensurePulls('p'), s.ensureStatus('p', 'ticket-a')]);
    const before = entry('p', 'ticket-a');
    s.applyPrLinked({ projectId: 'p', branch: 'ticket-a', number: 7, url: 'u', state: 'closed' } as any);
    s.applyPrLinked({ projectId: 'p', branch: 'ticket-a', number: 8, url: 'u', state: 'open', isDraft: false });
    expect(entry('p', 'ticket-a')).toBe(before);
  });

  it('the flipped signals are reconciled by the next real read (the server\'s post-fetch invalidation)', async () => {
    bulkEchoes(() => ({ ahead: 2, mergedIntoBase: false }));
    call.mockResolvedValue([pull({ number: 7, state: 'open', headRef: 'ticket-a' })]);
    const s = useBranchStatusStore.getState();
    await Promise.all([s.ensurePulls('p'), s.ensureStatus('p', 'ticket-a')]);
    s.applyPrLinked({ projectId: 'p', branch: 'ticket-a', number: 7, url: 'u', state: 'merged' } as any);

    // The workspace fetched origin and re-measured: the branch is in base for real.
    bulkEchoes(() => ({ ahead: 0, mergedIntoBase: true, mergedIntoBaseAt: 1234 }));
    useBranchStatusStore.getState().invalidate({ projectId: 'p', branches: null });
    await vi.waitFor(() => expect(entry('p', 'ticket-a')!.status!.mergedIntoBaseAt).toBe(1234));
    expect(entry('p', 'ticket-a')!.stale).toBe(false);
  });
});

describe('branchStatusStore — a read issued BEFORE the merge cannot overwrite it', () => {
  /** A bulk mock whose answers are released by hand, in order. */
  function deferredBulk() {
    const pending: Array<{ branches: string[]; resolve: (v: unknown) => void }> = [];
    bulk.mockImplementation((_p: string, branches: string[]) => new Promise((resolve) => {
      pending.push({ branches, resolve });
    }));
    const answer = (i: number, over: Partial<RepoBranchStatus>) => pending[i].resolve({
      statuses: pending[i].branches.map((b) => status(b, over)), unknown: [], conflictsComputedFor: [],
    });
    return { pending, answer };
  }

  it('discards a pre-merge status read that lands after the merge push, and re-reads', async () => {
    // The github.com path as it actually happens: the user merges in another
    // tab and comes back → window focus → a FORCED status read leaves. The
    // workspace answers from pre-merge refs. Meanwhile the merge push arrives
    // and flips the branch, and the server's post-fetch invalidation finds the
    // branch "already in flight" and skips it. Then the old read lands.
    call.mockResolvedValue([pull({ number: 7, state: 'open', headRef: 'ticket-a' })]);
    await useBranchStatusStore.getState().ensurePulls('p');
    const { pending, answer } = deferredBulk();
    const s = useBranchStatusStore.getState();
    const preMergeRead = s.ensureStatus('p', 'ticket-a', { force: true });
    await vi.waitFor(() => expect(pending).toHaveLength(1)); // the coalesced bulk request left

    s.applyPrLinked({ projectId: 'p', branch: 'ticket-a', number: 7, url: 'u', state: 'merged' } as any);
    useBranchStatusStore.getState().invalidate({ projectId: 'p', branches: null });
    expect(pending).toHaveLength(1); // the invalidation did not re-read an in-flight branch

    answer(0, { ahead: 2, mergedIntoBase: false }); // measured before the merge
    await preMergeRead;

    // The stale answer must not win over the merge we KNOW happened…
    const a = entry('p', 'ticket-a')!.status!;
    expect(a.mergedIntoBase).toBe(true);
    expect(a.ahead).toBe(0);
    expect(shouldOfferOpenPr(pickHeaderPr(useBranchStatusStore.getState().pulls.get('p')!.byHeadRef.get('ticket-a')), a)).toBe(false);

    // …and the branch is read AGAIN, so the real post-fetch answer arrives.
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    answer(1, { ahead: 0, mergedIntoBase: true, mergedIntoBaseAt: 1234 });
    await vi.waitFor(() => expect(entry('p', 'ticket-a')!.status!.mergedIntoBaseAt).toBe(1234));
    expect(entry('p', 'ticket-a')!.stale).toBe(false);
  });

  it('discards a read that was in flight when the server invalidated the branch, and re-reads', async () => {
    // Same shape without a merge: an invalidation means the refs moved, so a
    // read issued before it may not reflect them. It is answered again.
    bulkEchoes(() => ({ ahead: 1 }));
    const s = useBranchStatusStore.getState();
    await s.ensureStatus('p', 'ticket-a');
    const { pending, answer } = deferredBulk();
    const read = s.ensureStatus('p', 'ticket-a', { force: true });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    useBranchStatusStore.getState().invalidate({ projectId: 'p', branches: ['ticket-a'] });
    answer(0, { ahead: 1 });
    await read;
    expect(entry('p', 'ticket-a')!.stale).toBe(true);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    answer(1, { ahead: 5 });
    await vi.waitFor(() => expect(entry('p', 'ticket-a')!.status!.ahead).toBe(5));
    expect(entry('p', 'ticket-a')!.stale).toBe(false);
  });

  it('a read issued AFTER the merge push is applied as usual (it measured the new refs)', async () => {
    call.mockResolvedValue([pull({ number: 7, state: 'open', headRef: 'ticket-a' })]);
    bulkEchoes(() => ({ ahead: 2, mergedIntoBase: false }));
    const s = useBranchStatusStore.getState();
    await Promise.all([s.ensurePulls('p'), s.ensureStatus('p', 'ticket-a')]);
    s.applyPrLinked({ projectId: 'p', branch: 'ticket-a', number: 7, url: 'u', state: 'merged' } as any);

    bulkEchoes(() => ({ ahead: 0, mergedIntoBase: true, mergedIntoBaseAt: 1234 }));
    await useBranchStatusStore.getState().ensureStatus('p', 'ticket-a', { force: true });
    expect(entry('p', 'ticket-a')!.status!.mergedIntoBaseAt).toBe(1234);
    expect(entry('p', 'ticket-a')!.stale).toBe(false);
    expect(bulk).toHaveBeenCalledTimes(2); // no gratuitous re-read
  });
});

describe('branchStatusStore — regressions found in the round-2 review', () => {
  it('markMerged for a PR the push already resolved is a no-op — it must not retire the real post-merge read', async () => {
    // The in-app sequence on the merging client: WS `pr:linked {merged}`
    // (flip) → WS invalidation (real re-read issued) → HTTP response →
    // `markMerged`. A second flip here would bump the epoch again and discard
    // the real answer that is about to land, for nothing.
    bulkEchoes(() => ({ ahead: 2, mergedIntoBase: false }));
    call.mockResolvedValue([pull({ number: 7, state: 'open', headRef: 'ticket-a' })]);
    const s = useBranchStatusStore.getState();
    await Promise.all([s.ensurePulls('p'), s.ensureStatus('p', 'ticket-a')]);
    s.applyPrLinked({ projectId: 'p', branch: 'ticket-a', number: 7, url: 'u', state: 'merged' } as any);
    const flipped = entry('p', 'ticket-a')!;

    useBranchStatusStore.getState().markMerged('p', 'ticket-a', 7);
    expect(entry('p', 'ticket-a')).toBe(flipped);
  });

  it('markMerged still flips when the client holds no PR list for the project (nothing says it merged yet)', async () => {
    bulkEchoes(() => ({ ahead: 2, mergedIntoBase: false }));
    const s = useBranchStatusStore.getState();
    await s.ensureStatus('p', 'ticket-a');
    s.markMerged('p', 'ticket-a', 7);
    expect(entry('p', 'ticket-a')!.status!.mergedIntoBase).toBe(true);
  });

  it('a first answer for a never-resolved branch is kept even when superseded — as stale — rather than left spinning', async () => {
    // Hidden tab: the re-read `warm` would issue is skipped, so with the answer
    // discarded the entry would sit at `fetchedAt: null, fetching: true` —
    // "Checking…" — until something else reads. A first answer beats none.
    const pending: Array<(v: unknown) => void> = [];
    bulk.mockImplementation((_p: string, branches: string[]) => new Promise((resolve) => {
      pending.push((over) => resolve({ statuses: branches.map((b) => status(b, over as Partial<RepoBranchStatus>)), unknown: [], conflictsComputedFor: [] }));
    }));
    const s = useBranchStatusStore.getState();
    const read = s.ensureStatus('p', 'ticket-a');
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    useBranchStatusStore.getState().invalidate({ projectId: 'p', branches: ['ticket-a'] });
    const hidden = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      pending[0]({ ahead: 1 });
      await read;
      const a = entry('p', 'ticket-a')!;
      expect(a.fetchedAt).not.toBeNull();
      expect(a.fetching).toBe(false);
      expect(a.status?.ahead).toBe(1);
      expect(a.stale).toBe(true); // still owed a read against the moved refs
    } finally {
      hidden.mockRestore();
    }
  });
});

describe('branchStatusStore — a PR-list read never erases a PR the server just pushed (the dead "New PR" click)', () => {
  // A list read pages through the repo's ENTIRE pull-request history — 21 pages,
  // ~15s on a repo with 1000+ PRs. The 60s poll that left before "New PR"
  // opened the PR used to land after the server's `pr:linked` push and replace
  // the list wholesale, so the new PR vanished and the header went back to
  // "PR merged · new commits" + "New PR" until the NEXT poll a minute later.
  function deferredList() {
    const pending: Array<(list: RepoPullRequest[]) => void> = [];
    call.mockImplementation(() => new Promise((resolve) => { pending.push(resolve); }));
    return pending;
  }

  it('keeps a pushed open PR when a read issued before the push lands after it', async () => {
    call.mockResolvedValue([pull({ number: 7, state: 'merged', headRef: 'ticket-a' })]);
    const s = useBranchStatusStore.getState();
    await s.ensurePulls('p');

    const pending = deferredList();
    const read = s.ensurePulls('p', { force: true }); // the poll, in flight
    await vi.waitFor(() => expect(pending).toHaveLength(1));

    // "New PR" opens #8 and the server pushes it.
    s.applyPrLinked({ projectId: 'p', branch: 'ticket-a', number: 8, url: 'u8', state: 'open', isDraft: false });

    // The poll lands with GitHub's list from before #8 existed.
    pending[0]([pull({ number: 7, state: 'merged', headRef: 'ticket-a' })]);
    await read;

    const pr = pickHeaderPr(useBranchStatusStore.getState().pulls.get('p')!.byHeadRef.get('ticket-a'));
    expect(pr?.number).toBe(8);
    expect(pr?.state).toBe('open');
    expect(shouldOfferOpenPr(pr, { mergedIntoBase: false, ahead: 1 })).toBe(false);
  });

  it('keeps a pushed un-draft when a read issued before it still reports the draft', async () => {
    call.mockResolvedValue([pull({ number: 8, state: 'open', isDraft: true, headRef: 'ticket-a' })]);
    const s = useBranchStatusStore.getState();
    await s.ensurePulls('p');

    const pending = deferredList();
    const read = s.ensurePulls('p', { force: true });
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    s.applyPrLinked({ projectId: 'p', branch: 'ticket-a', number: 8, url: 'u8', state: 'open', isDraft: false });
    pending[0]([pull({ number: 8, state: 'open', isDraft: true, headRef: 'ticket-a' })]);
    await read;

    expect(pickHeaderPr(useBranchStatusStore.getState().pulls.get('p')!.byHeadRef.get('ticket-a'))?.isDraft).toBe(false);
  });

  it('holds a pushed PR through a later read that lags it, and hands over once the list has it', async () => {
    call.mockResolvedValue([pull({ number: 7, state: 'merged', headRef: 'ticket-a' })]);
    const s = useBranchStatusStore.getState();
    await s.ensurePulls('p');
    s.applyPrLinked({ projectId: 'p', branch: 'ticket-a', number: 8, url: 'u8', state: 'open', isDraft: false });

    // Issued after the push, but GitHub's list hasn't caught up: absence is lag
    // (pull requests are never deleted), not news.
    await useBranchStatusStore.getState().ensurePulls('p', { force: true });
    expect(pickHeaderPr(useBranchStatusStore.getState().pulls.get('p')!.byHeadRef.get('ticket-a'))?.number).toBe(8);

    // The list has it now: from here GitHub's answer is the truth for #8 again.
    call.mockResolvedValue([
      pull({ number: 8, state: 'open', headRef: 'ticket-a', title: 'from GitHub' }),
      pull({ number: 7, state: 'merged', headRef: 'ticket-a' }),
    ]);
    await useBranchStatusStore.getState().ensurePulls('p', { force: true });
    expect(pickHeaderPr(useBranchStatusStore.getState().pulls.get('p')!.byHeadRef.get('ticket-a'))?.title).toBe('from GitHub');

    // …so a later close reported by the list is taken, not overruled by the old push.
    call.mockResolvedValue([
      pull({ number: 8, state: 'closed', headRef: 'ticket-a' }),
      pull({ number: 7, state: 'merged', headRef: 'ticket-a' }),
    ]);
    await useBranchStatusStore.getState().ensurePulls('p', { force: true });
    const prs = useBranchStatusStore.getState().pulls.get('p')!.byHeadRef.get('ticket-a')!;
    expect(prs.find((p) => p.number === 8)?.state).toBe('closed');
  });
});

describe('branchStatusStore — a pushed PR from another repository is not this project\'s', () => {
  // An older workspace server names the project by branch alone; branch names are
  // unique only within a project, so the push can carry another repo's PR. Held,
  // it would never retire — this project's list never carries it.
  afterEach(() => useProjectStore.setState({ projects: new Map() }));
  const linkTo = (repoOwner: string, repoName: string) => useProjectStore.setState({
    projects: new Map([['p', { id: 'p', github: { repoOwner, repoName } } as any]]),
  });

  it('ignores a push whose PR url is in a different repo than the project is linked to', async () => {
    linkTo('acme', 'web');
    call.mockResolvedValue([pull({ number: 7, state: 'merged', headRef: 'ticket-a' })]);
    const s = useBranchStatusStore.getState();
    await s.ensurePulls('p');
    s.applyPrLinked({ projectId: 'p', branch: 'ticket-a', number: 12, url: 'https://github.com/acme/api/pull/12', state: 'open', isDraft: false });
    const prs = useBranchStatusStore.getState().pulls.get('p')!.byHeadRef.get('ticket-a')!;
    expect(prs.map((pr) => pr.number)).toEqual([7]);
    expect(useBranchStatusStore.getState().pulls.get('p')!.pushed.size).toBe(0);
  });

  it('applies a push in the project\'s own repo, matched case-insensitively', async () => {
    linkTo('Acme', 'Web');
    await useBranchStatusStore.getState().ensurePulls('p');
    useBranchStatusStore.getState().applyPrLinked({ projectId: 'p', branch: 'ticket-a', number: 12, url: 'https://github.com/acme/web/pull/12', state: 'open', isDraft: false });
    expect(pickHeaderPr(useBranchStatusStore.getState().pulls.get('p')!.byHeadRef.get('ticket-a'))?.number).toBe(12);
  });
});
