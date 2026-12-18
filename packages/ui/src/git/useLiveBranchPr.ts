import { useEffect, useCallback, useRef } from 'react';
import type { RepoPullRequest } from '@runhq/server-protocol';
import { useBranchStatusStore, pickHeaderPr, branchKey } from './branchStatusStore';
import { appForeground } from '../platform/foreground';

/**
 * Backstop refresh cadence for the branch on screen. The instant signals are
 * focus / tab-visibility (you came back from GitHub after merging) and the
 * server's `branch-status:invalidated` / `pr:linked` pushes. This interval only
 * has to cover ref moves the server never observes — above all a coding agent
 * committing inside its worktree, which changes `ahead` with nothing to hook.
 *
 * It is deliberately slower than the old 30s: the server memoises each branch's
 * status against its ref SHAs, so an unchanged branch costs one `rev-parse`, and
 * genuine changes now arrive by push rather than by polling for them.
 */
const POLL_MS = 60_000;

export interface LiveBranchPr {
  /** The branch's live (open) PR, else its most recent resolved PR, else null. */
  pr: RepoPullRequest | null;
  /**
   * Optimistically record that an in-app merge just succeeded, flipping ALL of
   * the branch's signals at once: the PR resolves to `merged`, the branch is now
   * in its base (`mergedIntoBase` → true), there's no conflict, and it carries no
   * unmerged work (`ahead` → 0). Flipping only the PR leaves the stale summary
   * reading "not merged, ahead > 0", which makes the header briefly offer a bogus
   * "New PR" button.
   *
   * Takes the branch it applies to (the one on screen when the merge STARTED), so
   * a merge that resolves after the user switched jobs lands on ITS OWN branch in
   * the project-scoped store — never on whatever job is now in view.
   */
  markMerged: (forBranch: { projectId: string | null | undefined; gitBranch: string | null | undefined; prNumber: number }) => void;
  /**
   * True when every change on the branch is already in its base branch AS
   * ORIGIN HOLDS IT (`origin/<base>`) — including merges done OUTSIDE the in-app
   * button (GitHub UI, `gh`, a pushed cherry-pick) where the GitHub PR can still
   * read as "open". Derived from the workspace's own git by patch equivalence,
   * so it catches the cherry-pick/squash case the GitHub PR state cannot; but a
   * merge that only landed in the LOCAL base and was never pushed does not
   * count, because the buttons this drives act through GitHub.
   * null until known / when there's no branch.
   */
  mergedIntoBase: boolean | null;
  /** When the branch's work landed in base (epoch ms), from the workspace's git. */
  mergedIntoBaseAt: number | null;
  /** Whether merging the branch into its base would conflict (`git merge-tree`). */
  conflictsWithBase: boolean | null;
  /** Commits on the branch its base doesn't have yet — i.e. unmerged work left. */
  ahead: number | null;
  /**
   * True only while the PR list for this project has never loaded. The list is
   * project-wide and fetched once, so this is false for every job after the first.
   */
  prLoading: boolean;
  /**
   * True while the PR list has never loaded AND no read of it has failed — the
   * answer is still on its way.
   *
   * Tells the two reasons the merge controls can be withheld apart, which is
   * the difference between "wait" and "ask again": a list nobody has answered
   * yet is `Checking…`; one whose read FAILED (an unreachable workspace, a
   * broker error) is `Merge status unavailable`, next to the Refresh control.
   * Without the split a workspace that cannot be reached says "Checking…" for
   * as long as the tab is open. A failed read deliberately does NOT settle the
   * entry — settling it would read as "this project has no pull requests" and
   * unlock a header that states exactly that.
   */
  prsPending: boolean;
  /**
   * True only while THIS branch's git signals have never loaded. Re-opening a
   * branch we've seen serves its last-known signals instantly (and revalidates
   * quietly), so this is false — no "Checking…" flash on every open.
   *
   * Drives the neutral "Checking…" placeholder only. To decide whether the merge
   * CONTROLS may render, use {@link mergeControlsReady} — `!statusLoading` alone
   * is not sufficient (a read can settle without producing a status).
   */
  statusLoading: boolean;
  /**
   * Whether it is safe to render the merge-dependent controls (Merge,
   * Already-merged, New PR, merge hint). Requires BOTH inputs to be genuinely
   * known, because each control is unsafe when either is missing:
   *
   * - Without the git signals, `shouldOfferOpenPr(pr, {mergedIntoBase: null,
   *   ahead: null})` is TRUE (`null !== 0`) → a bogus "New PR"; and
   *   `!mergedIntoBase` is TRUE → a Merge button on an already-merged branch.
   * - Without the PR list, `pr` is null, so `shouldOfferOpenPr` offers "New PR"
   *   for a branch that already has an open pull request.
   *
   * Note this is NOT `!statusLoading && !prLoading`: a status read that fails
   * (an old workspace server, a project with no repo folder → 409) settles with
   * `loading: false` but no status, and must still withhold the controls.
   */
  mergeControlsReady: boolean;
  /** Force an immediate re-read of both the PR list and this branch's status. */
  refresh: () => void;
  /**
   * Run the expensive `git merge-tree` conflict probe for this branch, on demand.
   *
   * Deliberately NOT run on open: `conflictsWithBase` is never displayed until a
   * merge fails, where it only decides whether the failure popover can offer
   * "Resolve conflicts in a job" (GitHub's 405 is a catch-all covering conflicts,
   * failing checks, and missing approvals). Call this from the merge-failure path.
   */
  probeConflicts: () => void;
}

