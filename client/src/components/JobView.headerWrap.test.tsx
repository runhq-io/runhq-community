// @vitest-environment jsdom
/**
 * The job header's right side is three items now — the task status, the merge
 * status and the [⋯] menu — so it fits on one row (see
 * JobView.headerOverflow.test.tsx for what moved into the menu). The wrapping
 * machinery it used to need every day it still needs on the one day that
 * matters: a FAILURE notice (a refused merge, a PR that would not open) is
 * reported beside the merge status rather than buried in the menu, and those
 * chips carry a sentence.
 *
 * So the rules below stand, and are pinned here: every chip is its OWN flex
 * item of the wrapping block (a non-wrapping sub-cluster is one atomic item,
 * and once wider than the block it overflows out of the START edge —
 * `justify-end` pushes overflow left — and paints over "Started 16h ago"), the
 * block can never be narrower than its widest chip, and the shape flips on the
 * HEADER's own width rather than the viewport's.
 *
 * jsdom does no layout, so this pins the structure the layout depends on.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Job, Todo, ProjectGithubLink } from '@runhq/server-protocol';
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
vi.mock('../hooks/useLiveBranchPr', () => ({
  useLiveBranchPr: () => ({
    pr: { number: 23, state: 'open', isDraft: false, url: 'https://github.com/acme/app/pull/23' },
    markMerged: vi.fn(),
    mergedIntoBase: false,
    mergedIntoBaseAt: null,
    conflictsWithBase: false,
    ahead: 3,
    statusLoading: false,
    mergeControlsReady: true,
    refresh: vi.fn(),
    probeConflicts: vi.fn(),
  }),
}));
vi.mock('../hooks/usePrAudit', () => ({
  usePrAudit: () => ({ audit: { id: 'a1', status: 'running', prNumber: 23 }, loaded: true, refresh: vi.fn() }),
}));
vi.mock('../pages/useServerHomeNav', () => ({
  useServerHomeNav: () => undefined,
}));

const job = {
  id: 'job_1',
  projectId: 'proj_1',
  name: 'optimize game',
  status: 'needs_help',
  statusSummary: 'Interactive CLI waiting for input at shell prompt',
  gitBranch: 'ticket-e0000014',
  createdAt: Date.now() - 16 * 3600_000,
} as unknown as Job;

const todo = {
  id: 'todo_1',
  title: 'optimize game',
  channelId: 'chan_1',
  status: 'in_progress',
} as unknown as Todo;

beforeEach(() => {
  useConnectionStore.setState({ serverId: 'srv_1' } as never);
  // jsdom has no matchMedia; useIsMobile subscribes to one on mount.
  (window as unknown as { matchMedia: unknown }).matchMedia = (q: string) => ({
    matches: false, media: q, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  });
});
afterEach(() => cleanup());

describe('JobHeader — the right side wraps chip by chip', () => {
  it('lays every chip out as a direct item of the wrapping block', () => {
    render(
      <MemoryRouter>
        <JobHeader
          job={job}
          onClose={() => {}}
          statusSlot={<button type="button" title="Update job status">In Progress</button>}
          actions={<JobHeaderActions job={job} todo={todo} />}
        />
      </MemoryRouter>,
    );

    const wrappingBlock = screen.getByTestId('job-header-chips');
    expect(wrappingBlock.className).toMatch(/\bflex-wrap\b/);

    // Everything the row carries: the task status, the merge status, and the
    // menu holding the rest.
    const chips = [
      screen.getByTitle('Update job status'),
      screen.getByRole('button', { name: /^merge$/i }),
      screen.getByTestId('job-header-menu-trigger'),
    ];
    // One chip per flex item: the item of the wrapping block that carries a
    // chip carries no other. (A chip may own a small wrapper — the Merge split
    // button — but never a sibling chip.)
    const itemOf = (chip: HTMLElement) => {
      let node: HTMLElement = chip;
      while (node.parentElement !== wrappingBlock) node = node.parentElement!;
      return node;
    };
    const items = chips.map(itemOf);
    expect(new Set(items).size, 'chips share a flex item, so they cannot wrap independently').toBe(chips.length);
  });

  /**
   * The [⋯] menu is the last thing on the row: it is the door to everything
   * the header no longer spells out, and a door that moves is a door nobody
   * finds.
   */
  it('ends the row with the ⋯ menu', () => {
    render(
      <MemoryRouter>
        <JobHeader
          job={job}
          onClose={() => {}}
          statusSlot={<button type="button" title="Update job status">In Progress</button>}
          actions={<JobHeaderActions job={job} todo={todo} />}
        />
      </MemoryRouter>,
    );

    const wrappingBlock = screen.getByTestId('job-header-chips');
    const trigger = screen.getByTestId('job-header-menu-trigger');
    expect(wrappingBlock.lastElementChild!.contains(trigger)).toBe(true);
  });
});

