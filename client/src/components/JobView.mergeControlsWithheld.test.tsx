// @vitest-environment jsdom
/**
 * The job header must never go SILENT about merging.
 *
 * Every merge affordance in the header — Merge, Already-merged, New PR, the
 * "not mergeable yet" hint — is gated on `mergeControlsReady`, because each of
 * them is actively wrong when the branch's git signals are missing (see
 * {@link useLiveBranchPr}). That gate is right. What was missing is the other
 * half: when the controls are withheld, the header said nothing at all, so the
 * Merge button simply vanished with no explanation and no way to ask again.
 *
 * The "Checking…" placeholder that was supposed to cover it could not: it was
 * gated on `!pr`, i.e. it only appeared for a branch we knew NOTHING about. A
 * branch with a known pull request and an unreadable status — a ref this
 * checkout can't resolve (deleted on merge, never fetched), an old workspace
 * server, a project with no repo folder → 409 — hit exactly the gap: the audit
 * chip rendered off the PR, and where the Merge button belonged there was
 * whitespace, which read as the Merge button having been removed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Job, Todo, ProjectGithubLink } from '@runhq/server-protocol';
import { useConnectionStore } from '@runhq/ui';
import { JobHeaderActions } from './JobView';
import { usePrMergeStore } from '../stores/prMergeStore';

const link = { id: 'lnk_1', repoFullName: 'acme/app' } as unknown as ProjectGithubLink;

vi.mock('../hooks/useProjectGithub', () => ({
  useProjectGithub: () => ({
    link,
    loading: false,
    fetchPrAudits: vi.fn(),
    mergePullRequest: vi.fn(),
    requestConflictResolution: vi.fn(),
    requestBaseSync: vi.fn(),
    requestAuditFix: vi.fn(),
  }),
}));

/**
 * The branch's signals, swapped per case. `branch` is what the workspace's git
 * could tell us; `settled` is whether the reads have finished.
 */
let live = {
  prsPending: false,
  statusLoading: false,
  mergeControlsReady: false,
  mergedIntoBase: null as boolean | null,
  ahead: null as number | null,
};
const refreshBranchPr = vi.fn();
vi.mock('../hooks/useLiveBranchPr', () => ({
  useLiveBranchPr: ({ gitBranch }: { gitBranch: string | null }) => ({
    pr: {
      number: 7,
      state: 'open',
      isDraft: false,
      baseRef: 'master',
      headRef: gitBranch,
      url: 'https://github.com/acme/app/pull/7',
    },
    markMerged: vi.fn(),
    mergedIntoBase: live.mergedIntoBase,
    mergedIntoBaseAt: null,
    conflictsWithBase: null,
    ahead: live.ahead,
    prsPending: live.prsPending,
    prLoading: live.prsPending,
    statusLoading: live.statusLoading,
    mergeControlsReady: live.mergeControlsReady,
    refresh: refreshBranchPr,
    probeConflicts: vi.fn(),
  }),
}));
vi.mock('../hooks/usePrAudit', () => ({ usePrAudit: () => ({ audit: null, refresh: vi.fn() }) }));
vi.mock('../pages/useServerHomeNav', () => ({ useServerHomeNav: () => undefined }));

const job = { id: 'job_1', projectId: 'proj_1', gitBranch: 'ticket-e0000022' } as unknown as Job;
const todo = { id: 'todo_1', title: 'A', channelId: 'chan_1', status: 'in_progress' } as unknown as Todo;

const renderHeader = () => render(
  <MemoryRouter><JobHeaderActions job={job} todo={todo} /></MemoryRouter>,
);
const mergeBtn = () => screen.queryByRole('button', { name: /^Merge$/i });
const withheldChip = () => screen.queryByText(/Merge status unavailable/i);
const checkingChip = () => screen.queryByText(/Checking…/i);

beforeEach(() => {
  live = { prsPending: false, statusLoading: false, mergeControlsReady: false, mergedIntoBase: null, ahead: null };
  usePrMergeStore.setState({ merges: new Map() });
  useConnectionStore.setState({ serverId: 'srv_1' } as never);
});
afterEach(() => cleanup());

describe('JobHeaderActions — the header explains a withheld merge control', () => {
  it('says the status is unavailable when the reads settled without one', () => {
    // The reported shape: a known (open) PR, and a branch status the workspace
    // could not produce. The Merge button is correctly withheld — what must not
    // happen is withholding it silently.
    renderHeader();

    expect(mergeBtn()).toBeNull();
    expect(withheldChip()).not.toBeNull();
  });

  it('is itself the way to ask again', () => {
    refreshBranchPr.mockClear();
    renderHeader();

    // The remedy sits on the failure: the header's ⋯ menu no longer carries
    // a Refresh row for a task's job (it is in Details).
    fireEvent.click(screen.getByRole('button', { name: 'Merge status unavailable — try again' }));
    expect(refreshBranchPr).toHaveBeenCalled();
  });

  it('says "Checking…" — not "unavailable" — while a read is still in flight', () => {
    live = { ...live, statusLoading: true };
    renderHeader();

    expect(checkingChip()).not.toBeNull();
    expect(withheldChip()).toBeNull();
  });

  it('says "Checking…" while only the PR LIST is still loading', () => {
    // `mergeControlsReady` is false for two different reasons and they are not
    // interchangeable: a pending PR list is "still checking", never "unavailable".
    // A PR list whose read FAILED is the other case — `prsPending` false — and
    // reads as "unavailable · Refresh" rather than checking forever.
    live = { ...live, prsPending: true, mergedIntoBase: false, ahead: 3 };
    renderHeader();

    expect(checkingChip()).not.toBeNull();
    expect(withheldChip()).toBeNull();
  });

  it('shows neither placeholder once the controls are ready — the Merge button is the answer', () => {
    live = { ...live, mergeControlsReady: true, mergedIntoBase: false, ahead: 3 };
    renderHeader();

    expect(mergeBtn()).not.toBeNull();
    expect(withheldChip()).toBeNull();
    expect(checkingChip()).toBeNull();
  });
});
