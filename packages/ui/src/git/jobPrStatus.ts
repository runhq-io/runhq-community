import type { RepoPullRequest } from '@runhq/server-protocol';
import { todoStatusRank } from '@runhq/server-protocol';

/**
 * Colour/semantic tone for the job header's PR pill.
 *
 * `diverged` is the subtle one: the branch's most-recent PR is merged, but new
 * commits have since landed on the branch that aren't in base yet — so the task
 * is NOT fully merged even though its last PR is. See {@link prHeaderStatus}.
 */
export type PrHeaderTone = 'open' | 'merged' | 'closed' | 'diverged';

export interface PrHeaderStatus {
  tone: PrHeaderTone;
  label: string;
}

/**
 * Compute the job header's PR pill (label + tone) from the branch's most-recent
 * PR plus the live branch-merge signals.
 *
 * The tricky case is "merged, then more commits": a branch keeps its merged PR as
 * the most-recent one, so `pr.state` stays `merged` after new work is pushed.
 * Styling that as a plain purple "Merged" pill claims the task is fully merged
 * while the branch has actually diverged again — the very state that surfaces the
 * "New PR" button next to it. `mergedIntoBase !== true && ahead > 0` is exactly
 * that divergence (patch-id says not all branch changes are in base, and there
 * are commits ahead of it), so we demote the pill to a `diverged` tone and spell
 * out that new commits landed since the merge. `mergedIntoBase`/`ahead` unknown
 * (null, e.g. an older server) never trips this — the pill stays plainly merged.
 *
 * The merge *time* comes from `branch.mergedIntoBaseAt` — the workspace git's own
 * record of when the branch's work actually landed in base — in preference to the
 * PR's GitHub `merged_at`. The two coincide for a plain one-PR merge, but diverge
 * the moment the branch lands in base again by any path this PR didn't drive (a
 * later PR the client hasn't re-fetched, a direct push/base-sync, an in-app merge
 * that reused the old PR object): then `pr.mergedAt` is pinned to the *earlier*
 * merge event and reads stale, while the git time tracks the real land. It falls
 * back to `pr.mergedAt` when git has no in-base land time (branch still diverged,
 * a squash/rebase whose tip isn't a base ancestor, or an older server).
 */
export function prHeaderStatus(
  pr: Pick<RepoPullRequest, 'state' | 'mergedAt' | 'closedAt' | 'number'> | null,
  branch: { mergedIntoBase: boolean | null; ahead: number | null; mergedIntoBaseAt?: number | null },
  formatRelativeTime: (ts: number) => string,
): PrHeaderStatus | null {
  const tone = prTone(pr, branch);
  if (!tone || !pr) return null;

  if (tone === 'merged' || tone === 'diverged') {
    const landedAt = branch.mergedIntoBaseAt ?? (pr.mergedAt ? Date.parse(pr.mergedAt) : null);
    const base = landedAt != null ? `Merged ${formatRelativeTime(landedAt)}` : 'Merged';
    return tone === 'diverged' ? { tone, label: `${base} · new commits` } : { tone, label: base };
  }

  if (tone === 'closed') {
    return { tone, label: pr.closedAt ? `Closed ${formatRelativeTime(Date.parse(pr.closedAt))}` : 'Closed' };
  }

  return { tone, label: `PR #${pr.number}` };
}

/**
 * The TONE of {@link prHeaderStatus} on its own — which of the four states the
 * branch's most-recent pull request is in — with none of the wording.
 *
 * Split out because the tone is a FACT about the branch while the label is a
 * sentence about it: the jobs-waiting-to-be-merged count asks the very same
 * question of every job in a project ({@link toneSettlesMerge}) and has neither
 * a formatter to hand nor any use for "Merged 3 days ago". Deriving the labels
 * from this, rather than the two deciding independently, is what keeps the
 * count from ever disagreeing with the pill the row draws.
 */
function prTone(
  pr: Pick<RepoPullRequest, 'state'> | null,
  branch: { mergedIntoBase: boolean | null; ahead: number | null },
): PrHeaderTone | null {
  if (!pr) return null;
  if (pr.state === 'merged') {
    const hasUnmergedWork = branch.mergedIntoBase !== true && (branch.ahead ?? 0) > 0;
    return hasUnmergedWork ? 'diverged' : 'merged';
  }
  if (pr.state === 'closed') return 'closed';
  return 'open';
}