/**
 * A narrow header has no room for both the title group and a right-aligned
 * chip block on ONE row. It used to be decided by a threshold — "stack below
 * 64rem of header width" — because the cluster of the day (Deployed →
 * production, refresh, audit, View Task, Preview) never fitted anyway; that
 * rule then cost a second row on every pane under 1024px for the three chips
 * that replaced it, which need ~230px.
 *
 * `flex-wrap` alone decides it now — and the TITLE yields first. The title
 * group offers the line only a floor (`basis-40`) and grows into what the
 * chips leave, truncating; the chip block offers its whole one-row width. When
 * the title group offered its full max-content width instead, a phone put the
 * chips on a second row with half of the first one empty ("the job header
 * consuming two rows because content squeezing"). A failure notice beside the
 * merge status can still earn the chips a row of their own on a phone; the
 * title group is then ONE shrinking item above it, not a group that breaks
 * apart.
 */
describe('JobHeader — the chips take a row of their own only when they do not fit', () => {
  it('lets the chip block wrap under a title group that stays one item', () => {
    render(
      <MemoryRouter>
        <JobHeader
          job={job}
          onClose={() => {}}
          onBack={() => {}}
          statusSlot={<button type="button" title="Update job status">In Progress</button>}
          actions={<JobHeaderActions job={job} todo={todo} />}
        />
      </MemoryRouter>,
    );

    const chipRow = screen.getByTestId('job-header-chips');
    const header = chipRow.parentElement!;

    // No threshold: the header wraps when the content asks for it, at any
    // width, and nothing flips it back to nowrap.
    expect(header.className).toMatch(/\bflex-wrap\b/);
    expect(header.className).not.toMatch(/flex-nowrap/);

    // The chip block offers the line its full one-row width (it does not
    // grow, so the title gets the slack) and stays right-aligned on a line of
    // its own, so it never drifts away from the corner the ⋯ belongs in.
    expect(chipRow.className).toMatch(/\bflex-initial\b/);
    expect(chipRow.className).toMatch(/\bml-auto\b/);
    expect(chipRow.className).toMatch(/\bjustify-end\b/);
    expect(chipRow.className).not.toMatch(/\bflex-1\b|\bbasis-full\b/);

    // The title group is ONE item of the header — the back chevron, the title
    // and the "Needs your input" badge share a parent that is a direct child of
    // the header — so on the first row it shrinks (the title truncates) instead
    // of breaking the badge onto a row of its own.
    const title = screen.getByText('optimize game');
    const badge = screen.getByText('Needs your input');
    const back = screen.getByLabelText('Back to jobs');
    const titleGroup = title.parentElement!;
    expect(titleGroup.parentElement).toBe(header);
    expect(titleGroup).not.toBe(header);
    expect(titleGroup.contains(badge)).toBe(true);
    expect(titleGroup.contains(back)).toBe(true);
    expect(titleGroup.className).toMatch(/\bmin-w-0\b/);
    // ...and it is what yields: it claims only a floor of the line and grows
    // into the rest, so the chips keep the title's line while it can truncate.
    expect(titleGroup.className).toMatch(/\bgrow\b/);
    expect(titleGroup.className).toMatch(/\bbasis-40\b/);
  });

  it('shows the needs-input badge as its icon on a phone-width header', () => {
    render(
      <MemoryRouter>
        <JobHeader
          job={job}
          onClose={() => {}}
          statusSlot={<button type="button" title="Update job status">In Progress</button>}
          actions={<JobHeaderActions job={job} todo={todo} />}
        />
      </MemoryRouter>,
    );
    // The words stay for screen readers and come back once the HEADER (not
    // the viewport) has room for them.
    const label = screen.getByText('Needs your input');
    expect(label.className).toMatch(/(^|\s)sr-only(\s|$)/);
    expect(label.className).toMatch(/\[@container\(min-width:36rem\)\]:not-sr-only/);
  });
});

