// @vitest-environment jsdom
/**
 * The job row's trailing indicator.
 *
 * The report was "each job row shows 3 icons per row which is super excessive —
 * on the right side, just show the icon for the status (merged/deployed/etc)".
 * The three were the PR verdict, the AI-review verdict and the ticket lifecycle,
 * each drawn as its own glyph. The row now draws ONE glyph — the most advanced
 * fact about the work — and folds the rest into that glyph's tooltip and an
 * sr-only span, so nothing the row used to know is lost, it just stops
 * competing with the job name.
 *
 * These drive the real component against the real project-scoped stores, so
 * they also prove the row paints from cache alone: it issues no requests of its
 * own, which is what makes one-per-job affordable.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import type { PrAudit, RepoPullRequest, RepoBranchStatus, Todo, TodoIndexEntry, TodoStatus } from '@runhq/server-protocol';
import { useTodoStore, useProjectStore } from '@runhq/ui';
import { useBranchStatusStore, branchKey } from '../../stores/branchStatusStore';
import { usePrAuditStore } from '../../stores/prAuditStore';
import { JobRowBadges, toneDrawsMergeGlyph } from './JobRowBadges';
import { toneAssertsMerged, type PrHeaderTone } from '../jobPrStatus';

const PROJECT = 'proj-1';
const BRANCH = 'ticket-abc';
const TODO = 'todo-1';

const pr = (over: Partial<RepoPullRequest> = {}): RepoPullRequest => ({
  number: 481, state: 'open', headRef: BRANCH, baseRef: 'master',
  title: 'A change', isDraft: false, author: 'someone', url: 'https://example.test/pr/481',
  ...over,
} as RepoPullRequest);

/** Seed a LOADED pull-request list. No args = loaded and this branch has none. */
function seedPr(...prs: RepoPullRequest[]) {
  useBranchStatusStore.setState({
    pulls: new Map([[PROJECT, {
      byHeadRef: prs.length ? new Map([[BRANCH, prs]]) : new Map(),
      fetchedAt: 1, fetching: false, stale: false, pushed: new Map(),
    }]]),
  });
}

function seedBranch(status: Partial<RepoBranchStatus>) {
  useBranchStatusStore.setState({
    branches: new Map([[branchKey(PROJECT, BRANCH), {
      status: { branch: BRANCH, baseBranch: 'master', ahead: 0, mergedIntoBase: false, mergedIntoBaseAt: null, conflictsWithBase: null, ...status } as RepoBranchStatus,
      fetchedAt: 1, fetching: false, stale: false, hasConflicts: false, epoch: 0,
    }]]),
  });
}

function seedTodo(status: TodoStatus) {
  useTodoStore.setState({
    todos: new Map([[TODO, {
      id: TODO, projectId: PROJECT, channelId: 'chan-1', title: 'A ticket',
      status, upvotes: 0, createdAt: 1, updatedAt: 1,
    } as Todo]]),
  });
}

/**
 * The ticket exactly as a LEAN hydration leaves it: an index entry and no row.
 *
 * The client hydrates full rows for every active todo and only the most
 * recently updated slice of settled history; everything older is an index
 * entry until something pages it in. A finished job's ticket is settled by
 * definition, so this — not {@link seedTodo} — is the ordinary state of a job
 * row more than a couple of hundred settled tickets down the list.
 */
function seedTodoIndexOnly(status: TodoStatus) {
  useTodoStore.setState({
    todos: new Map(),
    todoIndex: new Map([[TODO, {
      id: TODO, channelId: 'chan-1', status, isArchived: false,
      updatedAt: 1, gitBranch: BRANCH, sourceType: 'native',
    } as TodoIndexEntry]]),
  });
}

function seedAudit(over: Partial<PrAudit> = {}) {
  const audit = {
    id: 'a1', projectId: PROJECT, prNumber: 481, status: 'completed', verdict: 'pass',
    summary: 'Looks good', issues: [], error: null, trigger: 'auto', jobId: null,
    headRef: BRANCH, model: null, createdAt: 1, updatedAt: 1, ...over,
  } as unknown as PrAudit;
  usePrAuditStore.setState({
    audits: new Map([[PROJECT, { byPr: new Map([[audit.prNumber, audit]]), fetchedAt: 1, fetching: false }]]),
  });
}

