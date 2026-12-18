import { describe, it, expect } from 'vitest';
import {
  prHeaderStatus, jobRowPrStatus, jobRowPrTone, shouldOfferOpenPr, shouldShowMergeHint,
  shouldShowHeaderPrVerdict, toneAssertsMerged, toneSettlesMerge, type PrHeaderTone,
} from './jobPrStatus';

// Deterministic stub so tests don't depend on wall-clock relative formatting.
const rel = (ts: number) => `@${ts}`;

const mergedPr = { state: 'merged' as const, mergedAt: '1970-01-01T00:00:01.000Z', closedAt: null, number: 7 };

describe('prHeaderStatus', () => {
  it('returns null when there is no PR', () => {
    expect(prHeaderStatus(null, { mergedIntoBase: null, ahead: null }, rel)).toBeNull();
  });

  it('a merged PR with no new work reads as plainly merged', () => {
    // Right after an in-app merge: fully in base, nothing ahead.
    expect(prHeaderStatus(mergedPr, { mergedIntoBase: true, ahead: 0 }, rel)).toEqual({
      tone: 'merged',
      label: 'Merged @1000',
    });
  });

  it('a merged PR with commits pushed since the merge reads as diverged, not merged', () => {
    // The reported bug: previously merged, then the code got updated.
    expect(prHeaderStatus(mergedPr, { mergedIntoBase: false, ahead: 1 }, rel)).toEqual({
      tone: 'diverged',
      label: 'Merged @1000 · new commits',
    });
  });

  it('unknown branch signals (older server) leave the pill plainly merged', () => {
    expect(prHeaderStatus(mergedPr, { mergedIntoBase: null, ahead: null }, rel)!.tone).toBe('merged');
  });

  it('ahead>0 but already fully in base (mergedIntoBase true) stays merged', () => {
    expect(prHeaderStatus(mergedPr, { mergedIntoBase: true, ahead: 2 }, rel)!.tone).toBe('merged');
  });

  it('a merged PR without a timestamp falls back to the bare label', () => {
    const noTs = { ...mergedPr, mergedAt: null };
    expect(prHeaderStatus(noTs, { mergedIntoBase: true, ahead: 0 }, rel)!.label).toBe('Merged');
    expect(prHeaderStatus(noTs, { mergedIntoBase: false, ahead: 3 }, rel)!.label).toBe('Merged · new commits');
  });

  it('prefers the git-derived land time over the PR merged_at when in base', () => {
    // The reported bug: the branch's work landed in base again (a later PR, a
    // direct push, or a base-sync) AFTER this PR's own GitHub merge, so
    // pr.mergedAt (1000ms) is stale. The workspace's git knows when the work
    // actually landed (5000ms) — that's what the badge must show.
    expect(prHeaderStatus(mergedPr, { mergedIntoBase: true, ahead: 0, mergedIntoBaseAt: 5000 }, rel)).toEqual({
      tone: 'merged',
      label: 'Merged @5000',
    });
  });

  it('shows the git land time even when the PR carries no merged_at', () => {
    const noTs = { ...mergedPr, mergedAt: null };
    expect(prHeaderStatus(noTs, { mergedIntoBase: true, ahead: 0, mergedIntoBaseAt: 5000 }, rel)!.label).toBe('Merged @5000');
  });

  it('falls back to pr.mergedAt while diverged (no current in-base land time)', () => {
    // Diverged: the branch is NOT fully in base, so there is no live land time —
    // the last completed merge is this PR's own, so its timestamp stands.
    expect(prHeaderStatus(mergedPr, { mergedIntoBase: false, ahead: 1, mergedIntoBaseAt: null }, rel)).toEqual({
      tone: 'diverged',
      label: 'Merged @1000 · new commits',
    });
  });

  it('a closed (unmerged) PR reads as closed', () => {
    const closed = { state: 'closed' as const, mergedAt: null, closedAt: '1970-01-01T00:00:02.000Z', number: 9 };
    expect(prHeaderStatus(closed, { mergedIntoBase: false, ahead: 1 }, rel)).toEqual({
      tone: 'closed',
      label: 'Closed @2000',
    });
  });

  it('an open PR reads as open with its number', () => {
    const open = { state: 'open' as const, mergedAt: null, closedAt: null, number: 42 };
    expect(prHeaderStatus(open, { mergedIntoBase: null, ahead: null }, rel)).toEqual({
      tone: 'open',
      label: 'PR #42',
    });
  });
});

