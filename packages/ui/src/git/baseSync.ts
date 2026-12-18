import type { BaseBranchSyncResult } from '@runhq/server-protocol';

/**
 * How a merge on GitHub was reconciled into the workspace's LOCAL base branch —
 * the checkout the project's preview serves from. Shared by every surface that
 * fires a merge (web job header, task panel, Git tab; the phone's PR screen) so
 * they agree on which outcomes need the user and what to tell them.
 */

// The failure classification lives in the protocol package — the workspace
// folds the same reports into its registry with the same rule the browser
// store uses, so both must read one definition.
export { BASE_SYNC_FAILED_OUTCOMES, isBaseSyncFailure } from '@runhq/server-protocol';

/** "a.ts", "a.ts and b.ts", "a.ts, b.ts and 3 more" — keeps the note readable
 *  no matter how many files block the merge. */
function listPaths(paths: string[]): string {
  const head = paths.slice(0, 2);
  const rest = paths.length - head.length;
  if (rest > 0) return `${head.join(', ')} and ${rest} more`;
  return head.length === 2 ? `${head[0]} and ${head[1]}` : head[0];
}

/**
 * Full, human-facing explanation of how the local base branch was reconciled
 * after a merge. Returns null for silent no-ops (already current / no local
 * base / not a repo) so they add no UI noise.
 */
export function baseSyncNote(sync: BaseBranchSyncResult | null | undefined): string | null {
  if (!sync) return null;
  const base = sync.baseBranch;
  switch (sync.outcome) {
    case 'fast_forwarded':
      return `Local ${base} fast-forwarded to the merge.`;
    case 'dirty':
      // A dirty checkout on its own does NOT block a fast-forward — the server
      // only reports `dirty` when the merge would overwrite local files (either
      // uncommitted changes to tracked ones, or ignored files git wouldn't have
      // protected at all). Name them: they're the whole reason this can't be
      // automatic, and knowing them is what lets the user stop it recurring.
      return sync.blockedPaths?.length
        ? `Local ${base} wasn't updated: the merge would overwrite your local ${listPaths(sync.blockedPaths)}. Commit, stash, or move ${sync.blockedPaths.length > 1 ? 'them' : 'it'}, then pull to apply the merge.`
        : `Local ${base} has uncommitted changes. Commit or stash them, then pull to apply the merge.`;
    case 'merge_failed':
      // NOT the user's uncommitted work — git itself failed (a required LFS/clean
      // filter that can't run, an interrupted merge, a disk fault). Telling them to
      // "commit or stash" here would send them chasing a problem they don't have.
      return sync.error
        ? `Couldn't update local ${base} — git failed: ${sync.error}`
        : `Couldn't update local ${base} — git failed for a reason unrelated to your uncommitted changes.`;
    case 'checked_out_elsewhere':
      return `Local ${base} is checked out in another worktree. Pull there to apply the merge.`;
    case 'diverged':
      return `Local ${base} has commits not on origin. Pull or rebase manually to apply the merge.`;
    case 'fetch_failed':
      return `Couldn't reach origin to update local ${base}. Pull manually to apply the merge.`;
    case 'deferred_for_deploy':
      return `Local ${base} updates when the deploy running now finishes.`;
    // already_current / no_local_base / not_a_repo: nothing actionable to say.
    default:
      return null;
  }
}

/** Headline for a failed sync, by what moved the base. */
export function baseSyncFailureTitle(
  base: string,
  trigger: 'pr_merged' | 'push' | 'boot' = 'pr_merged',
): string {
  return trigger === 'pr_merged'
    ? `Merged on GitHub — local ${base} wasn't updated`
    : trigger === 'boot'
      ? `${base} moved on GitHub while this workspace was off — local ${base} wasn't updated`
      : `${base} moved on GitHub — local ${base} wasn't updated`;
}
