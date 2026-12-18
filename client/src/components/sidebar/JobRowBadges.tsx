/**
 * The trailing indicator on a job row: the pin, if the user set one, and then
 * ONE glyph for how far the job's work has got.
 *
 * It began as a group. The PR verdict, the AI-review verdict and the ticket
 * lifecycle were each added on their own and each drew its own glyph, so on a
 * busy project every finished row wore three of them — purple merge, green
 * shield, rocket — three icons per row where one status icon
 * (merged/deployed/etc) says what matters. A row's job is to be scannable, and three
 * glyphs competing with the name for a width that is already short defeat it.
 *
 * So the row now draws the single most ADVANCED fact it knows:
 *
 *   deployed ticket  →  the rocket, tinted per environment
 *   pull request     →  its verdict (open / merged / diverged / closed / already merged)
 *   ticket only      →  its lifecycle stage
 *
 * and everything the glyph does not say — the PR number, the review verdict,
 * the ticket stage a merge superseded — moves into that glyph's tooltip and an
 * sr-only span. Nothing the row used to know is lost; it stops being drawn.
 *
 * One component decides all of it because the facts are not independent: a
 * ticket reaches `merged` BECAUSE its PR merged, so "PR merged" and "ticket
 * merged" are one event, and only something that sees both answers at once can
 * refuse to say it twice. Every value is read from the project-scoped caches
 * (`branchStatusStore` / `prAuditStore` / the todo store) that
 * {@link useJobListGitStatus} keeps fresh for the whole list, so rendering one
 * of these per row costs no requests at all.
 */

import React from 'react';
import { Pin, type LucideIcon } from 'lucide-react';
import { jobRowGlyphSource } from '@runhq/ui';
import { useBranchStatusStore, branchKey, pickHeaderPr } from '../../stores/branchStatusStore';
import { useProjectPrAudits } from '../../stores/prAuditStore';
import { jobRowPrStatus, type JobRowPrStatus } from '../jobPrStatus';
import { PR_TONE, toneDrawsMergeGlyph } from '../github/PrVerdictChip';
import { formatRelativeTime } from '../../utils/relativeTime';
import { prAuditRowTooltip } from '../github/PrAuditBadge';
import { useAuditFixActivity } from '../github/auditFixActivity';
import { InstantTooltip, jobStatusTooltip, useJobLifecycle, type JobLifecycleVisual } from './jobListParts';

// The PR verdict's colours and glyph are shared with the job header's chip, so
// the row and the header can never draw the same branch differently. See
// {@link PrVerdictChip}.
export { toneDrawsMergeGlyph };

const PIN_BADGE_CLASS = 'bg-amber-500/15 text-amber-300 border-amber-500/30';

/** A row's pull-request verdict, plus the PR number its audit is keyed by. */
export interface JobRowPr {
  status: JobRowPrStatus;
  prNumber: number | null;
}

/**
 * The row's PR verdict, read from the shared caches.
 *
 * The verdict itself is {@link jobRowPrStatus}, which delegates to the very
 * function the job header uses, so a row can never contradict the header it
 * opens. Cheap: every value is a selector over an already-warm store, and no
 * code path here issues a request.
 */
export function useJobRowPr(
  projectId: string | null | undefined,
  gitBranch: string | null | undefined,
): JobRowPr | null {
  const pr = useBranchStatusStore((s) => (
    projectId && gitBranch ? pickHeaderPr(s.pulls.get(projectId)?.byHeadRef.get(gitBranch)) : null
  ));
  const branch = useBranchStatusStore((s) => (
    projectId && gitBranch ? s.branches.get(branchKey(projectId, gitBranch))?.status ?? null : null
  ));
  // "The PR list hasn't loaded" and "this branch has no PR" both read as a null
  // `pr`; only the second is an answer. See {@link jobRowPrStatus}.
  const prsLoaded = useBranchStatusStore((s) => (
    projectId ? s.pulls.get(projectId)?.fetchedAt != null : false
  ));

  const status = jobRowPrStatus(
    pr,
    {
      mergedIntoBase: branch?.mergedIntoBase ?? null,
      ahead: branch?.ahead ?? null,
      mergedIntoBaseAt: branch?.mergedIntoBaseAt ?? null,
    },
    formatRelativeTime,
    prsLoaded,
  );
  // Neither a pull request nor a landed branch → nothing to report here.
  return status ? { status, prNumber: pr?.number ?? null } : null;
}