const openPr = { state: 'open' as const };
const closedPr = { state: 'closed' as const };

describe('shouldOfferOpenPr', () => {
  it('offers the FIRST PR even when the branch summary is unknown', () => {
    // No PR has ever existed; a slow/unavailable summary (ahead=null) must never
    // block opening the very first one.
    expect(shouldOfferOpenPr(null, { mergedIntoBase: null, ahead: null })).toBe(true);
  });

  it('offers the first PR when the branch is ahead of base', () => {
    expect(shouldOfferOpenPr(null, { mergedIntoBase: false, ahead: 3 })).toBe(true);
  });

  it('hides the first PR when nothing is committed yet (ahead 0)', () => {
    expect(shouldOfferOpenPr(null, { mergedIntoBase: false, ahead: 0 })).toBe(false);
  });

  it('does NOT offer a new PR for a merged branch whose summary is unknown', () => {
    // The reported bug: PR merged, branch since deleted so getBranchSummary
    // throws → ahead/mergedIntoBase come back null. The pill reads plainly
    // "Merged", so the button beside it must NOT contradict it with "New PR".
    expect(shouldOfferOpenPr({ state: 'merged' }, { mergedIntoBase: null, ahead: null })).toBe(false);
  });

  it('does NOT offer a new PR right after an in-app merge (fully in base)', () => {
    expect(shouldOfferOpenPr({ state: 'merged' }, { mergedIntoBase: true, ahead: 0 })).toBe(false);
  });

  it('offers a new PR only with positive evidence of unmerged commits post-merge', () => {
    // Genuine divergence: merged, then new commits landed — matches the amber
    // "diverged" pill, so the two agree.
    expect(shouldOfferOpenPr({ state: 'merged' }, { mergedIntoBase: false, ahead: 2 })).toBe(true);
  });

  it('hides the new PR when merged work is already fully in base despite unique commits', () => {
    // Squash merge: branch keeps unique commits (ahead>0) but every change is in
    // base (mergedIntoBase true) — nothing to re-PR.
    expect(shouldOfferOpenPr({ state: 'merged' }, { mergedIntoBase: true, ahead: 2 })).toBe(false);
  });

  it('never offers to open a PR while a live one is already open', () => {
    expect(shouldOfferOpenPr(openPr, { mergedIntoBase: false, ahead: 5 })).toBe(false);
  });

  it('offers a new PR for a closed (unmerged) PR with real unmerged work', () => {
    expect(shouldOfferOpenPr(closedPr, { mergedIntoBase: false, ahead: 1 })).toBe(true);
  });

  it('does NOT offer a new PR for a closed PR whose summary is unknown', () => {
    expect(shouldOfferOpenPr(closedPr, { mergedIntoBase: null, ahead: null })).toBe(false);
  });
});