/**
 * The header's width is NOT the viewport's. A job pane shares the window with
 * the jobs list, the project sidebar and the agent-chat dock, so on a 1470px
 * desktop the header itself is routinely ~560px — narrower than a phone held
 * sideways. Keying its shape on `lg:` (a VIEWPORT query) meant that header took
 * the wide branch: one row, the chip block squeezed into the sliver left over,
 * every chip on a row of its own and the widest of them ("Already merged",
 * 114px in a ~150px block) overflowing out of the block's start edge —
 * `justify-end` pushes overflow left — straight over "Started 5h ago".
 * The header broke apart when the pane was narrow; reproduced at pane widths 560/430/390 under a
 * 1470px viewport.
 *
 * The header therefore measures ITSELF: it is a query container, and the same
 * 64rem the viewport breakpoint used now applies to its own inline size. What
 * it still decides is the header's PADDING (a roomy header breathes, a narrow
 * one does not waste the gutter); the wrap is the content's business.
 *
 * jsdom does no layout and implements no container queries, so this pins the
 * mechanism; the rendered result was verified in Chromium at 1400/1000/760/
 * 560/430/390px of header width.
 */
describe('JobHeader — its shape follows its OWN width, not the viewport', () => {
  const renderHeader = () =>
    render(
      <MemoryRouter>
        <JobHeader
          job={job}
          onClose={() => {}}
          statusSlot={<button type="button" title="Update job status">In Progress</button>}
          actions={<JobHeaderActions job={job} todo={todo} />}
        />
      </MemoryRouter>,
    );

  it('is its own query container, so the header responds to the pane it sits in', () => {
    renderHeader();
    const chipRow = screen.getByTestId('job-header-chips');
    const header = chipRow.parentElement!;
    const container = header.parentElement!;

    // The container-type element must be an ANCESTOR of what queries it — a
    // container cannot query itself, and the header row's own flex-wrap is one
    // of the things that flips.
    expect(container.className).toMatch(/\[container-type:inline-size\]/);
    expect(container.contains(header)).toBe(true);
  });

  it('keys every shape change on the header width, never on the viewport', () => {
    renderHeader();
    const chipRow = screen.getByTestId('job-header-chips');
    const header = chipRow.parentElement!;
    const titleGroup = screen.getByText('optimize game').parentElement!;

    // No viewport breakpoint may decide the header's shape: that is the bug.
    // (`sm:`/`md:` on individual chips is a different question — whether a chip
    // is worth its words on a small SCREEN — and stays.)
    for (const el of [header, chipRow, titleGroup]) {
      expect(el.className, `${el.className} still switches shape on the viewport`)
        .not.toMatch(/(^|\s)(sm|md|lg|xl|2xl):(flex|basis|justify|px|pr|pl)/);
    }
    // What the header's own width still decides: its gutters.
    expect(header.className).toMatch(/\[@container\(min-width:64rem\)\]:pl-4/);
    expect(header.className).toMatch(/\[@container\(min-width:64rem\)\]:pr-12/);
  });

  /**
   * Defence in depth for the overlap itself, independent of the threshold: a
   * wrapping flex block's min-content width is its widest item, so `min-w-min`
   * makes it impossible for the block to be narrower than the widest chip in
   * it — and therefore impossible for a chip to overflow out of the start edge
   * over the title, whatever the header's width or how fat the cluster grows.
   * Space comes out of the title instead, which truncates.
   */
  it('never lets the chip block shrink below its widest chip', () => {
    renderHeader();
    const chipRow = screen.getByTestId('job-header-chips');
    expect(chipRow.className).toMatch(/\bmin-w-min\b/);
    expect(chipRow.className).not.toMatch(/\bmin-w-0\b/);
  });
});