/** The compact form of {@link prHeaderStatus} a dense list row can carry. */
export interface JobRowPrStatus {
  tone: PrHeaderTone;
  /**
   * The row's accessible name — what a screen reader announces and what the
   * tooltip's badge reads. It must carry the ACTIONABLE meaning on its own:
   * "Merged" for a diverged branch would tell a non-hovering user the opposite
   * of what the header says, so divergence is spelled out here rather than
   * living only in `title`.
   */
  label: string;
  /**
   * The full header-grade phrase, for the row's tooltip.
   *
   * A sidebar row is icon-ONLY: it carries no visible text of its own, not even
   * an open PR's number. A job row's job is to be scannable — the name is the
   * thing being read, and every character of indicator text competes with it for
   * a width that is already short. Colour + glyph answer the question the row
   * exists to answer ("is there a PR, did it land, did review pass"); the number
   * is not something you act on FROM the row — you act on it by opening the job,
   * which is one click away — so it lives here, in the tooltip, where it costs
   * the row nothing.
   */
  title: string;
}

/** What the header's `AlreadyMergedChip` says, so the row says the same thing. */
export const ALREADY_MERGED_LABEL = 'Already merged';
const ALREADY_MERGED_TITLE =
  "This branch's changes are already in the base branch — nothing left to merge.";

/**
 * Whether a tone asserts the branch's work LANDED in base.
 *
 * The semantic counterpart of `JobRowBadges`' `toneDrawsMergeGlyph` (which asks
 * the icon table the same question about the GLYPH). Both are wanted: the row
 * dedupes a repeated picture, and the header dedupes a repeated CLAIM — a task
 * at `merged`/`deployed:*` already tells the user the branch landed. They are
 * held to the same answer by a test, so a tone added later cannot mean one
 * thing to the row and another to the header.
 */
export const toneAssertsMerged = (tone: PrHeaderTone): boolean =>
  tone === 'merged' || tone === 'diverged';

/**
 * Whether a verdict SETTLES the branch's merge question — i.e. there is no
 * merge decision left for a person to make.
 *
 * Deliberately NOT {@link toneAssertsMerged}, which is the neighbouring but
 * different question "did the work land". The two split on `diverged`: a branch
 * whose PR merged and which has since been pushed to did land, and still holds
 * work nobody has merged, so its question is very much open — the header offers
 * "New PR" for exactly that.
 *
 * - `merged` (including the row's "Already merged") — in base, nothing to do.
 * - `closed` — the pull request was abandoned. Closing it IS the merge decision,
 *   and the linked task deliberately keeps whatever status it had (the BE never
 *   rewinds a task on `pull_request.closed`), so nothing else will ever take
 *   such a job out of a "waiting to be merged" count.
 * - `open` / `diverged` — a decision is still owed.
 *
 * This is what {@link isJobWaitingToMerge} counts by, so the pill's number, the
 * strip that narrows the Jobs list to it, and the verdict each row draws are
 * one answer rather than three.
 */
export const toneSettlesMerge = (tone: PrHeaderTone): boolean =>
  tone === 'merged' || tone === 'closed';

/**
 * Whether a branch has NOTHING to merge: no pull request, and not one commit
 * of its own that base lacks (`ahead === 0` — the server counts only the
 * branch's own commits, never the unpushed base commits it was cut on top of).
 *
 * The other way a branch's merge question is settled, and the one no PR tone
 * can express, since there is no PR. It is the header's "Not mergeable yet —
 * the coder hasn't pushed any commits" state ({@link shouldShowMergeHint}):
 * no Merge, no Open PR, nothing a person could decide. Reported as a job in
 * "waiting to be merged" whose work went straight onto the shared checkout,
 * leaving its own branch empty.
 *
 * Needs the PR list for the same reason `branchAlreadyMerged` does — an
 * unloaded list cannot say "no PR" — and a measured `ahead`: unknown is not 0.
 */
export function branchHasNothingToMerge(
  pr: Pick<RepoPullRequest, 'state'> | null,
  branch: { ahead: number | null },
  prsLoaded: boolean,
): boolean {
  return prsLoaded && !pr && branch.ahead === 0;
}

/**
 * The row's "the branch is already in base" case — a fact about GIT, not about
 * the pull request, which is why {@link prTone} cannot see it.
 *
 * It DOES need the PR list, unlike a PR we positively hold: the verdict is the
 * header's `AlreadyMergedChip`, which gates on `mergeControlsReady`. Claiming it
 * early announces "Already merged" for a branch whose PR turns out to be CLOSED,
 * and if the request keeps failing the row never takes it back.
 */
function branchAlreadyMerged(
  pr: Pick<RepoPullRequest, 'state'> | null,
  branch: { mergedIntoBase: boolean | null },
  prsLoaded: boolean,
): boolean {
  return prsLoaded && branch.mergedIntoBase === true && (!pr || pr.state === 'open');
}