describe('shouldShowMergeHint', () => {
  it('shows the hint for a git task with no PR and nothing pushed yet', () => {
    // The reported bug: coder mid-work, no commits, no PR → header was silent.
    expect(shouldShowMergeHint(null, { mergedIntoBase: false, ahead: 0 })).toBe(true);
  });

  it('shows the hint when the branch summary reports zero ahead but is not in base', () => {
    expect(shouldShowMergeHint(null, { mergedIntoBase: null, ahead: 0 })).toBe(true);
  });

  it('hides the hint once commits are ready to open a PR for (Open-PR button shows instead)', () => {
    expect(shouldShowMergeHint(null, { mergedIntoBase: false, ahead: 2 })).toBe(false);
  });

  it('hides the hint when the branch summary is unknown (first PR is offered instead)', () => {
    // ahead null → shouldOfferOpenPr is true, so the Open-PR button covers it.
    expect(shouldShowMergeHint(null, { mergedIntoBase: null, ahead: null })).toBe(false);
  });

  it('hides the hint while a LIVE pull request exists (the Merge button covers it)', () => {
    expect(shouldShowMergeHint(openPr, { mergedIntoBase: false, ahead: 0 })).toBe(false);
  });

  it('hides the hint once there are commits to open a PR for (the New-PR button covers it)', () => {
    expect(shouldShowMergeHint({ state: 'merged' }, { mergedIntoBase: false, ahead: 1 })).toBe(false);
  });

  it('shows the hint on a continued job: last round\'s PR merged, this round empty', () => {
    // Resuming re-cuts the branch from the fresh base, so it carries a resolved
    // PR, nothing ahead, and no landing of its own. Every merge affordance is
    // (correctly) withheld — and a resolved PR says nothing about THIS round,
    // so without the hint the header renders nothing at all.
    expect(shouldShowMergeHint({ state: 'merged' }, { mergedIntoBase: false, ahead: 0 })).toBe(true);
    expect(shouldShowMergeHint(closedPr, { mergedIntoBase: false, ahead: 0 })).toBe(true);
  });

  it('stands down when the header already states the branch\'s position', () => {
    // The PR verdict chip is on screen (the task status has not yet caught up
    // with the merge), so it — not a second chip — is the statement.
    expect(shouldShowMergeHint({ state: 'merged' }, { mergedIntoBase: false, ahead: 0 }, true)).toBe(false);
  });

  it('hides the hint once the branch is fully in base (Already-merged chip shows)', () => {
    expect(shouldShowMergeHint(null, { mergedIntoBase: true, ahead: 0 })).toBe(false);
  });

  it('never overlaps with shouldOfferOpenPr (mutually exclusive affordances)', () => {
    const cases = [
      { mergedIntoBase: false, ahead: 0 },
      { mergedIntoBase: false, ahead: 3 },
      { mergedIntoBase: null, ahead: null },
      { mergedIntoBase: true, ahead: 0 },
    ] as const;
    for (const branch of cases) {
      expect(shouldShowMergeHint(null, branch) && shouldOfferOpenPr(null, branch)).toBe(false);
    }
  });
});

