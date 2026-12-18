// @vitest-environment jsdom
/**
 * The PR page shows the pull request's GitHub description.
 *
 * Drives the real chain — GitView → PrDetail → usePrDescription → PrDescription
 * — because the interesting part is where the body comes from: the PR list has
 * none, so selecting a PR must reach for the single-PR route and render what it
 * returns above the diff.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import type { RepoPullRequest, RepoCommitDiff } from '@runhq/server-protocol';

const fetchCommits = vi.fn();
const fetchBranches = vi.fn();
const fetchBranchSummary = vi.fn();
const fetchDiff = vi.fn();
const fetchWorktrees = vi.fn();
vi.mock('../../hooks/useProjectRepo', async () => {
  const actual = await vi.importActual<typeof import('../../hooks/useProjectRepo')>('../../hooks/useProjectRepo');
  return {
    ...actual,
    useProjectRepo: () => ({ fetchCommits, fetchBranches, fetchBranchSummary, fetchDiff, fetchWorktrees }),
  };
});

const fetchPullRequest = vi.fn();
const fetchPullRequestDiff = vi.fn();
const githubState = {
  link: { installationId: 1, repoOwner: 'o', repoName: 'r' } as unknown,
  loading: false,
  fetchPullRequests: vi.fn(),
  fetchPullRequest,
  fetchPullRequestDiff,
  mergePullRequest: vi.fn(),
  closePullRequest: vi.fn(),
  fetchPrAudits: vi.fn(),
  runPrAudit: vi.fn(),
  requestAuditFix: vi.fn(),
  requestBaseSync: vi.fn(),
};
vi.mock('../../hooks/useProjectGithub', () => ({ useProjectGithub: () => githubState }));

const jobsMap = new Map<string, { id: string; projectId: string; gitBranch: string; status: string }>();
// Partial mock: only the store surfaces this view reads are stubbed. Anything
// else — notably the repo/GitHub transports and hooks, which now live in
// @runhq/ui so the mobile Git pane shares them — falls through to the real
// module (these tests already mock ../../hooks/useProject* separately).
vi.mock('@runhq/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@runhq/ui')>()),
  useAppStore: { getState: () => ({ setProjectSettingsSection: vi.fn() }) },
  useTabStore: { getState: () => ({ selectTab: vi.fn() }) },
  useConnectionStore: (sel: (s: { serverId: string }) => unknown) => sel({ serverId: 'ws1' }),
  useServerStatusStore: (sel: (s: { features: Record<string, boolean> }) => unknown) => sel({ features: {} }),
  useAgentEntityList: () => [],
  useJobStore: (sel: (s: { createJob: () => void; jobs: typeof jobsMap }) => unknown) =>
    sel({ createJob: vi.fn(), jobs: jobsMap }),
  useTodoStore: { getState: () => ({ getTodo: () => undefined }) },
  // The Merge button names whoever else is merging, so the store chain now
  // reaches auth. Signed out here: every merge reads as unattributed.
  useAuthStore: (sel: (s: { user: { id: string } | null }) => unknown) => sel({ user: null }),
}));
vi.mock('../../pages/useServerHomeNav', () => ({ useServerHomeNav: () => ({ onOpenJob: vi.fn() }) }));
vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
  useSearchParams: () => [new URLSearchParams(), vi.fn()] as const,
  useLocation: () => ({ pathname: '/', search: '', hash: '' }),
}));
vi.mock('../github/MergeButton', () => ({
  MergeButton: () => <button type="button">MERGE_BUTTON</button>,
  DraftPrNotice: () => null,
  DRAFT_PR_MERGE_DISABLED_REASON: 'Draft PRs cannot be merged',
}));
vi.mock('../pr/PrPreviewButton', () => ({ PrPreviewButton: () => <div>PR_PREVIEW</div> }));
vi.mock('../github/PrAuditBadge', () => ({
  PrAuditBadge: () => <div>AUDIT_BADGE</div>,
  PrAuditStatus: () => <div>AUDIT_STATUS</div>,
}));

import { GitView } from './GitView';

const PR = (over: Partial<RepoPullRequest>): RepoPullRequest => ({
  number: 312,
  title: 'PR title',
  state: 'open',
  isDraft: false,
  author: 'Alice',
  headRef: 'feature',
  baseRef: 'main',
  url: 'https://github.com/o/r/pull/312',
  ...over,
});

const DIFF: RepoCommitDiff = {
  sha: 'abc',
  files: [{ path: 'src/app.ts', added: 1, deleted: 1 }],
  patch: [
    'diff --git a/src/app.ts b/src/app.ts',
    'index 1..2 100644',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1,2 +1,2 @@',
    ' keep',
    '-old',
    '+new',
  ].join('\n'),
};

describe('GitView — PR description', () => {
  // The PR pane renders inside DiffDetail, a code-split chunk (LazyDiffDetail):
  // until it loads, the pane is its "Loading changes…" fallback. Under vitest
  // the first load is an on-demand transform of DiffDetail's whole CodeMirror
  // graph (~0.7s on an idle 4-core box, past findBy's 1s on a loaded one), so
  // whichever test runs first would be timing that, not this view. Load it
  // here; the lazy boundary still suspends and resolves, from the module cache.
  beforeAll(async () => { await import('../diff/DiffDetail'); });

  beforeEach(() => {
    vi.clearAllMocks();
    jobsMap.clear();
    githubState.loading = false;
    githubState.link = { installationId: 1, repoOwner: 'o', repoName: 'r' };
    // List entries never carry a description — that is the whole reason the
    // detail pane fetches one.
    githubState.fetchPullRequests = vi.fn().mockResolvedValue([PR({ number: 312 })]);
    githubState.fetchPrAudits = vi.fn().mockResolvedValue([]);
    fetchWorktrees.mockResolvedValue({ worktrees: [] });
    fetchBranches.mockResolvedValue({ current: 'main', branches: [] });
    fetchCommits.mockResolvedValue([]);
    fetchBranchSummary.mockResolvedValue(null);
    fetchPullRequestDiff.mockResolvedValue(DIFF);
    fetchPullRequest.mockResolvedValue(PR({ body: 'Automated pull request for ticket `dc5dc5aa`.\n\nOpened by **RunHQ**.' }));
  });

  it('renders the selected PR’s GitHub description above its diff', async () => {
    render(<GitView projectId="p1" />);
    fireEvent.click(await screen.findByText('PR title'));

    const description = await screen.findByRole('region', { name: 'Pull request description' });
    expect(description.textContent).toContain('Automated pull request for ticket dc5dc5aa.');
    expect(fetchPullRequest).toHaveBeenCalledWith(312);
    // Markdown, not raw text.
    expect(description.querySelector('strong')?.textContent).toBe('RunHQ');
    // And the diff still renders beneath it.
    await waitFor(() => expect(screen.getByText('src/app.ts')).toBeTruthy());
  });

  it('shows no description panel for a PR that has none', async () => {
    fetchPullRequest.mockResolvedValue(PR({ body: null }));
    render(<GitView projectId="p1" />);
    fireEvent.click(await screen.findByText('PR title'));

    await waitFor(() => expect(screen.getByText('src/app.ts')).toBeTruthy());
    expect(screen.queryByRole('region', { name: 'Pull request description' })).toBeNull();
  });

  it('swaps in the newly selected PR’s description', async () => {
    githubState.fetchPullRequests = vi.fn().mockResolvedValue([
      PR({ number: 312 }),
      PR({ number: 313, title: 'Second PR' }),
    ]);
    fetchPullRequest.mockImplementation((n: number) => Promise.resolve(PR({ number: n, body: `Body of #${n}` })));

    render(<GitView projectId="p1" />);
    fireEvent.click(await screen.findByText('PR title'));
    expect(await screen.findByText('Body of #312')).toBeTruthy();

    fireEvent.click(screen.getByText('Second PR'));
    expect(await screen.findByText('Body of #313')).toBeTruthy();
    expect(screen.queryByText('Body of #312')).toBeNull();
  });
});
