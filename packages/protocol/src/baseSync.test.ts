import { describe, it, expect } from 'vitest';
import { foldBaseSyncArrival, baseSyncFailureKey, isBaseSyncFailure, baseSyncHeldBranches } from './baseSync';
import type { BaseBranchSyncedPayload } from './index';

const dirty = (extra: Partial<BaseBranchSyncedPayload> = {}): BaseBranchSyncedPayload => ({
  projectId: 'p1', trigger: 'push',
  sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['README.md', 'docs/deploy.md'] },
  ...extra,
});

describe('foldBaseSyncArrival', () => {
  it('a success clears whatever stood', () => {
    const ok = dirty({ sync: { baseBranch: 'main', outcome: 'fast_forwarded' } });
    expect(foldBaseSyncArrival(dirty(), ok)).toEqual({ change: 'cleared', payload: ok });
    expect(foldBaseSyncArrival(null, ok)).toEqual({ change: 'cleared', payload: ok });
  });

  // A deploy running in the checkout defers the move (DeferredBaseSyncs): that
  // re-measured nothing, so a standing failure must not be cleared by it.
  it('a sync deferred by a running deploy keeps a standing failure; with none, it is a wait', () => {
    const waiting = dirty({ trigger: 'pr_merged', branch: 'ticket-b', sync: { baseBranch: 'main', outcome: 'deferred_for_deploy', localTip: 'abc' } });
    expect(foldBaseSyncArrival(dirty(), waiting)).toEqual({ change: 'same', payload: dirty() });
    expect(foldBaseSyncArrival(null, waiting)).toEqual({ change: 'deferred', payload: waiting });
  });

  it('a failure with nothing standing, or a different failure, is new', () => {
    expect(foldBaseSyncArrival(null, dirty())).toEqual({ change: 'new', payload: dirty() });
    const other = dirty({ sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['.env'] } });
    expect(foldBaseSyncArrival(dirty(), other)).toEqual({ change: 'new', payload: other });
  });

  it('the same failure from a source that knows no more keeps the standing record as is', () => {
    const standing = dirty({ trigger: 'pr_merged', branch: 'ticket-a' });
    // The push webhook trailing the merge response: same refusal, no branch.
    const fold = foldBaseSyncArrival(standing, dirty());
    expect(fold.change).toBe('same');
    expect(fold.payload).toBe(standing);
    // Blocked-path order is not identity.
    const reordered = dirty({ sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['docs/deploy.md', 'README.md'] } });
    expect(foldBaseSyncArrival(standing, reordered).change).toBe('same');
  });

  it('the same failure from a source that names the merged branch attributes the standing record', () => {
    // The push webhook beat the merge response; the response knows the branch.
    const fold = foldBaseSyncArrival(dirty(), dirty({ trigger: 'pr_merged', branch: 'ticket-a' }));
    expect(fold.change).toBe('attributed');
    expect(fold.payload).toMatchObject({ trigger: 'pr_merged', branch: 'ticket-a', sync: dirty().sync });
  });

  it('a branch once known is never swapped for another by a repeat', () => {
    const standing = dirty({ trigger: 'pr_merged', branch: 'ticket-a' });
    const fold = foldBaseSyncArrival(standing, dirty({ trigger: 'pr_merged', branch: 'ticket-z' }));
    expect(fold.payload.branch).toBe('ticket-a');
  });

  it("another branch's merge running into the standing failure joins it: held back too, owner unchanged", () => {
    // A's merge left local main stuck; B then merged into the same stuck
    // checkout. B's work did not reach local main either, so B's job must say
    // so — but the fix still goes to A, the one it has stood since.
    const standing = dirty({ trigger: 'pr_merged', branch: 'ticket-a' });
    const fold = foldBaseSyncArrival(standing, dirty({ trigger: 'pr_merged', branch: 'ticket-b' }));
    expect(fold.change).toBe('joined');
    expect(fold.payload.branch).toBe('ticket-a');
    expect(fold.payload.trigger).toBe('pr_merged');
    expect(baseSyncHeldBranches(fold.payload)).toEqual(['ticket-a', 'ticket-b']);
    // Reported again (B's broadcast after B's response): nothing more to learn.
    const again = foldBaseSyncArrival(fold.payload, dirty({ trigger: 'pr_merged', branch: 'ticket-b' }));
    expect(again.change).toBe('same');
    expect(again.payload).toBe(fold.payload);
  });

  it('a record read back from the workspace carries every branch it holds back', () => {
    // The browser hydrating after a reload folds the registry's record, which
    // already lists the merges that joined; a partial view must not lose them.
    const local = dirty({ trigger: 'pr_merged', branch: 'ticket-a' });
    const fromRegistry = dirty({ trigger: 'pr_merged', branch: 'ticket-a', mergedBranches: ['ticket-a', 'ticket-b', 'ticket-c'] });
    const fold = foldBaseSyncArrival(local, fromRegistry);
    expect(fold.change).toBe('joined');
    expect(baseSyncHeldBranches(fold.payload)).toEqual(['ticket-a', 'ticket-b', 'ticket-c']);
  });

  it('an owner-less failure attributed by a merge holds that branch back', () => {
    const fold = foldBaseSyncArrival(dirty(), dirty({ trigger: 'pr_merged', branch: 'ticket-a' }));
    expect(baseSyncHeldBranches(fold.payload)).toEqual(['ticket-a']);
    expect(baseSyncHeldBranches(dirty())).toEqual([]);
  });

  it('a repeated fetch_failed stays the same failure but carries the latest baseline', () => {
    // Codex review: the baseline is origin as the LATEST failed fetch left it.
    // Keeping the first one reads an origin that moved between two failures as
    // "a fetch got through since", clearing a failure that still stands.
    const failed = (originTip: string): BaseBranchSyncedPayload => ({
      projectId: 'p1', trigger: 'push', branch: 'ticket-a',
      sync: { baseBranch: 'main', outcome: 'fetch_failed', error: 'Could not resolve host', originTip },
    });
    const fold = foldBaseSyncArrival(failed('a'), failed('b'));
    expect(fold.change).toBe('same');
    expect(fold.payload.sync.originTip).toBe('b');
    expect(fold.payload.branch).toBe('ticket-a');
    // Unchanged: the very same record comes back.
    const standing = failed('a');
    expect(foldBaseSyncArrival(standing, failed('a')).payload).toBe(standing);
  });

  it('keys: same base, outcome, paths and reason', () => {
    expect(baseSyncFailureKey({ baseBranch: 'main', outcome: 'dirty', blockedPaths: ['b', 'a'] }))
      .toBe(baseSyncFailureKey({ baseBranch: 'main', outcome: 'dirty', blockedPaths: ['a', 'b'] }));
    expect(baseSyncFailureKey({ baseBranch: 'main', outcome: 'merge_failed', error: 'lfs' }))
      .not.toBe(baseSyncFailureKey({ baseBranch: 'main', outcome: 'merge_failed', error: 'disk' }));
    expect(isBaseSyncFailure({ baseBranch: 'main', outcome: 'already_current' })).toBe(false);
    expect(isBaseSyncFailure({ baseBranch: 'main', outcome: 'checked_out_elsewhere' })).toBe(true);
  });
});