describe('jobRowPrStatus', () => {
  const open = { state: 'open' as const, mergedAt: null, closedAt: null, number: 481 };
  const notInBase = { mergedIntoBase: false, ahead: 3 };

  it('says nothing at all until the project\'s PR list has loaded', () => {
    // Before the list lands, `pr` is null because we haven't looked — not
    // because there is none. Concluding "Already merged" from a landed branch
    // here contradicts a header that is still waiting, and sticks if the PR
    // request keeps failing.
    expect(jobRowPrStatus(null, { mergedIntoBase: true, ahead: 0 }, rel, false)).toBeNull();
    expect(jobRowPrStatus(null, { mergedIntoBase: false, ahead: 2 }, rel, false)).toBeNull();
    // ...and the same inputs, once loaded, DO produce the verdict.
    expect(jobRowPrStatus(null, { mergedIntoBase: true, ahead: 0 }, rel, true)?.label).toBe('Already merged');
  });

  it('still shows a PR it positively holds, list loaded or not', () => {
    // `pr:linked` is authoritative and can land BEFORE the list request (or
    // after it has permanently failed — `ensurePulls` leaves `fetchedAt` null).
    // The header shows that PR immediately; a row that waited for the list would
    // hide a known pull request, in the failure case forever. Absence is what we
    // are unsure of, never a PR we are holding.
    const openPr = { state: 'open' as const, mergedAt: null, closedAt: null, number: 77 };
    expect(jobRowPrStatus(openPr, { mergedIntoBase: false, ahead: 1 }, rel, false)).toEqual({
      tone: 'open', label: 'PR open', title: 'Pull request #77 is open',
    });
  });

  it('withholds only the already-merged conclusion until the list is in', () => {
    // That verdict is the header's `AlreadyMergedChip`, which gates on
    // `mergeControlsReady` — i.e. on the list. Until then the row shows what the
    // header shows: the PR itself.
    const openPr = { state: 'open' as const, mergedAt: null, closedAt: null, number: 77 };
    const inBase = { mergedIntoBase: true, ahead: 0 };
    expect(jobRowPrStatus(openPr, inBase, rel, false)!.label).toBe('PR open');
    expect(jobRowPrStatus(openPr, inBase, rel, true)!.label).toBe('Already merged');
  });

  it('has nothing to say without a pull request or a landed branch', () => {
    expect(jobRowPrStatus(null, { mergedIntoBase: null, ahead: null }, rel, true)).toBeNull();
    expect(jobRowPrStatus(null, { mergedIntoBase: false, ahead: 2 }, rel, true)).toBeNull();
  });

  it('keeps a live PR\'s number in the tooltip, never on the row', () => {
    // The row is icon-only. An open PR's number is worth having, but not at the
    // cost of the job NAME it would crowd out of a sidebar row — so it rides in
    // `title` (the tooltip) and nowhere else.
    expect(jobRowPrStatus(open, notInBase, rel, true)).toEqual({
      tone: 'open',
      label: 'PR open',
      title: 'Pull request #481 is open',
    });
  });

  it('resolved PRs read from tone + tooltip alone', () => {
    expect(jobRowPrStatus(mergedPr, { mergedIntoBase: true, ahead: 0 }, rel, true)).toEqual({
      tone: 'merged', label: 'PR merged', title: 'Merged @1000',
    });
    expect(jobRowPrStatus({ ...mergedPr, state: 'closed', closedAt: '1970-01-01T00:00:02.000Z' }, { mergedIntoBase: false, ahead: 0 }, rel, true)).toEqual({
      tone: 'closed', label: 'PR closed', title: 'Closed @2000',
    });
  });

  it('carries no visible row text in ANY state', () => {
    // The whole verdict is glyph + colour; every word it owns is announced
    // (`label`) or hovered (`title`). A regression that reintroduced row text
    // would show up as a new string-valued field here.
    const cases = [
      jobRowPrStatus(open, notInBase, rel, true),
      jobRowPrStatus(mergedPr, { mergedIntoBase: true, ahead: 0 }, rel, true),
      jobRowPrStatus(mergedPr, { mergedIntoBase: false, ahead: 1 }, rel, true),
      jobRowPrStatus({ ...mergedPr, state: 'closed', closedAt: '1970-01-01T00:00:02.000Z' }, { mergedIntoBase: false, ahead: 0 }, rel, true),
      jobRowPrStatus(null, { mergedIntoBase: true, ahead: 0 }, rel, true),
    ];
    for (const row of cases) {
      expect(Object.keys(row!).sort()).toEqual(['label', 'title', 'tone']);
    }
  });

  it('names the PULL REQUEST in every verdict it draws', () => {
    // The row's glyph sits beside a task-status glyph, and the job header draws
    // this very label beside the task-status dropdown. A bare "Merged" there
    // reads as the TASK's status — which can legitimately say something else
    // (a task with a follow-up PR open is back at `done` while the branch it
    // landed stays merged). That contradiction is the reported bug; naming the
    // dimension in the words is what removes it.
    const closedPrFull = { ...mergedPr, state: 'closed' as const, closedAt: '1970-01-01T00:00:02.000Z' };
    expect(jobRowPrStatus(open, notInBase, rel, true)!.label).toBe('PR open');
    expect(jobRowPrStatus(mergedPr, { mergedIntoBase: true, ahead: 0 }, rel, true)!.label).toBe('PR merged');
    expect(jobRowPrStatus(mergedPr, { mergedIntoBase: false, ahead: 1 }, rel, true)!.label).toBe('PR merged · new commits');
    expect(jobRowPrStatus(closedPrFull, { mergedIntoBase: false, ahead: 0 }, rel, true)!.label).toBe('PR closed');
    // The one verdict that is NOT about a pull request keeps its own words: the
    // branch is in base with no merged PR to point at.
    expect(jobRowPrStatus(null, { mergedIntoBase: true, ahead: 0 }, rel, true)!.label).toBe('Already merged');
  });

  it('spells out divergence in the LABEL, not only the tooltip', () => {
    // The label is the row's accessible name. "Merged" alone tells a screen-reader
    // user the opposite of what the header says, so the divergence must be in it.
    const row = jobRowPrStatus(mergedPr, { mergedIntoBase: false, ahead: 1 }, rel, true)!;
    expect(row.tone).toBe('diverged');
    expect(row.label).toBe('PR merged · new commits');
  });

  // A branch can land in base without its PR saying so — cherry-pick, squash, a
  // local merge, or GitHub's PR object simply lagging. The header answers that
  // with AlreadyMergedChip; before this, the row said "PR open" (or nothing at
  // all), which is the exact "select the job to find out" the feature removes.
  describe('a branch already in its base branch', () => {
    const inBase = { mergedIntoBase: true, ahead: 0 };
    const title = "This branch's changes are already in the base branch — nothing left to merge.";

    it('reads as already merged even while its PR still says open', () => {
      expect(jobRowPrStatus(open, inBase, rel, true)).toEqual({
        tone: 'merged', label: 'Already merged', title,
      });
    });

    it('reads as already merged with no PR at all', () => {
      expect(jobRowPrStatus(null, inBase, rel, true)).toEqual({
        tone: 'merged', label: 'Already merged', title,
      });
    });

    it('agrees with the header on every branch-merge case', () => {
      // The header shows AlreadyMergedChip on exactly this condition
      // (JobView: `mergedIntoBase === true && (!pr || pr.state === 'open')`).
      for (const pr of [null, open]) {
        const alreadyMerged = jobRowPrStatus(pr, inBase, rel, true);
        expect(alreadyMerged?.tone).toBe('merged');
      }
      // ...and a genuinely merged PR keeps the PR's own phrasing, not this one.
      expect(jobRowPrStatus(mergedPr, inBase, rel, true)!.label).toBe('PR merged');
    });
  });

  it('never disagrees with the header — the diverged case included', () => {
    const branch = { mergedIntoBase: false, ahead: 1 };
    const row = jobRowPrStatus(mergedPr, branch, rel, true)!;
    const header = prHeaderStatus(mergedPr, branch, rel)!;
    expect(row.tone).toBe(header.tone);
    expect(row.title).toBe(header.label);
  });

  it('never sits beside an "Open PR" button the header would show', () => {
    // shouldOfferOpenPr and this must be mutually exclusive for a landed branch.
    const inBase = { mergedIntoBase: true, ahead: 0 };
    expect(shouldOfferOpenPr(null, inBase)).toBe(false);
    expect(jobRowPrStatus(null, inBase, rel, true)!.tone).toBe('merged');
  });
});

