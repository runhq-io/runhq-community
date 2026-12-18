// @vitest-environment jsdom
/**
 * The job header carries ONE status: the task-status dropdown — unless the
 * branch's pull request says something the task status does not.
 *
 * It used to carry two unconditionally. The dropdown sat on the left, right
 * after the title, and the GitHub cluster on the right had its own PR pill —
 * "Merged 9m ago", "Closed 2h ago", "PR #23". Pressing the green Merge button
 * therefore produced a purple "Merged" on each side of the header: the BE
 * advances the task to `merged` when the PR lands, and the pill said the same
 * thing again with a timestamp. The dropdown became the status, and moved into
 * the right-hand cluster with the rest of the job's state rather than being
 * glued to the title.
 *
 * That silence went too far for a task with more than ONE round of work. Open a
 * follow-up PR and the task drops back to `done` while the branch this job
 * landed keeps its merged pull request — so the job list's row drew "PR merged"
 * for the branch and the header said only "Done", with nothing to connect them
 * ("this is so confusing"). The verdict is back, in the row's own words,
 * gated on the task status not already claiming as much.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Job, Todo, ProjectGithubLink, RepoPullRequest } from '@runhq/server-protocol';
import { useConnectionStore } from '@runhq/ui';
import { JobHeader, JobHeaderActions } from './JobView';

vi.mock('./JobPreviewControl', () => ({
  JobPreviewControl: () => <button type="button">Preview</button>,
  jobPreviewAvailable: () => true,
}));
vi.mock('../hooks/useProjectGithub', () => ({
  useProjectGithub: () => ({
    link: { id: 'lnk_1', repoFullName: 'acme/app' } as unknown as ProjectGithubLink,
    loading: false,
    fetchPrAudits: vi.fn(),
    mergePullRequest: vi.fn(),
    requestConflictResolution: vi.fn(),
    requestBaseSync: vi.fn(),
    requestAuditFix: vi.fn(),
  }),
}));

// The branch's PR, swapped per test: merged (the reported redundancy), open,
// and merged-then-diverged (the one case the old pill coloured differently).
let currentPr: Partial<RepoPullRequest> | null = null;
let currentAhead: number | null = 0;
let currentMergedIntoBase: boolean | null = true;
vi.mock('../hooks/useLiveBranchPr', () => ({
  useLiveBranchPr: () => ({
    pr: currentPr,
    markMerged: vi.fn(),
    mergedIntoBase: currentMergedIntoBase,
    mergedIntoBaseAt: null,
    conflictsWithBase: false,
    ahead: currentAhead,
    statusLoading: false,
    mergeControlsReady: true,
    refresh: vi.fn(),
    probeConflicts: vi.fn(),
  }),
}));
vi.mock('../hooks/usePrAudit', () => ({
  usePrAudit: () => ({ audit: null, loaded: true, refresh: vi.fn() }),
}));
vi.mock('../pages/useServerHomeNav', () => ({
  useServerHomeNav: () => undefined,
}));

const job = {
  id: 'job_1',
  projectId: 'proj_1',
  name: 'redesign this, so "Server Dashboard"',
  status: 'completed',
  gitBranch: 'ticket-e0000054',
  createdAt: Date.now() - 3 * 3600_000,
} as unknown as Job;

const todo = {
  id: 'todo_1',
  title: 'redesign this',
  channelId: 'chan_1',
  status: 'merged',
} as unknown as Todo;

/** Stands in for TodoStatusDropdown: JobHeader only decides WHERE the slot goes. */
const statusSlot = (label: string) => (
  <button type="button" title="Update job status">{label}</button>
);
const STATUS_LABEL: Record<string, string> = { merged: 'Merged', done: 'Done' };

function renderHeader({ todo: todoOverride, ...extra }: { onBack?: () => void; todo?: Todo } = {}) {
  return render(
    <MemoryRouter>
      <JobHeader
        job={job}
        onClose={() => {}}
        {...extra}
        statusSlot={statusSlot(STATUS_LABEL[(todoOverride ?? todo).status] ?? 'Done')}
        actions={<JobHeaderActions job={job} todo={todoOverride ?? todo} />}
      />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  useConnectionStore.setState({ serverId: 'srv_1' } as never);
  (window as unknown as { matchMedia: unknown }).matchMedia = (q: string) => ({
    matches: false, media: q, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  });
  currentPr = { number: 23, state: 'merged', isDraft: false, mergedAt: new Date(Date.now() - 9 * 60_000).toISOString(), url: 'https://github.com/acme/app/pull/23' };
  currentAhead = 0;
  currentMergedIntoBase = true;
});
afterEach(() => cleanup());