/**
 * One thing the row knows: the pill label, the pill's palette, and the phrase
 * beside it. The drawn fact's `label` is also the glyph's accessible name.
 */
interface RowFact {
  label: string;
  badgeClass: string;
  detail: string;
}

/**
 * The row's AI-review verdict as a fact for the tooltip.
 *
 * Audits are keyed by PR, so a merged/closed PR keeps showing the verdict it
 * was reviewed under — which is exactly the record you want when scanning for
 * what shipped without a passing review. A branch that landed with no PR at all
 * was never reviewed, and has nothing to show. The fix-round activity is read
 * ONCE here for the words: a 'fixing' audit only means the findings were
 * dispatched, and "is it running?" must have one answer. See auditFixActivity.
 */
function useJobRowAudit(projectId: string | null | undefined, prNumber: number | null): RowFact | null {
  const { byPr } = useProjectPrAudits(projectId);
  const audit = prNumber != null ? byPr.get(prNumber) : undefined;
  const fixActivity = useAuditFixActivity(audit);
  const tip = prAuditRowTooltip(audit, false, fixActivity);
  return tip ? { label: tip.label, badgeClass: tip.badgeClass, detail: tip.title } : null;
}

/** The glyph the row draws for its leading fact. */
interface RowGlyph {
  Icon: LucideIcon;
  colorClass: string | null;
  color: string | null;
}

const lifecycleFact = (l: JobLifecycleVisual): RowFact => ({ label: l.label, badgeClass: l.badgeClass, detail: '' });
const lifecycleGlyph = (l: JobLifecycleVisual): RowGlyph => ({ Icon: l.Icon, colorClass: l.colorClass, color: l.color });
const prFact = (pr: JobRowPr): RowFact => ({ label: pr.status.label, badgeClass: PR_TONE[pr.status.tone].badgeClass, detail: pr.status.title });
const prGlyph = (pr: JobRowPr): RowGlyph => ({ Icon: PR_TONE[pr.status.tone].Icon, colorClass: PR_TONE[pr.status.tone].colorClass, color: null });

/**
 * Decide what the row draws and what it only says on hover.
 *
 * Pure so the ranking is one readable place. Priority is the pipeline order —
 * a fact further along outranks the ones it followed from:
 *
 *   1. A DEPLOYED ticket. Deploy is the last stage, and a job whose work is
 *      live is told apart from one whose PR merely merged.
 *   2. The PR verdict. It is live git truth and distinguishes states the ticket
 *      status flattens (`diverged`, `closed`, "already merged" under an open
 *      PR), so it outranks every ticket stage up to and including `merged`.
 *   3. The ticket stage, when the row has no PR verdict — the only thing that
 *      then knows where the work is.
 *
 * With ONE exception, which is where the pipeline metaphor breaks: a task can
 * go BACK. A verdict that asserts the branch landed describes a round of work
 * that is over, and a task found at an UNFINISHED stage beside it
 * ({@link isUnfinishedStatus} — the stages no merge ever rewinds a task to) is
 * reporting the round that is happening NOW. So a landed verdict yields to it,
 * and the row answers "how far has this got?" about the current round instead
 * of the previous one. `done`/`reviewed` are excluded on purpose: those are
 * stages a merge advances THROUGH, so a task sitting at one under a landed
 * branch is the lifecycle lagging the merge, and the merge is still the later
 * news. Unresolved verdicts (`open`, `closed`) never yield — an open PR is
 * this round's, and a closed one is news no task stage carries.
 *
 * The review verdict is never drawn: it is a fact ABOUT the PR and reads right
 * after it. The remaining facts follow the leader in the same order, minus one
 * repetition: a `merged` ticket beside a PR that already drew the merge glyph
 * is the same event twice (the PR-merge webhook is what set the status), and a
 * `diverged` PR — "Merged · new commits" — restates it too. Any OTHER ticket
 * stage beside a PR verdict stays: `reviewed` under a merged PR is a stage the
 * merge superseded, `merged` under a closed PR is a contradiction worth seeing.
 */