describe('shouldShowHeaderPrVerdict', () => {
  const verdict = (pr: Parameters<typeof jobRowPrStatus>[0], branch: Parameters<typeof jobRowPrStatus>[1]) =>
    jobRowPrStatus(pr, branch, rel, true);
  const inBase = { mergedIntoBase: true, ahead: 0 };
  const diverged = { mergedIntoBase: false, ahead: 2 };
  const closedPrFull = { ...mergedPr, state: 'closed' as const, closedAt: '1970-01-01T00:00:02.000Z' };
  const openPrFull = { state: 'open' as const, mergedAt: null, closedAt: null, number: 42 };

  it('shows a merged PR when the task status does NOT already say the work landed', () => {
    // THE REGRESSION: a PR merged on this job's branch, then
    // a follow-up PR opened on a second branch put the task back to `done`. The
    // job list drew "PR merged" for the branch; the header showed only "Done",
    // with nothing to explain the difference.
    expect(shouldShowHeaderPrVerdict(verdict(mergedPr, inBase), 'done')).toBe(true);
    expect(shouldShowHeaderPrVerdict(verdict(mergedPr, inBase), 'in_progress')).toBe(true);
    expect(shouldShowHeaderPrVerdict(verdict(mergedPr, inBase), 'reviewed')).toBe(true);
  });

  it('stays silent when the task status already says the work landed', () => {
    // The "two Merged badges" the old PR pill was deleted for: the BE advances a
    // task to `merged` on the merge webhook, and every deploy status implies it.
    expect(shouldShowHeaderPrVerdict(verdict(mergedPr, inBase), 'merged')).toBe(false);
    expect(shouldShowHeaderPrVerdict(verdict(mergedPr, inBase), 'deployed')).toBe(false);
    expect(shouldShowHeaderPrVerdict(verdict(mergedPr, inBase), 'deployed:prod')).toBe(false);
    // ...with or without the project's environments, which only order the
    // deploy statuses among themselves.
    expect(shouldShowHeaderPrVerdict(verdict(mergedPr, inBase), 'deployed:prod', [{ id: 'stg' }, { id: 'prod' }])).toBe(false);
  });

  it('treats a diverged branch exactly as a merged one — the "New PR" button carries the divergence', () => {
    expect(shouldShowHeaderPrVerdict(verdict(mergedPr, diverged), 'merged')).toBe(false);
    expect(shouldShowHeaderPrVerdict(verdict(mergedPr, diverged), 'done')).toBe(true);
  });

  it('always shows a CLOSED pull request — no task status implies one', () => {
    for (const status of ['in_progress', 'done', 'reviewed', 'merged', 'deployed:prod']) {
      expect(shouldShowHeaderPrVerdict(verdict(closedPrFull, { mergedIntoBase: false, ahead: 0 }), status)).toBe(true);
    }
  });

  it('never shows an open PR — the Merge button and audit chip are that affordance', () => {
    for (const status of ['in_progress', 'done', 'merged']) {
      expect(shouldShowHeaderPrVerdict(verdict(openPrFull, { mergedIntoBase: false, ahead: 1 }), status)).toBe(false);
    }
  });

  it('never doubles the header\'s own Already-merged chip', () => {
    // `mergedIntoBase` with no merged PR is precisely what AlreadyMergedChip
    // renders on, so the verdict must not say it a second time.
    expect(verdict(null, inBase)!.label).toBe('Already merged');
    expect(shouldShowHeaderPrVerdict(verdict(null, inBase), 'done')).toBe(false);
    expect(shouldShowHeaderPrVerdict(verdict(openPrFull, inBase), 'done')).toBe(false);
  });

  it('has nothing to show without a verdict', () => {
    expect(shouldShowHeaderPrVerdict(null, 'done')).toBe(false);
  });
});

