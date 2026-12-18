// @vitest-environment jsdom
/**
 * The Git tab must honour a merge somebody else is already running.
 *
 * This tab fetches pull requests into its OWN local state rather than through
 * `branchStatusStore`, so it does not get that store's seeding for free. Before
 * this, reloading straight onto the Git tab while a merge was in flight painted
 * a live, clickable Merge button — clicking it only earned a 409, which is the
 * same "the button looks ready but isn't" complaint the whole change exists to
 * fix, just on a different surface.
 *
 * Asserts the seeding itself — that GitView publishes what the server told it
 * into the shared store. How a seeded PR then RENDERS is covered by
 * MergeButton.test.tsx (label/disabled/aria) and JobView.mergeReload.test.tsx
 * (the same store state driving a real button), so this file deliberately does
 * not re-render its way through the whole Git tab to re-check that.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import type { RepoPullRequest } from '@runhq/server-protocol';

const fetchPullRequests = vi.fn();
const fetchPullRequest = vi.fn();
const repoState = {
  fetchCommits: vi.fn(async () => []),
  fetchBranches: vi.fn(async () => []),
  fetchBranchSummary: vi.fn(async () => ({})),
  fetchDiff: vi.fn(),
  fetchWorktrees: vi.fn(async () => []),
};
vi.mock('../../hooks/useProjectRepo', async () => {
  const actual = await vi.importActual<typeof import('../../hooks/useProjectRepo')>('../../hooks/useProjectRepo');
  return {
    ...actual,
    useProjectRepo: () => repoState,
  };
});
// Hoisted, NOT rebuilt per render: GitView's PR-load effect keys on `link`
// identity, so returning a fresh object each render re-fires the fetch forever.
const githubState = {
  link: { installationId: 1, repoOwner: 'o', repoName: 'r' },
  loading: false,
  fetchPullRequests,
  fetchPullRequest,
  fetchPullRequestDiff: vi.fn(),
  mergePullRequest: vi.fn(),
  closePullRequest: vi.fn(),
  fetchPrAudits: vi.fn(async () => []),
  runPrAudit: vi.fn(),
  requestAuditFix: vi.fn(),
  requestBaseSync: vi.fn(),
};
vi.mock('../../hooks/useProjectGithub', () => ({ useProjectGithub: () => githubState }));

const jobsMap = new Map();
// Partial mock: only the store surfaces this view reads are stubbed. Anything
// else — notably the repo/GitHub transports and hooks, which now live in
// @runhq/ui so the mobile Git pane shares them — falls through to the real
// module (these tests already mock ../../hooks/useProject* separately).
vi.mock('@runhq/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@runhq/ui')>()),
  useAppStore: { getState: () => ({ setProjectSettingsSection: vi.fn() }) },
  useTabStore: { getState: () => ({ selectTab: vi.fn() }) },
  useConnectionStore: Object.assign(
    (sel: (s: { serverId: string }) => unknown) => sel({ serverId: 'ws1' }),
    { getState: () => ({ serverId: 'ws1' }) },
  ),
  useServerStatusStore: (sel: (s: { features: Record<string, boolean> }) => unknown) => sel({ features: {} }),
  useAgentEntityList: () => [],
  useJobStore: (sel: (s: { createJob: () => void; jobs: typeof jobsMap }) => unknown) =>
    sel({ createJob: vi.fn(), jobs: jobsMap }),
  useTodoStore: { getState: () => ({ getTodo: () => undefined }) },
  // We are signed in as someone OTHER than the merger, so the button must name them.
  useAuthStore: (sel: (s: { user: { id: string } | null }) => unknown) => sel({ user: { id: 'user_me' } }),
}));
vi.mock('../../pages/useServerHomeNav', () => ({ useServerHomeNav: () => ({ onOpenJob: vi.fn() }) }));
vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
  useSearchParams: () => [new URLSearchParams(), vi.fn()] as const,
  useLocation: () => ({ pathname: '/', search: '', hash: '' }),
}));
vi.mock('../pr/PrPreviewButton', () => ({ PrPreviewButton: () => <div>PR_PREVIEW</div> }));
vi.mock('../github/PrAuditBadge', () => ({
  PrAuditBadge: () => <div>AUDIT_BADGE</div>,
  PrAuditStatus: () => <div>AUDIT_STATUS</div>,
}));
vi.mock('../diff/LazyDiffDetail', () => ({ LazyDiffDetail: () => <div>DIFF</div> }));

import { GitView } from './GitView';
import { usePrMergeStore, prMergeKey } from '../../stores/prMergeStore';

const PR = (over: Partial<RepoPullRequest> = {}): RepoPullRequest => ({
  number: 7,
  title: 'PR title',
  state: 'open',
  isDraft: false,
  author: 'alex',
  headRef: 'feature',
  baseRef: 'main',
  url: 'https://github.com/o/r/pull/7',
  ...over,
});

const ref = { serverId: 'ws1', projectId: 'p1', prNumber: 7 };


beforeEach(() => {
  usePrMergeStore.setState({ merges: new Map() });
  fetchPullRequests.mockReset().mockResolvedValue([]);
  fetchPullRequest.mockReset().mockResolvedValue(null);
  githubState.fetchPrAudits.mockResolvedValue([]);
});

describe('GitView honours an in-flight merge from its own PR load', () => {
  it('shows the PR as busy and names the merger after a cold load', async () => {
    fetchPullRequests.mockResolvedValue([
      PR({ mergeInFlight: { userId: 'user_alex', userName: 'Alex', startedAt: 1 } }),
    ]);
    render(<GitView projectId="p1" />);

    await waitFor(() => {
      expect(usePrMergeStore.getState().merges.get(prMergeKey(ref))?.serverInFlight)
        .toEqual({ userId: 'user_alex', userName: 'Alex' });
    });
    // Present on screen, and published for every other surface showing this PR.
    expect(await screen.findByText('PR title')).toBeTruthy();
  });

  it('leaves the button live when the server says nobody is merging', async () => {
    fetchPullRequests.mockResolvedValue([PR({ mergeInFlight: null })]);
    render(<GitView projectId="p1" />);

    await screen.findByText('PR title');
    // `null` is an answer: nothing is left in the store for this PR.
    expect(usePrMergeStore.getState().merges.get(prMergeKey(ref))).toBeUndefined();
  });

  it('does not clear a local merge when the source omits the field entirely', async () => {
    // An older server never sets `mergeInFlight`; that is no information, not
    // "nobody is merging", and must not wipe a merge we are running ourselves.
    usePrMergeStore.getState().begin(ref);
    fetchPullRequests.mockResolvedValue([PR()]);
    render(<GitView projectId="p1" />);

    await screen.findByText('PR title');
    expect(usePrMergeStore.getState().merges.get(prMergeKey(ref))?.localMerging).toBe(true);
  });
});
