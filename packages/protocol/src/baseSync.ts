import type { BaseBranchSyncOutcome, BaseBranchSyncResult, BaseBranchSyncedPayload } from './index.js';

/**
 * How one refused fast-forward of a project's LOCAL base branch is told apart
 * from another, and how its several reports are folded into one record.
 *
 * A single move of the base on GitHub reaches the workspace more than once:
 * the UI merge's own HTTP response, the workspace's broadcast of that merge,
 * GitHub's `pull_request` webhook for it, and GitHub's `push` webhook for the
 * commit it made. They race — the push webhook regularly lands before the
 * merge's response — and only some of them know WHICH branch merged, the one
 * whose job can carry out the fix. Both the browser's store and the workspace's
 * registry keep one record per project, and both fold arrivals with the same
 * rule so that attribution can never depend on which report happened to land
 * first.
 */

/**
 * Outcomes where the move landed on GitHub but the local base could NOT be
 * fast-forwarded — the user must act (commit/stash/pull) or the preview keeps
 * serving pre-move code. Everything else is a silent no-op or a success.
 */
export const BASE_SYNC_FAILED_OUTCOMES: ReadonlySet<BaseBranchSyncOutcome> = new Set<BaseBranchSyncOutcome>([
  'dirty',
  'diverged',
  'checked_out_elsewhere',
  'fetch_failed',
  'merge_failed',
]);

export function isBaseSyncFailure(sync: BaseBranchSyncResult | null | undefined): sync is BaseBranchSyncResult {
  return !!sync && BASE_SYNC_FAILED_OUTCOMES.has(sync.outcome);
}

/**
 * Whether a project that opted into auto-sync (`ProjectGithubLink.autoSyncBaseEnabled`)
 * hands THIS refused fast-forward to a coder on its own — the workspace's rule for
 * acting, and the browser's for not raising "Sync in a job" over work already sent.
 *
 * Only a merge that names its branch qualifies: that branch's job is whose work is
 * stuck between GitHub and the local checkout. A push or the boot catch-up names
 * nobody, and no coder is guessed for them. `fetch_failed` is the network, not the
 * checkout — the next move retries the fetch on its own.
 */
export function isAutoSyncableBaseFailure(payload: Pick<BaseBranchSyncedPayload, 'trigger' | 'branch' | 'sync'>): boolean {
  return payload.trigger === 'pr_merged'
    && !!payload.branch
    && isBaseSyncFailure(payload.sync)
    && payload.sync.outcome !== 'fetch_failed';
}

/** What makes two failures "the same problem": base, outcome, the paths in the way, git's reason. */
export function baseSyncFailureKey(sync: BaseBranchSyncResult): string {
  return JSON.stringify([sync.baseBranch, sync.outcome, [...(sync.blockedPaths ?? [])].sort(), sync.error ?? null]);
}

export type BaseSyncFold =
  /** The base is current (or there is nothing to sync): whatever stood is over. */
  | { change: 'cleared'; payload: BaseBranchSyncedPayload }
  /** A failure nobody has been told about yet. */
  | { change: 'new'; payload: BaseBranchSyncedPayload }
  /** The standing failure reported again, from a source that knows no more than we do. */
  | { change: 'same'; payload: BaseBranchSyncedPayload }
  /** The standing failure reported again by a source that knows which branch's
   *  merge caused it: the record now names that branch (and says "merged"). */
  | { change: 'attributed'; payload: BaseBranchSyncedPayload }
  /** The standing failure reported by ANOTHER branch's merge, which ran into
   *  it: that branch is now held back too. The owner (`branch`) is unchanged. */
  | { change: 'joined'; payload: BaseBranchSyncedPayload }
  /** Nothing is wrong, but the move waits: a deploy is running in the checkout
   *  (`deferred_for_deploy`). Applied when it ends — `cleared` or `new` then. */
  | { change: 'deferred'; payload: BaseBranchSyncedPayload };

/**
 * The branches whose merges a failure is holding back from the local base:
 * its owner first, then each merge that joined it, in arrival order.
 */
export function baseSyncHeldBranches(payload: Pick<BaseBranchSyncedPayload, 'branch' | 'mergedBranches'>): string[] {
  const held = payload.branch ? [payload.branch] : [];
  for (const b of payload.mergedBranches ?? []) if (b && !held.includes(b)) held.push(b);
  return held;
}

/**
 * Fold a freshly reported outcome into a project's standing record.
 *
 * The same failure again keeps the record the user already has — headline,
 * files, all of it — with ONE exception: a report that names the merged
 * branch upgrades a record that had none. That branch is where the failure
 * is shown and whose coder the fix goes to; a push webhook that beat the
 * merge response must not leave it unknown, and a push webhook that trails
 * the merge response must not erase it.
 *
 * A report naming a DIFFERENT branch than the owner is another merge that ran
 * into the same refusal: it does not take the failure over (the fix goes to
 * the merge it has stood since), but it joins `mergedBranches` — that job's
 * work is not in the local base either, and its header must say so.
 *
 * `originTip` is not part of the identity (the same unreachable origin is the
 * same failure; re-raising it for every retry would be noise), but it IS the
 * baseline the failure is judged against: `origin/<base>` as the latest failed
 * fetch left it. A repeat carries the newer baseline into the kept record. An
 * origin that moved between two failed fetches, measured against the first,
 * would read as "a fetch got through since" when the latest one did not.
 */
export function foldBaseSyncArrival(
  standing: BaseBranchSyncedPayload | null | undefined,
  incoming: BaseBranchSyncedPayload,
): BaseSyncFold {
  // A sync a running deploy deferred re-measured nothing: a failure already
  // standing (a dirty checkout) still stands — clearing it would hide it until
  // the deploy ends. With none standing, the wait itself is the news.
  if (incoming.sync.outcome === 'deferred_for_deploy') {
    return standing && isBaseSyncFailure(standing.sync)
      ? { change: 'same', payload: standing }
      : { change: 'deferred', payload: incoming };
  }
  if (!isBaseSyncFailure(incoming.sync)) return { change: 'cleared', payload: incoming };
  if (!standing || !isBaseSyncFailure(standing.sync) || baseSyncFailureKey(standing.sync) !== baseSyncFailureKey(incoming.sync)) {
    return { change: 'new', payload: incoming };
  }
  const kept = incoming.sync.originTip !== undefined && incoming.sync.originTip !== standing.sync.originTip
    ? { ...standing, sync: { ...standing.sync, originTip: incoming.sync.originTip } }
    : standing;
  const owned = !kept.branch && incoming.branch
    ? { ...kept, branch: incoming.branch, trigger: incoming.trigger }
    : kept;
  const before = baseSyncHeldBranches(owned);
  const held = baseSyncHeldBranches({ branch: owned.branch, mergedBranches: [...before, ...baseSyncHeldBranches(incoming)] });
  const payload = held.length > before.length ? { ...owned, mergedBranches: held } : owned;
  if (owned !== kept) return { change: 'attributed', payload };
  if (payload !== owned) return { change: 'joined', payload };
  return { change: 'same', payload: kept };
}