describe('toneAssertsMerged', () => {
  it('is true for exactly the tones that claim the branch landed', () => {
    const tones: PrHeaderTone[] = ['open', 'merged', 'closed', 'diverged'];
    expect(tones.filter(toneAssertsMerged)).toEqual(['merged', 'diverged']);
  });
});

describe('jobRowPrTone', () => {
  /** As much of a pull request as both functions under test read. */
  type CasePr = { state: 'open' | 'closed' | 'merged'; mergedAt: string | null; closedAt: string | null; number: number };
  const open: CasePr = { state: 'open', mergedAt: null, closedAt: null, number: 3 };
  const closed: CasePr = { state: 'closed', mergedAt: null, closedAt: '1970-01-01T00:00:02.000Z', number: 4 };

  /** Every shape of answer the row can be given, with the tone it draws. */
  const cases: [string, CasePr | null, { mergedIntoBase: boolean | null; ahead: number | null }, boolean][] = [
    ['no PR, list not loaded', null, { mergedIntoBase: null, ahead: null }, false],
    ['no PR, list loaded', null, { mergedIntoBase: false, ahead: 1 }, true],
    ['no PR, branch in base', null, { mergedIntoBase: true, ahead: 0 }, true],
    ['an open PR', open, { mergedIntoBase: false, ahead: 2 }, true],
    ['an open PR on a branch already in base', open, { mergedIntoBase: true, ahead: 0 }, true],
    ['a closed PR', closed, { mergedIntoBase: false, ahead: 1 }, true],
    ['a merged PR', mergedPr, { mergedIntoBase: true, ahead: 0 }, true],
    ['a merged PR with new commits', mergedPr, { mergedIntoBase: false, ahead: 3 }, true],
    ['a PR held before the list loaded', open, { mergedIntoBase: null, ahead: null }, false],
  ];

  it.each(cases)('says exactly what the row draws for %s', (_name, pr, branch, prsLoaded) => {
    // The counting reads this instead of the badge, so the two must be the
    // same function underneath — not two tables that agree today.
    expect(jobRowPrTone(pr, branch, prsLoaded))
      .toBe(jobRowPrStatus(pr, branch, rel, prsLoaded)?.tone ?? null);
  });
});

describe('toneSettlesMerge', () => {
  it('is true for exactly the tones that leave no merge decision to make', () => {
    const tones: PrHeaderTone[] = ['open', 'merged', 'closed', 'diverged'];
    expect(tones.filter(toneSettlesMerge)).toEqual(['merged', 'closed']);
  });

  it('parts company with toneAssertsMerged on a diverged branch', () => {
    // It landed — and was pushed to since, so there IS work left to merge.
    // Counting by "did it land" would have hidden that job from the pill.
    expect(toneAssertsMerged('diverged')).toBe(true);
    expect(toneSettlesMerge('diverged')).toBe(false);
  });
});