describe('JobHeader — one status, on the right', () => {
  it('shows a merged task as ONE "Merged" — the status dropdown, with no "Merged … ago" pill beside it', () => {
    renderHeader();
    expect(screen.getAllByText(/^Merged/)).toHaveLength(1);
    expect(screen.queryByText(/Merged .* ago/)).toBeNull();
    expect(screen.queryByTitle(/View pull request #23/)).toBeNull();
    expect(screen.getByTitle('Update job status')).toBeTruthy();
  });

  it('has no PR pill for an open PR either — the Merge button is the open-PR affordance', () => {
    currentPr = { number: 23, state: 'open', isDraft: false, url: 'https://github.com/acme/app/pull/23' };
    currentAhead = 3;
    currentMergedIntoBase = false;
    renderHeader();
    expect(screen.queryByText('PR #23')).toBeNull();
    expect(screen.queryByTitle(/View pull request #23/)).toBeNull();
    expect(screen.getByRole('button', { name: /^merge$/i })).toBeTruthy();
  });

  it('a merged-then-diverged branch is still one status; the "New PR" button carries the divergence', () => {
    currentAhead = 2;
    currentMergedIntoBase = false;
    renderHeader();
    expect(screen.getAllByText(/^Merged/)).toHaveLength(1);
    expect(screen.queryByText(/new commits/)).toBeNull();
    expect(screen.getByRole('button', { name: /new pr/i })).toBeTruthy();
  });

  it('shows the branch\'s merged PR when the task status has moved on to another round', () => {
    // THE REGRESSION: a PR merged on this job's branch, a
    // follow-up PR on a second branch put the task back to `done`, and the job
    // list's row glyph read "PR merged" while this header read only "Done".
    renderHeader({ todo: { ...todo, status: 'done' } as Todo });
    expect(screen.getByTitle('Update job status')).toBeTruthy();
    const verdict = screen.getByLabelText('PR merged');
    expect(verdict.textContent).toContain('PR merged');
    // ...and it names the PULL REQUEST, so it can never be read as a second,
    // contradictory task status.
    expect(screen.queryByText(/^Merged$/)).toBeNull();
  });

  it('shows a closed pull request even under a merged task — that contradiction is worth seeing', () => {
    currentPr = { number: 23, state: 'closed', isDraft: false, closedAt: new Date(Date.now() - 2 * 3600_000).toISOString(), url: 'https://github.com/acme/app/pull/23' };
    currentMergedIntoBase = false;
    currentAhead = 0;
    renderHeader();
    expect(screen.getByLabelText('PR closed')).toBeTruthy();
  });

  it('never doubles the Already-merged chip', () => {
    // A branch in base whose PR still reads open is exactly what
    // AlreadyMergedChip renders on; the verdict must stay out of its way.
    currentPr = { number: 23, state: 'open', isDraft: false, url: 'https://github.com/acme/app/pull/23' };
    currentMergedIntoBase = true;
    currentAhead = 0;
    renderHeader({ todo: { ...todo, status: 'done' } as Todo });
    expect(screen.getAllByText('Already merged')).toHaveLength(1);
  });

  it('places the status dropdown in the right-hand cluster, leading it, not next to the title', () => {
    renderHeader();
    const status = screen.getByTitle('Update job status');
    const title = screen.getByText(job.name!);
    const menu = screen.getByTestId('job-header-menu-trigger');
    const wrappingBlock = screen.getByTestId('job-header-chips');
    expect(wrappingBlock.className).toMatch(/\bflex-wrap\b/);

    // The status is an item of the right-aligned wrapping block, and it LEADS
    // it — ahead of the merge status and the ⋯ menu — not a sibling of the
    // title in the left group.
    expect(wrappingBlock.contains(status)).toBe(true);
    expect(wrappingBlock.contains(title)).toBe(false);
    expect(status.compareDocumentPosition(menu) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

// On a narrow viewport the jobs pane shows the list OR the job, so the job's
// header carries the way back. The pane decides when that applies by handing
// down `onBack`; the header never invents one.
describe('JobHeader — back to the list', () => {
  it('renders a leading "Back to jobs" control only when handed onBack, and it fires it', () => {
    const onBack = vi.fn();
    renderHeader({ onBack });
    const back = screen.getByRole('button', { name: /back to jobs/i });
    const title = screen.getByText(job.name!);
    // Leads the header, ahead of the title — where the thumb expects it.
    expect(back.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(back);
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('has no back control when the list sits beside the job', () => {
    renderHeader();
    expect(screen.queryByRole('button', { name: /back to jobs/i })).toBeNull();
  });
});