/**
 * The TONE a job row would draw for a branch — {@link jobRowPrStatus} with none
 * of the wording, and `null` where that returns null.
 *
 * For callers that need the verdict as a FACT rather than as a badge: the
 * jobs-waiting-to-be-merged count asks it of every job in a project, has no
 * relative-time formatter to hand, and would only throw the labels away. It is
 * the same function underneath, so a count derived from it cannot contradict
 * the badge the row next to it draws.
 */
export function jobRowPrTone(
  pr: Pick<RepoPullRequest, 'state'> | null,
  branch: { mergedIntoBase: boolean | null; ahead: number | null },
  prsLoaded: boolean,
): PrHeaderTone | null {
  // What the list is needed for is ABSENCE. A `pr` we positively hold is
  // knowledge however it got here — `pr:linked` is an authoritative push and can
  // land before the list request, or after it has permanently failed (in which
  // case `fetchedAt` stays null forever) — and the header shows such a PR at
  // once. Waiting for the list here would hide a pull request we know about.
  if (!pr && !prsLoaded) return null;
  if (branchAlreadyMerged(pr, branch, prsLoaded)) return 'merged';
  return prTone(pr, branch);
}

/**
 * The job-list counterpart of {@link prHeaderStatus}: the same verdict, sized
 * for a sidebar row.
 *
 * It DELEGATES to `prHeaderStatus` rather than re-deriving anything, so the row
 * and the header can never disagree about a branch — including the subtle
 * "merged, then more commits" case, which reads as a plain purple "Merged" in
 * neither place.
 *
 * The one thing it must add on top is the case `prHeaderStatus` cannot see,
 * because it is a fact about GIT rather than about the pull request: a branch
 * whose changes are ALREADY IN ITS BASE while its PR still reads "open" (a
 * cherry-pick, a squash, a local merge, or GitHub's PR object simply lagging),
 * or with no PR at all. The header answers that with `AlreadyMergedChip`; a row
 * that answered "PR open" — or, with no PR, said nothing whatsoever — would send
 * the user to open the job just to discover the work had landed, which is the
 * exact friction this indicator exists to remove. The condition mirrors the
 * header's own: `mergedIntoBase === true && (!pr || pr.state === 'open')`.
 *
 * Returns null when there is neither a pull request nor a landed branch: a job
 * whose work isn't up for review yet has nothing to say here, and an empty slot
 * is the honest answer (its runtime + lifecycle indicators already cover where
 * it is).
 */
export function jobRowPrStatus(
  pr: Pick<RepoPullRequest, 'state' | 'mergedAt' | 'closedAt' | 'number'> | null,
  branch: { mergedIntoBase: boolean | null; ahead: number | null; mergedIntoBaseAt?: number | null },
  formatRelativeTime: (ts: number) => string,
  /**
   * Whether the project's PR list has actually loaded. REQUIRED, and deliberately
   * not defaulted: a caller that can't answer it must not be silently told "yes".
   * A null `pr` means two different things before and after the list lands, and
   * only one of them ("loaded, this branch has none") licenses a verdict.
   */
  prsLoaded: boolean,
): JobRowPrStatus | null {
  if (!pr && !prsLoaded) return null;

  if (branchAlreadyMerged(pr, branch, prsLoaded)) {
    return { tone: 'merged', label: ALREADY_MERGED_LABEL, title: ALREADY_MERGED_TITLE };
  }

  const status = prHeaderStatus(pr, branch, formatRelativeTime);
  if (!status || !pr) return null;

  if (status.tone === 'open') {
    return { tone: 'open', label: 'PR open', title: `Pull request #${pr.number} is open` };
  }
  return {
    tone: status.tone,
    label: status.tone === 'diverged' ? 'PR merged · new commits' : status.tone === 'closed' ? 'PR closed' : 'PR merged',
    title: status.label,
  };
}

