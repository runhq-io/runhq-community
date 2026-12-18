/**
 * How a branch's pull-request verdict LOOKS, wherever it is shown.
 *
 * The verdict itself — every word of it — is {@link jobRowPrStatus} in
 * `jobPrStatus.ts`, so the wording is unit-tested next to the rule it describes.
 * This module owns only its presentation: the colour and glyph per tone, and the
 * header's chip. It exists as its own module because two surfaces draw the same
 * verdict and must not drift apart: the job list's row glyph
 * ({@link JobRowBadges}) and the job header's chip below. A row that draws a
 * purple merge glyph while the header beside it says something else is exactly
 * the bug this shared palette prevents.
 */

import React from 'react';
import { GitMerge, GitPullRequest, XCircle, type LucideIcon } from 'lucide-react';
import type { JobRowPrStatus, PrHeaderTone } from '../jobPrStatus';

/**
 * Presentation per tone: colour and glyph only.
 *
 * `badgeClass` is the notification-pill palette — worn by the row's tooltip
 * badge and by the header chip, which IS a pill; `colorClass` tints a bare glyph
 * on a list row. The same split `TODO_LIFECYCLE` makes, so the PR and lifecycle
 * indicators read as one family.
 */
export const PR_TONE: Record<PrHeaderTone, { badgeClass: string; colorClass: string; Icon: LucideIcon }> = {
  open:     { badgeClass: 'bg-green-500/15 text-green-300 border-green-500/30',   colorClass: 'text-green-400',  Icon: GitPullRequest },
  merged:   { badgeClass: 'bg-purple-500/15 text-purple-300 border-purple-500/30', colorClass: 'text-purple-400', Icon: GitMerge },
  diverged: { badgeClass: 'bg-amber-500/15 text-amber-300 border-amber-500/30',   colorClass: 'text-amber-400',  Icon: GitMerge },
  closed:   { badgeClass: 'bg-red-500/15 text-red-300 border-red-500/30',         colorClass: 'text-red-400',    Icon: XCircle },
};

/**
 * Whether this tone draws the MERGE glyph.
 *
 * Asked of the `PR_TONE` table rather than of a hand-written list of tones,
 * because what is being deduped is the glyph, not the verdict: `merged` and
 * `diverged` are different verdicts that happen to share `GitMerge`, and a tone
 * added later that reuses it must be covered without anyone remembering to
 * update a second list. Colour is what separates those two on the row.
 */
export const toneDrawsMergeGlyph = (tone: PrHeaderTone): boolean => PR_TONE[tone].Icon === GitMerge;

/**
 * The job header's pull-request verdict, as a chip beside the task-status
 * dropdown.
 *
 * WHEN it is shown is `shouldShowHeaderPrVerdict`, not this component — the
 * header carries the task's status, and a verdict that status already implies
 * would be the duplicate "Merged" badge the old PR pill was deleted for.
 *
 * The words are the row's (`verdict.label` / `verdict.title`) verbatim, so the
 * job list and the job header say the same thing about the same branch. They are
 * deliberately PR-scoped ("PR merged", never a bare "Merged"): read next to a
 * task-status chip that may legitimately say something else, the chip has to
 * name which of the two it is talking about.
 *
 * Sized and shaped like its neighbours (`AlreadyMergedChip`, the audit chip):
 * glyph always, words from `sm` up, so a narrow header keeps the colour + glyph
 * and spends no width on text.
 */
export const PrVerdictChip: React.FC<{ verdict: JobRowPrStatus }> = ({ verdict }) => {
  const { badgeClass, Icon } = PR_TONE[verdict.tone];
  return (
    <span
      title={verdict.title}
      aria-label={verdict.label}
      role="img"
      className={`flex items-center gap-1 text-xs px-1.5 py-1 rounded border shrink-0 ${badgeClass}`}
    >
      <Icon className="w-3 h-3" />
      <span className="hidden sm:inline">{verdict.label}</span>
    </span>
  );
};