/** A merged PR whose branch is fully in base — the ordinary end state. */
function seedMergedPr() {
  seedPr(pr({ state: 'merged', mergedAt: '1970-01-01T00:00:01.000Z' }));
  seedBranch({ ahead: 0, mergedIntoBase: true });
}

function seedEnvironments(environments: Array<{ id: string; name: string; color?: string }>) {
  useProjectStore.setState({
    projects: new Map([[PROJECT, {
      id: PROJECT,
      deployConfig: { environments: environments.map((e) => ({ branch: 'main', command: 'x', onDeploySuccess: 'promote_and_close', ...e })) },
    } as any]]),
  });
}

/**
 * Open an `InstantTooltip` the way a pointer does. React derives `onMouseEnter`
 * from a delegated `mouseover`, so that — not a synthetic `mouseenter`, which
 * does not bubble to React's root — is what actually shows the bubble.
 */
function hover(el: Element) {
  act(() => { el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
}

/** The tooltip bubble's text. It is portaled to <body>, not into the row. */
function tooltipText(): string {
  return document.querySelector('[role="tooltip"]')?.textContent ?? '';
}

/** The status pills inside the open tooltip, one per fact it reports. */
function tooltipPills(): string[] {
  return Array.from(document.querySelectorAll('[role="tooltip"] [data-status-pill]')).map((el) => el.textContent ?? '');
}

describe('JobRowBadges', () => {
  let container: HTMLDivElement;
  let root: Root;

  const render = (props: { pinned?: boolean; todoId?: string | null; gitBranch?: string | null; projectId?: string | null } = {}) => {
    act(() => {
      root.render(
        <JobRowBadges
          projectId={props.projectId === undefined ? PROJECT : props.projectId}
          gitBranch={props.gitBranch === undefined ? BRANCH : props.gitBranch}
          todoId={props.todoId === undefined ? TODO : props.todoId}
          pinned={props.pinned ?? false}
        />,
      );
    });
  };

  /** Every glyph the row drew, by accessible name, in DOM order. */
  const labels = () =>
    Array.from(container.querySelectorAll('[aria-label]')).map((el) => el.getAttribute('aria-label'));

  /** Text a sighted user actually sees — `sr-only` nodes are for assistive tech. */
  const visibleText = () => {
    const clone = container.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('.sr-only').forEach((n) => n.remove());
    return clone.textContent ?? '';
  };

  const srText = () =>
    Array.from(container.querySelectorAll('.sr-only')).map((n) => n.textContent).join(' ');

  beforeEach(() => {
    useBranchStatusStore.setState({ pulls: new Map(), branches: new Map() });
    usePrAuditStore.setState({ audits: new Map() });
    useTodoStore.setState({ todos: new Map(), todoIndex: null });
    useProjectStore.setState({ projects: new Map() });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    document.body.removeChild(container);
  });

  describe('one glyph per row', () => {
    it('draws only the PR verdict when a PR, a passing review and a ticket all apply', () => {
      // The reported row, exactly: PR glyph + review shield + lifecycle glyph.
      seedPr(pr());
      seedBranch({ ahead: 3 });
      seedAudit();
      seedTodo('in_progress');
      render();
      expect(labels()).toEqual(['PR open']);
      expect(container.querySelectorAll('svg').length).toBe(1);
    });

    it('draws the merge glyph ONCE when the PR and the ticket agree', () => {
      seedMergedPr();
      seedTodo('merged');
      render();
      expect(labels()).toEqual(['PR merged']);
      expect(container.querySelectorAll('svg').length).toBe(1);
    });

    it('lets the PR verdict outrank a ticket stage the merge supersedes', () => {
      // The PR indicator is live git truth and distinguishes states the ticket
      // status flattens — so it is the ticket stage that moves to the tooltip.
      seedMergedPr();
      seedTodo('reviewed');
      render();
      expect(labels()).toEqual(['PR merged']);
      hover(container.querySelector('[aria-label="PR merged"]')!);
      expect(tooltipPills()).toEqual(['PR merged', 'Reviewed']);
    });

    it('lets a REOPENED ticket outrank the merge it has moved past', () => {
      // The reported row: a job whose coder is working again on a branch that
      // already landed. `in_progress` under a merged PR can only be a NEW round
      // — no merge ever rewinds a ticket to it — so the merge is describing a
      // round that is over, and the stage is the live fact. Drawing the merge
      // glyph there answered "how far has this got?" with last week's answer.
      seedMergedPr();
      seedTodo('in_progress');
      render();
      expect(labels()).toEqual(['In progress']);
      expect(container.querySelectorAll('svg').length).toBe(1);
      hover(container.querySelector('[aria-label="In progress"]')!);
      expect(tooltipPills()).toEqual(['In progress', 'PR merged']);
    });

    it('does the same for the other unfinished stages', () => {
      for (const [status, label] of [['pending', 'To do'], ['planned', 'Planned']] as const) {
        seedMergedPr();
        seedTodo(status);
        render();
        expect(labels(), status).toEqual([label]);
      }
    });

    it('lets a reopened ticket outrank a DIVERGED branch too', () => {
      // "Merged · new commits" still asserts the branch landed; the new commits
      // are this round's, which is exactly what `in_progress` is reporting.
      seedPr(pr({ state: 'merged', mergedAt: '1970-01-01T00:00:01.000Z' }));
      seedBranch({ ahead: 2, mergedIntoBase: false });
      seedTodo('in_progress');
      render();
      expect(labels()).toEqual(['In progress']);
      hover(container.querySelector('[aria-label="In progress"]')!);
      expect(tooltipPills()).toEqual(['In progress', 'PR merged \u00b7 new commits']);
    });

    it('keeps an UNRESOLVED PR ahead of the stage that produced it', () => {
      // Only a LANDED verdict is a statement about a finished round. An open PR
      // is this round's, and a closed one is news the stage does not carry.
      seedPr(pr({ state: 'open' }));
      seedBranch({ ahead: 3, mergedIntoBase: false });
      seedTodo('in_progress');
      render();
      expect(labels()).toEqual(['PR open']);

      seedPr(pr({ state: 'closed', closedAt: '1970-01-01T00:00:02.000Z' }));
      seedBranch({ ahead: 1, mergedIntoBase: false });
      seedTodo('in_progress');
      render();
      expect(labels()).toEqual(['PR closed']);
    });

    it('still lets a landed branch with no PR outrank a FINISHED stage', () => {
      // `done`/`reviewed` are stages a merge advances THROUGH, so a ticket
      // sitting at one under a landed branch is the lifecycle lagging the
      // merge, not a new round — the merge is still the later news.
      seedPr(pr({ state: 'open' }));
      seedBranch({ ahead: 0, mergedIntoBase: true });
      seedTodo('done');
      render();
      expect(labels()).toEqual(['Already merged']);
    });

    it('lets a reopened ticket outrank an already-merged branch', () => {
      seedPr(pr({ state: 'open' }));
      seedBranch({ ahead: 0, mergedIntoBase: true });
      seedTodo('in_progress');
      render();
      expect(labels()).toEqual(['In progress']);
      hover(container.querySelector('[aria-label="In progress"]')!);
      expect(tooltipPills()).toEqual(['In progress', 'Already merged']);
    });

    it('reaches assistive tech with the superseded merge still in it', () => {
      seedMergedPr();
      seedAudit();
      seedTodo('in_progress');
      render();
      expect(srText()).toContain('Merged');
      expect(srText()).toContain('Audit passed');
    });

    it('lets the rocket outrank the merged PR that preceded it', () => {
      // "Landed" and "shipped" are different facts; shipped is the later one and
      // is what the row shows. The merge still reads in the tooltip.
      seedMergedPr();
      seedTodo('deployed' as TodoStatus);
      render();
      expect(labels()).toEqual(['Deployed']);
      expect(container.querySelectorAll('svg').length).toBe(1);
      hover(container.querySelector('[aria-label="Deployed"]')!);
      expect(tooltipPills()).toEqual(['Deployed', 'PR merged']);
    });

    it('draws it once for a DIVERGED branch too', () => {
      // A diverged PR does not contradict a merged ticket — it reads "PR merged ·
      // new commits", restating the merge and adding to it — so the ticket's
      // own "Merged" is pure repetition and stays out of the tooltip as well.
      seedPr(pr({ state: 'merged', mergedAt: '1970-01-01T00:00:01.000Z' }));
      seedBranch({ ahead: 2, mergedIntoBase: false });
      seedTodo('merged');
      render();
      expect(labels()).toEqual(['PR merged · new commits']);
      expect(container.querySelectorAll('svg').length).toBe(1);
      hover(container.querySelector('[aria-label="PR merged · new commits"]')!);
      expect(tooltipPills()).toEqual(['PR merged · new commits']);
    });

    it('shows a closed PR over its merged ticket, and keeps the contradiction in the tooltip', () => {
      seedPr(pr({ state: 'closed', closedAt: '1970-01-01T00:00:02.000Z' }));
      seedBranch({ ahead: 0, mergedIntoBase: false });
      seedTodo('merged');
      render();
      expect(labels()).toEqual(['PR closed']);
      hover(container.querySelector('[aria-label="PR closed"]')!);
      expect(tooltipPills()).toEqual(['PR closed', 'Merged']);
    });

    it('never draws more than one status glyph, whatever the combination', () => {
      const prs = [
        { pr: pr({ state: 'merged', mergedAt: '1970-01-01T00:00:01.000Z' }), branch: { ahead: 0, mergedIntoBase: true } },
        { pr: pr({ state: 'merged', mergedAt: '1970-01-01T00:00:01.000Z' }), branch: { ahead: 2, mergedIntoBase: false } },
        { pr: pr({ state: 'closed', closedAt: '1970-01-01T00:00:02.000Z' }), branch: { ahead: 0, mergedIntoBase: false } },
        { pr: pr({ state: 'open' }), branch: { ahead: 3, mergedIntoBase: false } },
      ];
      const statuses: TodoStatus[] = ['pending', 'in_progress', 'done', 'reviewed', 'merged', 'deployed' as TodoStatus, 'cancelled'];
      for (const c of prs) {
        for (const status of statuses) {
          seedPr(c.pr);
          seedBranch(c.branch);
          seedAudit();
          seedTodo(status);
          render();
          expect(container.querySelectorAll('svg').length, `${c.pr.state}/${JSON.stringify(c.branch)} + ${status}`).toBe(1);
        }
      }
    });

    it('keeps the ticket\'s merge glyph when the row has no PR verdict at all', () => {
      // No branch, a branch the PR list has never covered, or a project whose
      // caches are cold: the lifecycle stage is then the ONLY thing that knows
      // the work landed.
      seedTodo('merged');
      render();
      expect(labels()).toEqual(['Merged']);
      expect(container.querySelectorAll('svg').length).toBe(1);
    });

    it('collapses live, when the PR merges under an already-merged ticket', () => {
      // Order is not guaranteed: the ticket can reach `merged` (a deploy-time
      // merged-branch sweep) before the client's PR cache catches up.
      seedTodo('merged');
      seedPr();
      seedBranch({ ahead: 3, mergedIntoBase: false });
      render();
      expect(labels()).toEqual(['Merged']);

      act(() => { seedMergedPr(); });
      expect(labels()).toEqual(['PR merged']);
      expect(container.querySelectorAll('svg').length).toBe(1);
    });

    it('draws nothing for a job with no PR and no ticket', () => {
      seedBranch({ ahead: 3 });
      render({ todoId: null });
      expect(container.querySelector('svg')).toBeFalsy();
      expect(container.textContent).toBe('');
    });

    it('carries no visible text — the row is glyphs only', () => {
      seedPr(pr());
      seedBranch({ ahead: 3 });
      seedAudit();
      seedTodo('in_progress');
      render();
      expect(visibleText()).toBe('');
    });
  });

  describe('the AI review verdict', () => {
    it('is not a glyph of its own — it reads in the PR glyph\'s tooltip', () => {
      seedPr(pr());
      seedBranch({ ahead: 1 });
      seedAudit();
      render({ todoId: null });
      expect(labels()).toEqual(['PR open']);
      hover(container.querySelector('[aria-label="PR open"]')!);
      expect(tooltipPills()).toEqual(['PR open', 'Audit passed']);
      expect(tooltipText()).toContain('#481');
    });

    it('reports a failing review the same way', () => {
      seedPr(pr());
      seedBranch({ ahead: 1 });
      seedAudit({ verdict: 'fail', issues: [{ severity: 'major', title: 'x', detail: 'y' }] as PrAudit['issues'] });
      render({ todoId: null });
      expect(labels()).toEqual(['PR open']);
      hover(container.querySelector('[aria-label="PR open"]')!);
      expect(tooltipPills()).toEqual(['PR open', '1 issue']);
    });

    it('stays with a merged PR — the verdict it shipped under', () => {
      seedMergedPr();
      seedAudit();
      render({ todoId: null });
      hover(container.querySelector('[aria-label="PR merged"]')!);
      expect(tooltipPills()).toEqual(['PR merged', 'Audit passed']);
    });

    it('reads under the rocket too, once the work is deployed', () => {
      seedMergedPr();
      seedAudit();
      seedTodo('deployed' as TodoStatus);
      render();
      hover(container.querySelector('[aria-label="Deployed"]')!);
      expect(tooltipPills()).toEqual(['Deployed', 'PR merged', 'Audit passed']);
    });

    it('reaches assistive tech without a hover', () => {
      // `InstantTooltip` mounts on mouseenter alone, so a keyboard or
      // screen-reader user never sees the bubble. The facts the glyph does not
      // draw — the PR number, the review verdict, the ticket stage — live in an
      // sr-only span beside it at zero visual cost.
      seedPr(pr());
      seedBranch({ ahead: 1 });
      seedAudit();
      seedTodo('reviewed');
      render();
      expect(srText()).toContain('#481');
      expect(srText()).toContain('Audit passed');
      expect(srText()).toContain('Reviewed');
    });

    it('updates in place when a review arrives over the WS', () => {
      seedPr(pr());
      seedBranch({ ahead: 1 });
      seedAudit({ status: 'running', verdict: null });
      render({ todoId: null });
      expect(srText()).toContain('Auditing…');

      act(() => {
        usePrAuditStore.getState().applyAuditUpdated({
          id: 'a1', projectId: PROJECT, prNumber: 481, status: 'completed', verdict: 'pass',
          summary: 'Looks good', issues: [], error: null, trigger: 'auto', jobId: null,
          headRef: BRANCH, model: null, createdAt: 1, updatedAt: 5,
        } as unknown as PrAudit);
      });
      expect(srText()).toContain('Audit passed');
      expect(srText()).not.toContain('Auditing…');
    });
  });

  describe('the PR verdict', () => {
    it('renders nothing for a job with no branch', () => {
      render({ gitBranch: null, todoId: null });
      expect(container.querySelector('svg')).toBeFalsy();
    });

    it('renders nothing for a branch with no pull request', () => {
      seedBranch({ ahead: 3 });
      render({ todoId: null });
      expect(container.querySelector('svg')).toBeFalsy();
    });

    // A branch can land in base without its PR saying so — cherry-pick, squash,
    // a local merge, or GitHub's PR object lagging. The header shows
    // AlreadyMergedChip on exactly `mergedIntoBase === true && (!pr ||
    // pr.state === 'open')`; the row must agree.
    describe('a branch already in its base branch', () => {
      it('says already merged even while its PR still reads open', () => {
        seedPr(pr({ state: 'open' }));
        seedBranch({ ahead: 0, mergedIntoBase: true });
        render({ todoId: null });
        expect(labels()).toEqual(['Already merged']);
      });

      it('says already merged with no PR at all', () => {
        seedPr(); // the PR list HAS loaded — this branch genuinely has no PR
        seedBranch({ ahead: 0, mergedIntoBase: true });
        render({ todoId: null });
        expect(labels()).toEqual(['Already merged']);
      });

      it('waits for the PR list before concluding there is no PR', () => {
        // Branch status can land before the project's PR list. "No PR yet" and
        // "no PR at all" are different claims; a row that jumps ahead says
        // "Already merged" for a branch whose PR turns out to have been CLOSED.
        seedBranch({ ahead: 0, mergedIntoBase: true }); // no seedPr → list unloaded
        render({ todoId: null });
        expect(container.querySelector('svg')).toBeFalsy();

        act(() => { seedPr(pr({ state: 'closed', closedAt: '1970-01-01T00:00:02.000Z' })); });
        expect(labels()).toEqual(['PR closed']);
      });
    });

    it('announces a diverged branch as more than just "Merged"', () => {
      // The accessible name must carry the actionable meaning: a screen-reader
      // or touch user never sees the hover tooltip.
      seedPr(pr({ state: 'merged', mergedAt: '1970-01-01T00:00:01.000Z' }));
      seedBranch({ ahead: 2, mergedIntoBase: false });
      render({ todoId: null });
      expect(labels()).toEqual(['PR merged · new commits']);
    });

    it('shows a PR delivered by pr:linked before the list has loaded', () => {
      // The authoritative push patches the store into a project entry whose
      // `fetchedAt` is still null. The header shows this PR; so must the row —
      // the list is only needed to be sure a PR is ABSENT.
      useBranchStatusStore.setState({
        pulls: new Map([[PROJECT, {
          byHeadRef: new Map([[BRANCH, [pr()]]]),
          fetchedAt: null, fetching: true, stale: false, pushed: new Map(),
        }]]),
      });
      seedBranch({ ahead: 2 });
      render({ todoId: null });
      expect(labels()).toEqual(['PR open']);
    });

    it('is icon-only — the PR number lives in the tooltip, not on the row', () => {
      seedPr(pr());
      seedBranch({ ahead: 3 });
      render({ todoId: null });
      expect(visibleText()).toBe('');
      expect(srText()).toContain('#481');
      hover(container.querySelector('[aria-label="PR open"]')!);
      expect(tooltipText()).toContain('#481');
    });

    it('updates in place when the store learns the PR merged — no re-select needed', () => {
      seedPr(pr());
      seedBranch({ ahead: 1 });
      render({ todoId: null });
      expect(labels()).toEqual(['PR open']);

      // Exactly what the server's `pr:linked {merged}` push does to the store.
      act(() => { useBranchStatusStore.getState().markMerged(PROJECT, BRANCH, 481); });
      expect(labels()).toEqual(['PR merged']);
    });
  });

  describe('the ticket lifecycle', () => {
    it('renders nothing when the linked todo is not in the store yet', () => {
      render({ todoId: 'missing' });
      expect(container.querySelector('svg')).toBeFalsy();
    });

    // The lifecycle vocabulary the row surfaces when the ticket is all it has.
    const cases: Array<{ status: TodoStatus; label: string }> = [
      { status: 'pending', label: 'To do' },
      { status: 'planned', label: 'Planned' },
      { status: 'in_progress', label: 'In progress' },
      { status: 'done', label: 'Done' },
      { status: 'reviewed', label: 'Reviewed' },
      { status: 'merged', label: 'Merged' },
      { status: 'deployed' as TodoStatus, label: 'Deployed' },
      { status: 'cancelled', label: 'Cancelled' },
    ];

    for (const { status, label } of cases) {
      it(`shows the "${label}" glyph for a ${status} todo with no PR`, () => {
        seedTodo(status);
        render();
        expect(labels()).toEqual([label]);
      });
    }

    it('resolves the environment name for an env-qualified deployed status', () => {
      seedEnvironments([{ id: 'env-prod', name: 'production' }]);
      seedTodo('deployed:env-prod' as TodoStatus);
      render();
      expect(labels()).toEqual(['Deployed → production']);
    });

    it('tints the rocket with the environment\'s configured colour', () => {
      seedEnvironments([{ id: 'env-prod', name: 'production', color: '#ff8800' }]);
      seedTodo('deployed:env-prod' as TodoStatus);
      render();
      const rocket = container.querySelector('[aria-label="Deployed → production"]') as HTMLElement;
      expect(rocket.style.color).toBe('rgb(255, 136, 0)');
    });

    it('never renders a numeric unread count (the old blue badge)', () => {
      seedTodo('in_progress');
      render();
      expect(container.querySelector('.bg-blue-500')).toBeFalsy();
      expect(container.textContent).not.toMatch(/\d/);
    });

    it('reacts to a status change in the store', () => {
      seedTodo('in_progress');
      render();
      expect(labels()).toEqual(['In progress']);
      act(() => { seedTodo('done'); });
      expect(labels()).toEqual(['Done']);
    });
  });

  /**
   * Regression: "a bunch of 'merged' status jobs remain the same status and do
   * not update to 'deployed' even after deploying".
   *
   * The tickets HAD been promoted — the workspace and the cloud both read
   * `deployed:<env>` for every one of them. What had not happened is the
   * client loading their rows: each was a settled ticket far enough down the
   * history that the lean hydration carried only its index entry. The row
   * asked the store for the full row, got nothing, dropped the lifecycle
   * entirely and fell through to the PR verdict — which says "PR merged" and
   * keeps saying it forever, because a deploy changes a TICKET, never the pull
   * request the row had settled for.
   *
   * So the ticket's stage must be read from whichever source holds it. The
   * index entry carries the status for every todo the viewer can see; a row
   * that ignores it reports the ticket's last-loaded stage as its current one.
   */
  describe('a ticket the lean hydration left as an index entry', () => {
    it('draws the rocket for a deployed ticket whose row was never loaded', () => {
      seedEnvironments([{ id: 'env-prod', name: 'production' }]);
      seedMergedPr();
      seedTodoIndexOnly('deployed:env-prod' as TodoStatus);
      render();
      expect(labels()).toEqual(['Deployed \u2192 production']);
    });

    it('still reports the merge that preceded the deploy in the tooltip', () => {
      seedEnvironments([{ id: 'env-prod', name: 'production' }]);
      seedMergedPr();
      seedTodoIndexOnly('deployed:env-prod' as TodoStatus);
      render();
      hover(container.querySelector('[aria-label="Deployed \u2192 production"]')!);
      expect(tooltipPills()).toEqual(['Deployed \u2192 production', 'PR merged']);
    });

    it('tints the rocket per environment from the row\'s own project', () => {
      // The index entry carries no projectId — the deploy palette has to come
      // from the project the ROW is scoped to, which is the same project.
      seedEnvironments([{ id: 'env-prod', name: 'production', color: '#ff8800' }]);
      seedTodoIndexOnly('deployed:env-prod' as TodoStatus);
      render();
      const rocket = container.querySelector('[aria-label="Deployed \u2192 production"]') as HTMLElement;
      expect(rocket.style.color).toBe('rgb(255, 136, 0)');
    });

    it('reads a non-deployed stage from the index too', () => {
      seedMergedPr();
      seedTodoIndexOnly('reviewed');
      render();
      expect(labels()).toEqual(['PR merged']);
      hover(container.querySelector('[aria-label="PR merged"]')!);
      expect(tooltipPills()).toEqual(['PR merged', 'Reviewed']);
    });

    it('prefers the full row when the store holds both', () => {
      // A paged-in row is the richer record; the index is the fallback, never
      // an override.
      seedTodo('deployed' as TodoStatus);
      useTodoStore.setState({
        todoIndex: new Map([[TODO, {
          id: TODO, channelId: 'chan-1', status: 'merged', isArchived: false,
          updatedAt: 1, gitBranch: BRANCH, sourceType: 'native',
        } as TodoIndexEntry]]),
      });
      render();
      expect(labels()).toEqual(['Deployed']);
    });

    it('draws no lifecycle glyph when neither source knows the ticket', () => {
      seedPr(pr());
      seedBranch({ ahead: 3 });
      render();
      expect(labels()).toEqual(['PR open']);
    });
  });

  describe('the pin', () => {
    it('leads with the pin glyph when the job is pinned', () => {
      // The pin is the user's own mark ("keep this, whatever the automation
      // decides"), not a derived status, so it is the one thing that sits
      // beside the status glyph rather than competing with it.
      seedMergedPr();
      seedTodo('merged');
      render({ pinned: true });
      expect(labels()).toEqual(['Pinned', 'PR merged']);
    });

    it('draws no pin glyph for an unpinned job', () => {
      seedMergedPr();
      seedTodo('merged');
      render({ pinned: false });
      expect(labels()).toEqual(['PR merged']);
    });
  });
});

/**
 * The row dedupes a repeated PICTURE (`toneDrawsMergeGlyph`, asked of the icon
 * table); the job header dedupes a repeated CLAIM (`toneAssertsMerged`, asked of
 * the tone). They must answer the same for every tone, or a branch could draw
 * the merge glyph in the list while the header decided the merge was worth
 * saying again beside a `merged` task — the double badge, back by the side door.
 */
describe('the row glyph and the header verdict agree on what "landed" means', () => {
  it('holds for every tone', () => {
    const tones: PrHeaderTone[] = ['open', 'merged', 'closed', 'diverged'];
    for (const tone of tones) {
      expect(toneDrawsMergeGlyph(tone)).toBe(toneAssertsMerged(tone));
    }
  });
});