/**
 * Whether the JOB HEADER should show the branch's PR verdict beside the
 * task-status dropdown.
 *
 * The header used to carry a PR pill of its own and it was removed as pure
 * repetition: the BE advances a task to `merged` the moment its PR lands, so a
 * merged PR put a purple "Merged" on each side of the header. That reasoning
 * holds for ONE round of work — and a task can have several. A follow-up branch
 * whose PR is opened puts the task back to `done` (see `taskStatusForPrStep`),
 * while the job's own branch keeps the merged PR it landed with. The job list
 * draws that branch verdict as the row's glyph; with the header silent, the same
 * job then read "Merged" in the list and "Done" in the header, which is the
 * contradiction this predicate exists to remove.
 *
 * So the verdict is shown exactly when the rest of the header does NOT already
 * say it:
 * - `open` — the Merge button and the audit chip beside it are the open-PR
 *   affordances, in more actionable words than a pill.
 * - "Already merged" (a branch in base with no merged PR) — the header's own
 *   {@link ALREADY_MERGED_LABEL} chip is that verdict; two would be one too many.
 * - A landed verdict (`merged`/`diverged`, see {@link toneAssertsMerged}) while
 *   the task status ALREADY claims the work landed — `merged` and every
 *   `deployed:*` outrank it — is the second "Merged" badge the pill was deleted
 *   for. A diverged branch is told apart from a plainly merged one, as before,
 *   by the "New PR" button.
 * - `closed` is always shown: no task status implies an abandoned pull request,
 *   so a "Done"/"Merged" task beside a closed PR is a contradiction worth seeing.
 */
export function shouldShowHeaderPrVerdict(
  verdict: JobRowPrStatus | null,
  taskStatus: string,
  environments: { id: string }[] = [],
): boolean {
  if (!verdict) return false;
  if (verdict.tone === 'open') return false;
  if (verdict.label === ALREADY_MERGED_LABEL) return false;
  if (toneAssertsMerged(verdict.tone)) {
    return todoStatusRank(taskStatus, environments) < todoStatusRank('merged', environments);
  }
  return true;
}

/**
 * Whether the job header should offer to open a pull request (the "Open PR" /
 * "New PR" button), given the branch's most-recent PR plus the live branch-merge
 * signals. Single source of truth so the button can never contradict the header
 * pill: a plainly-"Merged" pill must NOT sit next to a "New PR" button.
 *
 * Rules:
 * - Never while a *live* (open) PR already exists — that's the Merge button's job.
 * - Never once every branch change is already in base (`mergedIntoBase === true`).
 * - When a PR has already run its course (merged/closed), only offer a *new* one
 *   with POSITIVE evidence of unmerged commits: `(ahead ?? 0) > 0` — exactly the
 *   {@link prHeaderStatus} "diverged" condition, so pill and button agree. An
 *   unknown `ahead` (null: branch deleted after merge, or an older server with no
 *   branch-summary endpoint) is NOT evidence, so it yields no bogus "New PR"
 *   button that would only dead-end on "nothing to open a PR for".
 * - When NO PR has ever existed, never block the very first one on a slow or
 *   unavailable summary: offer it unless the branch is definitively at `ahead 0`
 *   (nothing committed yet).
 */
export function shouldOfferOpenPr(
  pr: Pick<RepoPullRequest, 'state'> | null,
  branch: { mergedIntoBase: boolean | null; ahead: number | null },
): boolean {
  if (pr?.state === 'open') return false;
  if (branch.mergedIntoBase === true) return false;
  if (pr) return (branch.ahead ?? 0) > 0;
  return branch.ahead !== 0;
}

/**
 * Whether the header should show the "Not mergeable yet" status hint — the
 * actionable explanation that fills the states where every other PR affordance
 * is silent: a git branch with nothing pushed to merge OR to open a PR for.
 *
 * It is the exact COMPLEMENT of the other affordances, so it can never sit
 * beside one:
 * - A LIVE (open) PR → the Merge button is the affordance.
 * - Branch already fully in base (`mergedIntoBase === true`) → AlreadyMergedChip.
 * - Branch has unmerged commits to open a PR for → the "Open PR" button.
 * - The branch's position already stated elsewhere in the same header
 *   (`statedElsewhere`, today the PR verdict chip) → that statement stands.
 *
 * A RESOLVED pull request is not one of those. It used to be — the rule was
 * "any PR at all means something else covers this" — and that is how a
 * CONTINUED job lost its explanation: resuming re-cuts the branch from the
 * fresh base, so it carries a merged PR, nothing ahead and no landing of its
 * own, and the Merge button, the Already-merged chip and the "New PR" button
 * are all correctly withheld. What the merged PR covers is the round that
 * already shipped; about this one it says nothing, and the merge slot went
 * blank — which reads as a Merge button that was removed.
 */
export function shouldShowMergeHint(
  pr: Pick<RepoPullRequest, 'state'> | null,
  branch: { mergedIntoBase: boolean | null; ahead: number | null },
  statedElsewhere = false,
): boolean {
  if (pr?.state === 'open') return false;
  if (branch.mergedIntoBase === true) return false;
  if (shouldOfferOpenPr(pr, branch)) return false;
  if (statedElsewhere) return false;
  return true;
}