/**
 * A thin selector over the project-scoped {@link useBranchStatusStore} for the
 * ONE branch a job/task header is showing.
 *
 * All the caching, request-coalescing, and push handling lives in the store —
 * this hook only declares "I'm looking at this branch, keep it fresh", and reads
 * the answer. That is what makes switching between two jobs instant: the second
 * job's status is already in the store (warmed, or cached from a previous visit),
 * and the store revalidates it in the background instead of blocking the paint.
 */
export function useLiveBranchPr(args: {
  projectId: string | null | undefined;
  gitBranch: string | null | undefined;
}): LiveBranchPr {
  const { projectId, gitBranch } = args;

  const ensurePulls = useBranchStatusStore((s) => s.ensurePulls);
  const ensureStatus = useBranchStatusStore((s) => s.ensureStatus);
  const storeMarkMerged = useBranchStatusStore((s) => s.markMerged);

  // Selecting by identity means a switch to another job re-reads THIS store slice
  // for the new branch — the previous branch's values can never bleed through.
  const pullsEntry = useBranchStatusStore((s) => (projectId ? s.pulls.get(projectId) : undefined));
  const branchEntry = useBranchStatusStore((s) => (
    projectId && gitBranch ? s.branches.get(branchKey(projectId, gitBranch)) : undefined
  ));

  const pr = gitBranch ? pickHeaderPr(pullsEntry?.byHeadRef.get(gitBranch)) : null;
  const status = branchEntry?.status ?? null;

  // "Never loaded" — NOT "currently revalidating". A background re-read of a
  // branch we already have must not re-gate the header.
  const prLoading = !!projectId && pullsEntry?.fetchedAt == null;
  // `stale` on a never-loaded PR list is set by exactly one path: a read that
  // failed. So "never loaded and not known-failed" is the honest definition of
  // "still coming".
  const prsPending = prLoading && !pullsEntry?.stale;
  const statusLoading = !!projectId && !!gitBranch && branchEntry?.fetchedAt == null;
  const mergeControlsReady = !prLoading && status != null;

  // Whether this branch's cached status already CARRIES a conflict answer. Once it
  // does, every subsequent read must ask for it again — a read without
  // `conflictsFor` reports `conflictsWithBase: null` ("not asked"), which would
  // strip the answer the header is relying on. Held in a ref so `refresh` keeps a
  // stable identity and the poll effect doesn't re-subscribe on every change.
  const wantConflicts = branchEntry?.hasConflicts === true;
  const wantConflictsRef = useRef(wantConflicts);
  wantConflictsRef.current = wantConflicts;

  const refresh = useCallback(() => {
    if (!projectId) return;
    void ensurePulls(projectId, { force: true });
    if (gitBranch) void ensureStatus(projectId, gitBranch, { conflicts: wantConflictsRef.current, force: true });
  }, [projectId, gitBranch, ensurePulls, ensureStatus]);

  /**
   * Run the `git merge-tree` conflict probe for this branch, now.
   *
   * Called from the merge-FAILURE path, not on open. The answer is never shown
   * until a merge fails — all it does is decide whether the failure popover can
   * offer "Resolve conflicts in a job" when GitHub's own message is too vague to
   * tell conflicts apart from a failing check or a missing approval. Probing on
   * every job open therefore performed an in-memory merge for a value nobody
   * could see.
   */
  const probeConflicts = useCallback(() => {
    if (!projectId || !gitBranch) return;
    void ensureStatus(projectId, gitBranch, { conflicts: true, force: true });
  }, [projectId, gitBranch, ensureStatus]);

  // Declare interest in this branch. The store dedupes and coalesces, so mounting
  // several headers in one tick still issues a single bulk request.
  useEffect(() => {
    if (!projectId) return;
    void ensurePulls(projectId);
    if (gitBranch) void ensureStatus(projectId, gitBranch, { conflicts: wantConflictsRef.current });
  }, [projectId, gitBranch, ensurePulls, ensureStatus]);

  // Backstop for ref moves the server can't push (an agent committing in its
  // worktree). Skipped while the tab is hidden.
  useEffect(() => {
    if (!projectId || !gitBranch) return;
    const foreground = appForeground();
    const unsubscribe = foreground.subscribe(refresh);
    const interval = setInterval(() => {
      if (!foreground.isHidden()) refresh();
    }, POLL_MS);
    return () => {
      unsubscribe();
      clearInterval(interval);
    };
  }, [projectId, gitBranch, refresh]);

  const markMerged = useCallback((forBranch: { projectId: string | null | undefined; gitBranch: string | null | undefined; prNumber: number }) => {
    if (!forBranch.projectId || !forBranch.gitBranch) return;
    storeMarkMerged(forBranch.projectId, forBranch.gitBranch, forBranch.prNumber);
  }, [storeMarkMerged]);

  return {
    pr,
    markMerged,
    mergedIntoBase: status?.mergedIntoBase ?? null,
    mergedIntoBaseAt: status?.mergedIntoBaseAt ?? null,
    conflictsWithBase: status?.conflictsWithBase ?? null,
    ahead: status?.ahead ?? null,
    prLoading,
    prsPending,
    statusLoading,
    mergeControlsReady,
    refresh,
    probeConflicts,
  };
}