export function rankJobRowFacts(
  pr: JobRowPr | null,
  audit: RowFact | null,
  lifecycle: JobLifecycleVisual | null,
): { glyph: RowGlyph; facts: RowFact[] } | null {
  const prFacts = pr ? [prFact(pr), ...(audit ? [audit] : [])] : [];
  const ticketRepeatsPr = pr != null && lifecycle?.status === 'merged' && toneDrawsMergeGlyph(pr.status.tone);
  const ticketFacts = lifecycle && !ticketRepeatsPr ? [lifecycleFact(lifecycle)] : [];

  // The landed verdict is about the PREVIOUS round; the reopened stage is this
  // one. See the exception in this function's doc comment.
  // WHICH fact leads is the shared rule (the app's job row asks it too).
  switch (jobRowGlyphSource(pr?.status.tone ?? null, lifecycle)) {
    case 'lifecycle':
      return lifecycle!.deployed || pr
        ? { glyph: lifecycleGlyph(lifecycle!), facts: [...ticketFacts, ...prFacts] }
        : { glyph: lifecycleGlyph(lifecycle!), facts: ticketFacts };
    case 'pr':
      return { glyph: prGlyph(pr!), facts: [...prFacts, ...ticketFacts] };
    default:
      return null;
  }
}

/**
 * The user's own mark on the row. Unlike every other indicator here it is not
 * derived from git or the ticket, so it is the one glyph that sits BESIDE the
 * status glyph rather than competing with it, and it reads first: "keep this
 * job, whatever the automation decides" — the deployed-jobs reaper and the
 * post-deploy auto-close both skip a pinned job.
 */
const JobPinBadge: React.FC = () => (
  <InstantTooltip label={jobStatusTooltip('Pinned', PIN_BADGE_CLASS, 'Never closed automatically')}>
    <Pin className="shrink-0 w-3.5 h-3.5 text-amber-400" aria-label="Pinned" role="img" />
  </InstantTooltip>
);

/** Every fact the row knows, one pill-led line each, in rank order. */
const rowTooltip = (facts: RowFact[]): React.ReactNode => (
  <span className="flex flex-col gap-1">
    {facts.map((f, i) => (
      <React.Fragment key={i}>{jobStatusTooltip(f.label, f.badgeClass, f.detail)}</React.Fragment>
    ))}
  </span>
);

/** What a screen reader hears after the glyph's own name. */
const spokenFacts = (facts: RowFact[]): string =>
  facts
    .map((f, i) => (i === 0 ? f.detail : f.detail ? `${f.label}: ${f.detail}` : f.label))
    .filter(Boolean)
    .join('. ');

export const JobRowBadges: React.FC<{
  projectId: string | null | undefined;
  gitBranch: string | null | undefined;
  todoId: string | null;
  /** The job's `pinnedAt` is non-null. */
  pinned?: boolean;
}> = ({ projectId, gitBranch, todoId, pinned = false }) => {
  const pr = useJobRowPr(projectId, gitBranch);
  const audit = useJobRowAudit(projectId, pr?.prNumber ?? null);
  const lifecycle = useJobLifecycle(todoId, projectId);
  const ranked = rankJobRowFacts(pr, audit, lifecycle);

  return (
    <>
      {pinned && <JobPinBadge />}
      {ranked && (
        <InstantTooltip label={rowTooltip(ranked.facts)}>
          <span className={`shrink-0 inline-flex ${ranked.glyph.colorClass ?? ''}`}>
            <ranked.glyph.Icon
              className="w-3.5 h-3.5"
              style={ranked.glyph.color ? { color: ranked.glyph.color } : undefined}
              aria-label={ranked.facts[0].label}
              role="img"
            />
            {/* The row is glyph-only — that is the point — but the facts it no
                longer draws must not fall out of reach of anyone not using a
                mouse: `InstantTooltip` mounts on `onMouseEnter` alone, so
                keyboard and screen-reader users have no way to hover it. This
                keeps every fact in the accessibility tree at zero visual cost.
                The leader's label is already the glyph's accessible name, so
                only its detail is repeated here. */}
            <span className="sr-only">{spokenFacts(ranked.facts)}</span>
          </span>
        </InstantTooltip>
      )}
    </>
  );
};
