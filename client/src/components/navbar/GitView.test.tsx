// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent, within, act } from '@testing-library/react';
import type { RepoCommit, RepoWorktree, RepoPullRequest, PrAudit, WorktreeMetricsUpdatedPayload } from '@runhq/server-protocol';

// ── Repo hook (worktrees / branches / commits) ──────────────────────────────
const fetchCommits = vi.fn();
const fetchBranches = vi.fn();
const fetchBranchSummary = vi.fn();
const fetchDiff = vi.fn();
const fetchWorktrees = vi.fn();
const deleteWorktrees = vi.fn();
vi.mock('../../hooks/useProjectRepo', async () => {
  const actual = await vi.importActual<typeof import('../../hooks/useProjectRepo')>(
    '../../hooks/useProjectRepo',
  );
  return {
    ...actual, // keep the real RepoRequestError class
    useProjectRepo: () => ({ fetchCommits, fetchBranches, fetchBranchSummary, fetchDiff, fetchWorktrees, deleteWorktrees }),
  };
});

// ── GitHub hook (pull requests) ──────────────────────────────────────────────
const githubState: {
  link: unknown;
  loading: boolean;
  fetchPullRequests: ReturnType<typeof vi.fn>;
  fetchPullRequest: ReturnType<typeof vi.fn>;
  fetchPullRequestDiff: ReturnType<typeof vi.fn>;
  mergePullRequest: ReturnType<typeof vi.fn>;
  closePullRequest: ReturnType<typeof vi.fn>;
  fetchPrAudits: ReturnType<typeof vi.fn>;
  runPrAudit: ReturnType<typeof vi.fn>;
  requestAuditFix: ReturnType<typeof vi.fn>;
  requestBaseSync: ReturnType<typeof vi.fn>;
} = {
  link: null,
  loading: false,
  fetchPullRequests: vi.fn(),
  fetchPullRequest: vi.fn(),
  fetchPullRequestDiff: vi.fn(),
  mergePullRequest: vi.fn(),
  closePullRequest: vi.fn(),
  fetchPrAudits: vi.fn(),
  runPrAudit: vi.fn(),
  requestAuditFix: vi.fn(),
  requestBaseSync: vi.fn(),
};
vi.mock('../../hooks/useProjectGithub', () => ({
  useProjectGithub: () => githubState,
}));

// Stores the view reads.
const selectTab = vi.fn();
const setProjectSettingsSection = vi.fn();
const createJob = vi.fn();
// Stable, test-controllable maps the render-time selectors read from. Mutated by
// individual tests (and cleared in beforeEach) to stage jobs/todos for a branch.
const jobsMap = new Map<string, { id: string; projectId: string; gitBranch: string; status: string; todoId?: string }>();
const todosMap = new Map<string, { id: string; title: string; channelId: string }>();
// Connected server's self-reported capabilities (GET /info). Tests toggle this to
// stage an up-to-date server (advertises githubJobDispatch) vs. a legacy one that
// omits it. Cleared in beforeEach.
const serverFeatures: { githubJobDispatch?: boolean } = {};
// Partial mock: only the store surfaces this view reads are stubbed. Anything
// else — notably the repo/GitHub transports and hooks, which now live in
// @runhq/ui so the mobile Git pane shares them — falls through to the real
// module (these tests already mock ../../hooks/useProject* separately).
vi.mock('@runhq/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@runhq/ui')>()),
  useAuthStore: (sel: (s: { user: { id: string } | null }) => unknown) => sel({ user: null }),
  useAppStore: { getState: () => ({ setProjectSettingsSection }) },
  useTabStore: { getState: () => ({ selectTab }) },
  useConnectionStore: (sel: (s: { serverId: string }) => unknown) => sel({ serverId: 'ws1' }),
  useServerStatusStore: (sel: (s: { features: { githubJobDispatch?: boolean } }) => unknown) =>
    sel({ features: serverFeatures }),
  useAgentEntityList: () => [],
  useJobStore: (sel: (s: { createJob: typeof createJob; jobs: typeof jobsMap }) => unknown) =>
    sel({ createJob, jobs: jobsMap }),
  useTodoStore: { getState: () => ({ getTodo: (id: string) => todosMap.get(id) }) },
}));

// "View job" routes through the shared job-nav helper; spy on it so the test can
// assert the link opens the right job without pulling the real nav store tree in.
const onOpenJob = vi.fn();
vi.mock('../../pages/useServerHomeNav', () => ({
  useServerHomeNav: () => ({ onOpenJob }),
}));

// react-router — controllable navigate + ?pr= search params.
const navigate = vi.fn();
let searchParams = new URLSearchParams();
// Off the Git path by default, so `?view=` is neither read nor written.
let pathname = '/';
const setSearchParams = vi.fn();
vi.mock('react-router-dom', () => ({
  useNavigate: () => navigate,
  useSearchParams: () => [searchParams, setSearchParams] as const,
  useLocation: () => ({ pathname, search: `?${searchParams}`, hash: '' }),
}));

// Heavy children stubbed so the test focuses on GitView's own behavior.
vi.mock('../diff/DiffDetail', () => ({
  DiffDetail: ({ title, onBack, onFix }: { title: React.ReactNode; onBack: () => void; onFix?: () => void }) => (
    <div>
      <span>DIFF_DETAIL</span>
      <div>{title}</div>
      <button type="button" onClick={onBack}>back</button>
      {onFix && <button type="button" onClick={onFix}>Fix issues</button>}
    </div>
  ),
}));
vi.mock('../github/MergeButton', () => ({
  // Functional stub: a real "Merge" button that drives onMerge (default method),
  // so tests can exercise the post-merge base-sync flow. Also re-exports the
  // disabled-reason constant GitView imports alongside it.
  MergeButton: ({ onMerge }: { onMerge: (m: string) => void }) => (
    <button type="button" onClick={() => onMerge('merge')}>MERGE_BUTTON</button>
  ),
  DRAFT_PR_MERGE_DISABLED_REASON: 'Draft PRs cannot be merged',
}));
vi.mock('../pr/PrPreviewButton', () => ({
  PrPreviewButton: () => <div>PR_PREVIEW</div>,
}));
vi.mock('../github/PrAuditBadge', () => ({
  PrAuditBadge: () => <div>AUDIT_BADGE</div>,
  PrAuditStatus: () => <div>AUDIT_STATUS</div>,
}));

import { GitView } from './GitView';
import { GithubApiError } from '../../api/githubApi';
import { useBaseBranchSyncStore } from '../../stores/baseBranchSyncStore';
import { isPanelCollapsed, resetCollapsiblePanelsForTests } from '../../stores/collapsiblePanels';

const COMMIT = (over: Partial<RepoCommit>): RepoCommit => ({
  sha: 'a'.repeat(40),
  shortSha: 'aaaaaaa',
  author: 'Alice',
  email: 'alice@example.com',
  committer: 'Alice',
  committerEmail: 'alice@example.com',
  timestamp: Date.now() - 60_000,
  parents: [],
  subject: 'first commit',
  ...over,
});

const WORKTREE = (over: Partial<RepoWorktree>): RepoWorktree => ({
  branch: 'ticket-abcd1234',
  worktreePath: '/home/runhq/worktrees/ticket-abcd1234',
  headCommit: 'f'.repeat(40),
  task: null,
  sizeBytes: null,
  sizePending: false,
  createdAt: null,
  updatedAt: null,
  mergedIntoBase: null,
  aheadOfBase: null,
  divergencePending: false,
  ...over,
});

const PR = (over: Partial<RepoPullRequest>): RepoPullRequest => ({
  number: 1,
  title: 'PR title',
  state: 'open',
  isDraft: false,
  author: 'Alice',
  headRef: 'feature',
  baseRef: 'main',
  url: 'https://github.com/o/r/pull/1',
  ...over,
});

const showSub = (name: 'PRs' | 'Branches' | 'Worktrees') =>
  fireEvent.click(screen.getByRole('tab', { name }));

const linkProject = (pulls: RepoPullRequest[]) => {
  githubState.link = { installationId: 1, repoOwner: 'o', repoName: 'r' };
  githubState.fetchPullRequests = vi.fn().mockResolvedValue(pulls);
};

// jsdom doesn't implement scrollIntoView (real browsers do); the Worktrees table
// calls it to reveal a PR-linked row. Shim it so the component doesn't throw.
window.HTMLElement.prototype.scrollIntoView = vi.fn();

describe('GitView', () => {
  beforeEach(() => {
    useBaseBranchSyncStore.getState().clearAll();
    localStorage.clear();
    resetCollapsiblePanelsForTests();
    fetchCommits.mockReset();
    fetchBranches.mockReset();
    fetchBranchSummary.mockReset();
    fetchDiff.mockReset();
    fetchWorktrees.mockReset();
    deleteWorktrees.mockReset();
    selectTab.mockReset();
    setProjectSettingsSection.mockReset();
    navigate.mockReset();
    onOpenJob.mockReset();
    jobsMap.clear();
    todosMap.clear();
    delete serverFeatures.githubJobDispatch;
    searchParams = new URLSearchParams();
    pathname = '/';
    setSearchParams.mockReset();
    fetchBranches.mockResolvedValue({ current: 'main', branches: [] });
    fetchBranchSummary.mockResolvedValue(null);
    fetchWorktrees.mockResolvedValue({ worktrees: [] });
    fetchCommits.mockResolvedValue([]);
    githubState.link = null;
    githubState.loading = false;
    githubState.fetchPullRequests = vi.fn().mockResolvedValue([]);
    // Default: the single-PR fast path finds nothing (e.g. a server without the
    // route) — tests that exercise it stub a real PR explicitly.
    githubState.fetchPullRequest = vi.fn().mockRejectedValue(new Error('not found'));
    githubState.fetchPullRequestDiff = vi.fn().mockResolvedValue({ files: [], patch: '' });
    githubState.mergePullRequest = vi.fn();
    githubState.closePullRequest = vi.fn();
    githubState.fetchPrAudits = vi.fn().mockResolvedValue([] as PrAudit[]);
    githubState.runPrAudit = vi.fn();
    githubState.requestAuditFix = vi.fn();
    githubState.requestBaseSync = vi.fn();
  });

  it('exposes the three sub-tabs and defaults to PRs', () => {
    render(<GitView projectId="p1" />);
    expect(screen.getByRole('tab', { name: 'PRs' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Branches' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Worktrees' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'PRs' }).getAttribute('aria-selected')).toBe('true');
    // PRs is the default — with no GitHub link it shows the connect prompt.
    expect(screen.getAllByText(/no github repository linked/i).length).toBeGreaterThanOrEqual(1);
  });

  it('lists pull requests in the sidebar and opens a PR diff on select', async () => {
    linkProject([
      PR({ number: 10, title: 'Add navbar tabs' }),
      PR({ number: 11, title: 'Fix commits endpoint' }),
    ]);
    render(<GitView projectId="p1" />);
    await waitFor(() => expect(screen.getByText('Add navbar tabs')).toBeTruthy());
    expect(githubState.fetchPullRequests).toHaveBeenCalledWith('all');

    fireEvent.click(screen.getByText('Add navbar tabs'));
    // The diff opens for the selected PR — its header carries "#10".
    await waitFor(() => expect(screen.getByText('DIFF_DETAIL')).toBeTruthy());
    expect(screen.getByText('#10')).toBeTruthy();
  });

  describe('?view= keeps the open sub-tab across a refresh', () => {
    const GIT_PATH = '/server/ws1/project/p1/commits';
    const selected = (name: string) =>
      screen.getByRole('tab', { name }).getAttribute('aria-selected');
    /** The query the last `setSearchParams` updater produced from `prev`. */
    const written = (prev: URLSearchParams) => {
      const update = setSearchParams.mock.calls.at(-1)?.[0] as (p: URLSearchParams) => URLSearchParams;
      return update(prev).toString();
    };

    it('opens the sub-tab a refresh left in ?view=', () => {
      pathname = GIT_PATH;
      searchParams = new URLSearchParams('view=worktrees');
      render(<GitView projectId="p1" />);
      expect(selected('Worktrees')).toBe('true');
      expect(setSearchParams).not.toHaveBeenCalled();
    });

    it('writes the picked sub-tab to ?view=, replacing the history entry', () => {
      pathname = GIT_PATH;
      render(<GitView projectId="p1" />);
      showSub('Worktrees');
      expect(setSearchParams).toHaveBeenLastCalledWith(expect.any(Function), { replace: true });
      expect(written(new URLSearchParams())).toBe('view=worktrees');
    });

    it('?view= beats the sub-tab a ?pr= deep-link implies, keeping the PR selected', () => {
      pathname = GIT_PATH;
      searchParams = new URLSearchParams('pr=11&view=branches');
      render(<GitView projectId="p1" />);
      expect(selected('Branches')).toBe('true');
    });

    it('records PRs explicitly when leaving a ?branch= deep-link for it', () => {
      pathname = GIT_PATH;
      searchParams = new URLSearchParams('branch=feat');
      render(<GitView projectId="p1" />);
      expect(selected('Branches')).toBe('true');
      showSub('PRs');
      expect(written(new URLSearchParams('branch=feat'))).toBe('branch=feat&view=prs');
    });

    it('neither reads nor writes ?view= while another tab owns the URL', () => {
      pathname = '/server/ws1/project/p1/todo';
      searchParams = new URLSearchParams('view=worktrees');
      render(<GitView projectId="p1" />);
      expect(selected('PRs')).toBe('true');
      showSub('Branches');
      expect(setSearchParams).not.toHaveBeenCalled();
    });
  });

  it('honors a ?pr= deep-link: forces the PRs sub-tab and opens that PR', async () => {
    searchParams = new URLSearchParams('pr=11');
    linkProject([
      PR({ number: 10, title: 'First PR' }),
      PR({ number: 11, title: 'Target PR' }),
    ]);
    render(<GitView projectId="p1" />);
    await waitFor(() => expect(screen.getByText('DIFF_DETAIL')).toBeTruthy());
    // The deep-linked PR (#11) is the one whose diff opened ("#11" is unique to
    // the diff header; the title also shows in the persistent sidebar row).
    expect(screen.getByText('#11')).toBeTruthy();
    expect(screen.getAllByText('Target PR').length).toBeGreaterThanOrEqual(1);
  });

  it('renders a ?pr= deep-link via the single-PR fast path while the list is still loading', async () => {
    searchParams = new URLSearchParams('pr=11');
    githubState.link = { installationId: 1, repoOwner: 'o', repoName: 'r' };
    // The full list never resolves — a repo with hundreds of PRs mid-pagination.
    githubState.fetchPullRequests = vi.fn().mockReturnValue(new Promise(() => {}));
    githubState.fetchPullRequest = vi.fn().mockResolvedValue(PR({ number: 11, title: 'Target PR', state: 'merged' }));
    render(<GitView projectId="p1" />);
    // The target PR's diff opens without the list ever finishing.
    await waitFor(() => expect(screen.getByText('DIFF_DETAIL')).toBeTruthy());
    expect(screen.getByText('#11')).toBeTruthy();
    expect(screen.getByText('Target PR')).toBeTruthy();
    expect(githubState.fetchPullRequest).toHaveBeenCalledWith(11);
    // The sidebar honestly reports the list is still loading in the background.
    expect(screen.getByText(/loading pull requests/i)).toBeTruthy();
  });

  it('still opens a ?pr= deep-link from the list when the single-PR route is unavailable', async () => {
    searchParams = new URLSearchParams('pr=11');
    linkProject([PR({ number: 11, title: 'Target PR' })]);
    // A version-skewed server 404s the fast path; the list load must cover it.
    githubState.fetchPullRequest = vi.fn().mockRejectedValue(new Error('404'));
    render(<GitView projectId="p1" />);
    await waitFor(() => expect(screen.getByText('DIFF_DETAIL')).toBeTruthy());
    expect(screen.getByText('#11')).toBeTruthy();
  });

  it('drops the fast-path PR when the repo link changes and the new list lacks it', async () => {
    searchParams = new URLSearchParams('pr=11');
    githubState.link = { installationId: 1, repoOwner: 'o', repoName: 'r' };
    // The old repo's list never lands (mid-crawl when the project is relinked).
    githubState.fetchPullRequests = vi.fn().mockReturnValue(new Promise(() => {}));
    githubState.fetchPullRequest = vi.fn().mockResolvedValue(PR({ number: 11, title: 'Old repo PR' }));
    const { rerender } = render(<GitView projectId="p1" />);
    await waitFor(() => expect(screen.getByText('DIFF_DETAIL')).toBeTruthy());

    // Relink to a different repo: no #11 there — the single-PR fetch 404s and
    // the new list doesn't contain it.
    githubState.link = { installationId: 2, repoOwner: 'o2', repoName: 'r2' };
    githubState.fetchPullRequests = vi.fn().mockResolvedValue([PR({ number: 5, title: 'Other repo PR' })]);
    githubState.fetchPullRequest = vi.fn().mockRejectedValue(new Error('404'));
    rerender(<GitView projectId="p1" />);
    await waitFor(() => expect(screen.getByText('Other repo PR')).toBeTruthy());
    // The OLD repo's PR must not linger in the detail pane — its actions would
    // now fire against the new repo.
    expect(screen.queryByText('Old repo PR')).toBeNull();
    expect(screen.queryByText('DIFF_DETAIL')).toBeNull();
  });

  it('a stale initial list load cannot overwrite a newer pr:linked refetch', async () => {
    // Capture the pr:linked live-push subscription GitView installs.
    let firePrLinked: ((p: { projectId?: string; number: number }) => void) | undefined;
    (window as any).server = {
      github: { onPrLinked: (cb: typeof firePrLinked) => { firePrLinked = cb; return () => {}; } },
    };
    try {
      searchParams = new URLSearchParams('pr=11');
      githubState.link = { installationId: 1, repoOwner: 'o', repoName: 'r' };
      githubState.fetchPullRequest = vi.fn().mockResolvedValue(PR({ number: 11, title: 'Target PR', state: 'merged' }));
      // First call: the slow initial crawl, holding a STALE open snapshot of #11.
      // Second call: the pr:linked refetch, returning the fresh merged state.
      let resolveInitial!: (v: RepoPullRequest[]) => void;
      githubState.fetchPullRequests = vi.fn()
        .mockReturnValueOnce(new Promise<RepoPullRequest[]>((res) => { resolveInitial = res; }))
        .mockResolvedValueOnce([PR({ number: 11, title: 'Target PR', state: 'merged' })]);
      render(<GitView projectId="p1" />);
      await waitFor(() => expect(firePrLinked).toBeTruthy());
      await waitFor(() => expect(screen.getByText('DIFF_DETAIL')).toBeTruthy());

      // The merge lands server-side → pr:linked push → quiet refetch (fresh).
      firePrLinked!({ projectId: 'p1', number: 11 });
      await waitFor(() => expect(githubState.fetchPullRequests).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.queryByText('MERGE_BUTTON')).toBeNull());

      // The stale crawl finally lands. It started EARLIER, so it must not
      // overwrite the fresher refetch — a merged PR must not flip back to open
      // and re-offer Merge (GitHub would 405 it).
      resolveInitial([PR({ number: 11, title: 'Target PR', state: 'open' })]);
      await waitFor(() => expect(screen.getByText('Target PR')).toBeTruthy());
      expect(screen.queryByText('MERGE_BUTTON')).toBeNull();
    } finally {
      delete (window as any).server;
    }
  });

  it('a failed pr:linked refetch cannot discard a pending initial load (no eternal spinner)', async () => {
    let firePrLinked: ((p: { projectId?: string; number: number }) => void) | undefined;
    (window as any).server = {
      github: { onPrLinked: (cb: typeof firePrLinked) => { firePrLinked = cb; return () => {}; } },
    };
    try {
      githubState.link = { installationId: 1, repoOwner: 'o', repoName: 'r' };
      // First call: the initial crawl, still in flight. Second call: the
      // pr:linked quiet refetch, which fails transiently.
      let resolveInitial!: (v: RepoPullRequest[]) => void;
      githubState.fetchPullRequests = vi.fn()
        .mockReturnValueOnce(new Promise<RepoPullRequest[]>((res) => { resolveInitial = res; }))
        .mockRejectedValueOnce(new Error('transient'));
      render(<GitView projectId="p1" />);
      await waitFor(() => expect(firePrLinked).toBeTruthy());

      firePrLinked!({ projectId: 'p1', number: 11 });
      await waitFor(() => expect(githubState.fetchPullRequests).toHaveBeenCalledTimes(2));

      // The initial crawl still succeeds — its result is the ONLY data anyone
      // has. Discarding it because a newer (failed) fetch superseded it would
      // leave the sidebar on the spinner forever.
      resolveInitial([PR({ number: 11, title: 'Crawled PR' })]);
      await waitFor(() => expect(screen.getByText('Crawled PR')).toBeTruthy());
      expect(screen.queryByText(/loading pull requests/i)).toBeNull();
    } finally {
      delete (window as any).server;
    }
  });

  it('a successful older load clears the error a newer failed load left behind', async () => {
    searchParams = new URLSearchParams('pr=11');
    githubState.link = { installationId: 1, repoOwner: 'o', repoName: 'r' };
    // First call: the slow initial crawl. Second call: the post-merge reload,
    // which fails transiently and surfaces an error.
    let resolveInitial!: (v: RepoPullRequest[]) => void;
    githubState.fetchPullRequests = vi.fn()
      .mockReturnValueOnce(new Promise<RepoPullRequest[]>((res) => { resolveInitial = res; }))
      .mockRejectedValueOnce(new Error('boom'));
    githubState.fetchPullRequest = vi.fn().mockResolvedValue(PR({ number: 11, title: 'Target PR', state: 'open' }));
    githubState.mergePullRequest = vi.fn().mockResolvedValue({ merged: true, message: 'ok' });
    render(<GitView projectId="p1" />);
    // The fast path renders the open PR — merge it while the crawl still runs.
    await waitFor(() => expect(screen.getByText('MERGE_BUTTON')).toBeTruthy());
    fireEvent.click(screen.getByText('MERGE_BUTTON'));
    await waitFor(() => expect(githubState.fetchPullRequests).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByText(/couldn.{1,2}t load pull requests/i)).toBeTruthy());

    // The older crawl lands with the only usable list — it must render, not
    // stay hidden behind the failed reload's stale error.
    resolveInitial([PR({ number: 11, title: 'Target PR', state: 'merged' })]);
    await waitFor(() => expect(screen.queryByText(/couldn.{1,2}t load pull requests/i)).toBeNull());
    expect(screen.getAllByText('Target PR').length).toBeGreaterThanOrEqual(1);
  });

  it('a crawl from a previously linked repo can never apply after a relink', async () => {
    githubState.link = { installationId: 1, repoOwner: 'o', repoName: 'r' };
    let resolveOldRepo!: (v: RepoPullRequest[]) => void;
    githubState.fetchPullRequests = vi.fn()
      .mockReturnValueOnce(new Promise<RepoPullRequest[]>((res) => { resolveOldRepo = res; }));
    const { rerender } = render(<GitView projectId="p1" />);
    await waitFor(() => expect(githubState.fetchPullRequests).toHaveBeenCalledTimes(1));

    // Relink to a different repo; its crawl is slow too.
    githubState.link = { installationId: 2, repoOwner: 'o2', repoName: 'r2' };
    let resolveNewRepo!: (v: RepoPullRequest[]) => void;
    githubState.fetchPullRequests = vi.fn()
      .mockReturnValueOnce(new Promise<RepoPullRequest[]>((res) => { resolveNewRepo = res; }));
    rerender(<GitView projectId="p1" />);
    await waitFor(() => expect(githubState.fetchPullRequests).toHaveBeenCalledTimes(1));

    // The OLD repo's crawl lands after the relink. Applying it would render
    // another repository's PRs under this repo's merge/close callbacks.
    resolveOldRepo([PR({ number: 7, title: 'Old repo PR' })]);
    await waitFor(() => expect(screen.getByText(/loading pull requests/i)).toBeTruthy());
    expect(screen.queryByText('Old repo PR')).toBeNull();

    resolveNewRepo([PR({ number: 8, title: 'New repo PR' })]);
    await waitFor(() => expect(screen.getByText('New repo PR')).toBeTruthy());
    expect(screen.queryByText('Old repo PR')).toBeNull();
  });

  it('prefers the list entry over the fast-path object once the list loads', async () => {
    searchParams = new URLSearchParams('pr=11');
    linkProject([PR({ number: 11, title: 'Fresh title from list' })]);
    githubState.fetchPullRequest = vi.fn().mockResolvedValue(PR({ number: 11, title: 'Stale fast-path title' }));
    render(<GitView projectId="p1" />);
    // Once the list holds #11, its (live-refreshed) entry is the one rendered.
    await waitFor(() => expect(screen.getAllByText('Fresh title from list').length).toBeGreaterThanOrEqual(1));
  });

  it('Worktrees sub-tab lists worktrees by task title + branch', async () => {
    fetchWorktrees.mockResolvedValue({
      worktrees: [
        WORKTREE({ branch: 'ticket-11111111', task: { id: 't1', title: 'Build the thing', channelId: 'c1' } }),
      ],
    });
    render(<GitView projectId="p1" />);
    showSub('Worktrees');
    await waitFor(() => expect(screen.getByText('Build the thing')).toBeTruthy());
    expect(screen.getByText('ticket-11111111')).toBeTruthy();
  });

  it('Worktrees sub-tab: deleting a worktree drops its row in place — no list reload', async () => {
    fetchWorktrees.mockResolvedValue({
      worktrees: [
        WORKTREE({ branch: 'ticket-11111111', worktreePath: '/w/1', task: { id: 't1', title: 'Keep me', channelId: 'c1' }, sizeBytes: 1024 }),
        WORKTREE({ branch: 'ticket-22222222', worktreePath: '/w/2', task: { id: 't2', title: 'Delete me', channelId: 'c2' } }),
      ],
    });
    fetchBranches.mockResolvedValue({
      current: 'main',
      branches: [{ name: 'main' }, { name: 'ticket-11111111' }, { name: 'ticket-22222222' }],
    });
    deleteWorktrees.mockResolvedValue({ deleted: ['ticket-22222222'], failed: [] });
    render(<GitView projectId="p1" />);
    showSub('Worktrees');
    await waitFor(() => expect(screen.getByText('Delete me')).toBeTruthy());
    const loadsBefore = { worktrees: fetchWorktrees.mock.calls.length, branches: fetchBranches.mock.calls.length, commits: fetchCommits.mock.calls.length };

    fireEvent.click(screen.getByRole('button', { name: 'Delete Delete me' }));
    fireEvent.click(screen.getByRole('button', { name: /^Delete worktree$/ }));

    await waitFor(() => expect(screen.queryByText('Delete me')).toBeNull());
    expect(deleteWorktrees).toHaveBeenCalledWith(['ticket-22222222']);
    expect(screen.getByText('Keep me')).toBeTruthy();
    expect(screen.queryByText(/Loading worktrees/)).toBeNull();
    expect(fetchWorktrees.mock.calls.length).toBe(loadsBefore.worktrees);
    expect(fetchBranches.mock.calls.length).toBe(loadsBefore.branches);
    expect(fetchCommits.mock.calls.length).toBe(loadsBefore.commits);

    // The deleted local branch is gone from the Branches list too.
    showSub('Branches');
    await waitFor(() => expect(screen.getAllByText('ticket-11111111').length).toBeGreaterThan(0));
    expect(screen.queryByText('ticket-22222222')).toBeNull();
  });

  it('Worktrees sub-tab shows size, created time and merged status per worktree', async () => {
    fetchWorktrees.mockResolvedValue({
      worktrees: [
        WORKTREE({
          branch: 'ticket-merged',
          task: { id: 't1', title: 'Merged work', channelId: 'c1' },
          sizeBytes: 1024 * 1024 * 24, // 24 MB
          createdAt: Date.now() - 3 * 24 * 60 * 60 * 1000, // 3d ago
          mergedIntoBase: true,
          aheadOfBase: 5,
        }),
        WORKTREE({
          branch: 'ticket-ahead',
          task: { id: 't2', title: 'In-flight work', channelId: 'c2' },
          sizeBytes: 512,
          aheadOfBase: 2,
          mergedIntoBase: false,
        }),
      ],
    });
    render(<GitView projectId="p1" />);
    showSub('Worktrees');
    await waitFor(() => expect(screen.getByText('Merged work')).toBeTruthy());
    // Size + relative-created render in the sidebar row.
    expect(screen.getByText('24 MB')).toBeTruthy();
    expect(screen.getByText('3d ago')).toBeTruthy();
    expect(screen.getByText('512 B')).toBeTruthy();
    // Merged branch shows a Merged pill; a diverged branch shows its ahead count.
    expect(screen.getByText('Merged')).toBeTruthy();
    expect(screen.getByText('2 ahead')).toBeTruthy();
  });

  it('Worktrees sub-tab: rows still being measured show a spinner, and fill in from the metrics push', async () => {
    // Capture the worktree-metrics live-push subscription GitView installs.
    let fireMetrics: ((p: WorktreeMetricsUpdatedPayload) => void) | undefined;
    (window as any).server = {
      github: { onWorktreeMetricsUpdated: (cb: typeof fireMetrics) => { fireMetrics = cb; return () => {}; } },
    };
    try {
      fetchWorktrees.mockResolvedValue({
        worktrees: [WORKTREE({
          branch: 'ticket-fresh',
          task: { id: 't1', title: 'Fresh work', channelId: 'c1' },
          sizeBytes: null, sizePending: true,
          mergedIntoBase: null, aheadOfBase: null, divergencePending: true,
        })],
      });
      render(<GitView projectId="p1" />);
      showSub('Worktrees');
      await waitFor(() => expect(screen.getByText('Fresh work')).toBeTruthy());
      // Nothing measured yet: spinners, not an "unknown" dash.
      expect(screen.getByLabelText('Measuring size')).toBeTruthy();
      expect(screen.getByLabelText('Checking against the base branch')).toBeTruthy();

      // Divergence lands first…
      act(() => fireMetrics!({
        projectId: 'p1', worktreePath: '/home/runhq/worktrees/ticket-abcd1234',
        sizeBytes: null, sizePending: true, mergedIntoBase: false, aheadOfBase: 3, divergencePending: false,
      }));
      expect(screen.getByText('3 ahead')).toBeTruthy();
      expect(screen.getByLabelText('Measuring size')).toBeTruthy();
      // …then the size.
      act(() => fireMetrics!({
        projectId: 'p1', worktreePath: '/home/runhq/worktrees/ticket-abcd1234',
        sizeBytes: 1024 * 1024 * 24, sizePending: false, mergedIntoBase: false, aheadOfBase: 3, divergencePending: false,
      }));
      expect(screen.getByText('24 MB')).toBeTruthy();
      expect(screen.queryByLabelText('Measuring size')).toBeNull();
    } finally {
      delete (window as any).server;
    }
  });

  it('a metrics push that lands while the list is still loading is applied on top of the response', async () => {
    let fireMetrics: ((p: WorktreeMetricsUpdatedPayload) => void) | undefined;
    (window as any).server = {
      github: { onWorktreeMetricsUpdated: (cb: typeof fireMetrics) => { fireMetrics = cb; return () => {}; } },
    };
    try {
      let resolveList!: (v: { worktrees: RepoWorktree[] }) => void;
      fetchWorktrees.mockReturnValue(new Promise((res) => { resolveList = res; }));
      render(<GitView projectId="p1" />);
      showSub('Worktrees');
      await waitFor(() => expect(fireMetrics).toBeTruthy());
      // The walk finished between the request and its (pending-flagged) response.
      act(() => fireMetrics!({
        projectId: 'p1', worktreePath: '/home/runhq/worktrees/ticket-abcd1234',
        sizeBytes: 512, sizePending: false, mergedIntoBase: true, aheadOfBase: 0, divergencePending: false,
      }));
      // A push for another project is not ours.
      act(() => fireMetrics!({
        projectId: 'p-other', worktreePath: '/home/runhq/worktrees/ticket-abcd1234',
        sizeBytes: 999, sizePending: false, mergedIntoBase: false, aheadOfBase: 9, divergencePending: false,
      }));
      await act(async () => {
        resolveList({ worktrees: [WORKTREE({ task: { id: 't1', title: 'Late list', channelId: 'c1' }, sizePending: true, divergencePending: true })] });
      });
      await waitFor(() => expect(screen.getByText('Late list')).toBeTruthy());
      expect(screen.getByText('512 B')).toBeTruthy();
      expect(screen.getByText('Merged')).toBeTruthy();
      expect(screen.queryByLabelText('Measuring size')).toBeNull();
    } finally {
      delete (window as any).server;
    }
  });

  it('a WebSocket reconnect while rows are still pending re-reads the list (a push may have been missed)', async () => {
    let fireConnected: (() => void) | undefined;
    (window as any).server = {
      github: { onWorktreeMetricsUpdated: () => () => {} },
      connection: { onConnected: (cb: () => void) => { fireConnected = cb; return () => {}; } },
    };
    try {
      const pendingRow = WORKTREE({ task: { id: 't1', title: 'Pending work', channelId: 'c1' }, sizeBytes: null, sizePending: true });
      const settledRow = { ...pendingRow, sizeBytes: 512, sizePending: false };
      fetchWorktrees
        .mockResolvedValueOnce({ worktrees: [pendingRow] })
        .mockResolvedValueOnce({ worktrees: [settledRow] });
      render(<GitView projectId="p1" />);
      showSub('Worktrees');
      await waitFor(() => expect(screen.getByLabelText('Measuring size')).toBeTruthy());
      expect(fetchWorktrees).toHaveBeenCalledTimes(1);

      act(() => fireConnected!());
      await waitFor(() => expect(screen.getByText('512 B')).toBeTruthy());
      expect(fetchWorktrees).toHaveBeenCalledTimes(2);

      // Nothing pending any more → a further reconnect doesn't re-read.
      act(() => fireConnected!());
      expect(fetchWorktrees).toHaveBeenCalledTimes(2);
    } finally {
      delete (window as any).server;
    }
  });

  it('clicking a worktree task navigates to the Todo deep-link', async () => {
    fetchWorktrees.mockResolvedValue({
      worktrees: [WORKTREE({ branch: 'ticket-abc', task: { id: 't9', title: 'Ship feature', channelId: 'chan9' } })],
    });
    render(<GitView projectId="p1" />);
    showSub('Worktrees');
    // Select the worktree in the sidebar, then open its linked task from the detail.
    await waitFor(() => expect(screen.getByText('Ship feature')).toBeTruthy());
    fireEvent.click(screen.getByText('Ship feature'));
    fireEvent.click(await screen.findByRole('button', { name: 'Open task Ship feature' }));
    expect(navigate).toHaveBeenCalledWith('/server/ws1/channel/chan9?todo=t9');
  });

  it('PR detail links back to the task via its branch worktree', async () => {
    linkProject([PR({ number: 5, title: 'Add metadata', headRef: 'ticket-xyz' })]);
    fetchWorktrees.mockResolvedValue({
      worktrees: [WORKTREE({ branch: 'ticket-xyz', task: { id: 't5', title: 'Add metadata', channelId: 'c5' } })],
    });
    render(<GitView projectId="p1" />);
    await waitFor(() => expect(screen.getByText('Add metadata')).toBeTruthy());
    fireEvent.click(screen.getByText('Add metadata'));
    // The PR header exposes a "View task" path back to the task form.
    fireEvent.click(await screen.findByRole('button', { name: 'View task Add metadata' }));
    expect(navigate).toHaveBeenCalledWith('/server/ws1/channel/c5?todo=t5');
  });

  it('PR detail links to an open job running on the PR branch', async () => {
    linkProject([PR({ number: 6, title: 'WIP feature', headRef: 'ticket-job' })]);
    jobsMap.set('j1', { id: 'j1', projectId: 'p1', gitBranch: 'ticket-job', status: 'working', todoId: 't6' });
    render(<GitView projectId="p1" />);
    await waitFor(() => expect(screen.getByText('WIP feature')).toBeTruthy());
    fireEvent.click(screen.getByText('WIP feature'));
    fireEvent.click(await screen.findByRole('button', { name: 'Open live session' }));
    expect(onOpenJob).toHaveBeenCalledWith(expect.objectContaining({ id: 'j1' }));
  });

  it('a completed job hides the live-session link but still links the task via its todo', async () => {
    // No worktree (cleaned up after merge); the job that made the PR is done.
    linkProject([PR({ number: 7, title: 'Done work', headRef: 'ticket-done' })]);
    jobsMap.set('j2', { id: 'j2', projectId: 'p1', gitBranch: 'ticket-done', status: 'completed', todoId: 't7' });
    todosMap.set('t7', { id: 't7', title: 'Done work', channelId: 'c7' });
    render(<GitView projectId="p1" />);
    await waitFor(() => expect(screen.getByText('Done work')).toBeTruthy());
    fireEvent.click(screen.getByText('Done work'));
    // The task path survives even after the worktree is gone…
    fireEvent.click(await screen.findByRole('button', { name: 'View task Done work' }));
    expect(navigate).toHaveBeenCalledWith('/server/ws1/channel/c7?todo=t7');
    // …but a finished job offers no live session to return to.
    expect(screen.queryByRole('button', { name: 'Open live session' })).toBeNull();
  });

  it('a PR with no resolvable task or job shows neither link', async () => {
    linkProject([PR({ number: 8, title: 'External PR', headRef: 'someones-fork' })]);
    render(<GitView projectId="p1" />);
    await waitFor(() => expect(screen.getByText('External PR')).toBeTruthy());
    fireEvent.click(screen.getByText('External PR'));
    await screen.findByText('DIFF_DETAIL');
    expect(screen.queryByRole('button', { name: /^View task/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open live session' })).toBeNull();
  });

  it('Branches sub-tab lists commits and opens a commit diff on select', async () => {
    fetchCommits.mockResolvedValue([COMMIT({ subject: 'feat: add thing' })]);
    render(<GitView projectId="p1" />);
    showSub('Branches');
    await waitFor(() => expect(screen.getByText('feat: add thing')).toBeTruthy());
    fireEvent.click(screen.getByText('feat: add thing'));
    await waitFor(() => expect(screen.getByText('DIFF_DETAIL')).toBeTruthy());
  });

  const failingAudit = (prNumber: number): PrAudit => ({
    id: `pra${prNumber}`,
    projectId: 'p1',
    prNumber,
    status: 'completed',
    verdict: 'fail',
    summary: 'Found problems',
    issues: [{ severity: 'critical', title: 'boom', detail: 'd', file: 'a.ts', line: 1 }],
    error: null,
    trigger: 'manual',
    jobId: null,
    headRef: 'ticket-abc',
    model: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });

  // Same capability gate as the base-sync action: "Fix issues" dispatches the
  // audited PR's coder in a job, so it is only offered when the server advertises
  // githubJobDispatch. This is the fix for the "server is the latest — this is a
  // lie" report applied to the audit path.
  it('withholds "Fix issues" (and the older-version claim) on a server without the dispatch capability', async () => {
    // serverFeatures.githubJobDispatch left unset (legacy / unknown server).
    linkProject([PR({ number: 10, title: 'Add navbar tabs' })]);
    githubState.fetchPrAudits = vi.fn().mockResolvedValue([failingAudit(10)]);

    render(<GitView projectId="p1" />);
    await waitFor(() => expect(screen.getByText('Add navbar tabs')).toBeTruthy());
    fireEvent.click(screen.getByText('Add navbar tabs'));

    // The PR detail opens, but there is NO one-click fix to dispatch into a 404,
    // so the false older-version message can never appear.
    await waitFor(() => expect(screen.getByText('DIFF_DETAIL')).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Fix issues' })).toBeNull();
    expect(screen.queryByText(/older version/i)).toBeNull();
    expect(githubState.requestAuditFix).not.toHaveBeenCalled();
  });

  it('a capable server that still errors on "Fix issues" gets an honest message, never a version claim', async () => {
    serverFeatures.githubJobDispatch = true;
    linkProject([PR({ number: 10, title: 'Add navbar tabs' })]);
    githubState.fetchPrAudits = vi.fn().mockResolvedValue([failingAudit(10)]);
    // The server advertised the capability but the dispatch failed anyway — a
    // genuine, unexpected error. We surface it honestly, never blaming the version.
    githubState.requestAuditFix = vi.fn().mockRejectedValue(new GithubApiError('Not found', 404));

    render(<GitView projectId="p1" />);
    await waitFor(() => expect(screen.getByText('Add navbar tabs')).toBeTruthy());
    fireEvent.click(screen.getByText('Add navbar tabs'));
    fireEvent.click(await screen.findByRole('button', { name: 'Fix issues' }));

    await waitFor(() => expect(githubState.requestAuditFix).toHaveBeenCalled());
    // No lie: the modal never tells the user their server is on an older version.
    expect(screen.queryByText(/older version/i)).toBeNull();
  });

  // The core of this ticket: "Fix issues" used to navigate into the coder
  // channel, which resolved to an unrelated job when that channel wasn't loaded
  // client-side ("redirects me to some random job"). It now stays on the Git tab
  // and confirms the dispatch in place.
  it('a dispatched "Fix issues" stays on the Git tab and confirms in place — never navigates', async () => {
    serverFeatures.githubJobDispatch = true;
    linkProject([PR({ number: 10, title: 'Add navbar tabs' })]);
    githubState.fetchPrAudits = vi.fn().mockResolvedValue([failingAudit(10)]);
    githubState.requestAuditFix = vi.fn().mockResolvedValue({ jobId: 'j1', channelId: 'c1', dispatched: true });

    render(<GitView projectId="p1" />);
    await waitFor(() => expect(screen.getByText('Add navbar tabs')).toBeTruthy());
    fireEvent.click(screen.getByText('Add navbar tabs'));
    fireEvent.click(await screen.findByRole('button', { name: 'Fix issues' }));

    // The success confirmation appears in place, and we never navigated away.
    await waitFor(() => expect(screen.getByText(/working on the fixes/i)).toBeTruthy());
    expect(navigate).not.toHaveBeenCalled();
  });

  // When the server reopened the job and delivered the findings but couldn't
  // start the coder (dispatched:false), we don't silently claim success — we say
  // so honestly, still without navigating anywhere.
  it('a "Fix issues" that delivered findings but couldn’t start the agent reports it honestly', async () => {
    serverFeatures.githubJobDispatch = true;
    linkProject([PR({ number: 10, title: 'Add navbar tabs' })]);
    githubState.fetchPrAudits = vi.fn().mockResolvedValue([failingAudit(10)]);
    githubState.requestAuditFix = vi.fn().mockResolvedValue({ jobId: 'j1', channelId: 'c1', dispatched: false });

    render(<GitView projectId="p1" />);
    await waitFor(() => expect(screen.getByText('Add navbar tabs')).toBeTruthy());
    fireEvent.click(screen.getByText('Add navbar tabs'));
    fireEvent.click(await screen.findByRole('button', { name: 'Fix issues' }));

    await waitFor(() => expect(screen.getByText(/couldn’t be started automatically/i)).toBeTruthy());
    expect(navigate).not.toHaveBeenCalled();
  });

  it('feeds a failed local base-sync to the project store — raised, with the PR\'s head branch — and shows the chip', async () => {
    // The modal itself (and its "Sync in a job", gated on the server's
    // githubJobDispatch capability) is the one BaseBranchSyncAlert mounted by
    // the page for every surface — see its tests. This surface's job is to
    // report the outcome to the store, keyed so that the action can find the
    // merged branch's coder, and to keep the standing chip on screen.
    linkProject([PR({ number: 12, title: 'Ship it', headRef: 'ticket-ship' })]);
    githubState.mergePullRequest = vi
      .fn()
      .mockResolvedValue({ merged: true, message: 'Merged', baseSync: { baseBranch: 'main', outcome: 'dirty' } });

    render(<GitView projectId="p1" />);
    await waitFor(() => expect(screen.getByText('Ship it')).toBeTruthy());
    fireEvent.click(screen.getByText('Ship it'));
    fireEvent.click(await screen.findByRole('button', { name: 'MERGE_BUTTON' }));

    await waitFor(() => expect(useBaseBranchSyncStore.getState().alerts.p1?.branch).toBe('ticket-ship'));
    // Raised at the job it stems from (ticket-ship's), not over this surface.
    expect(useBaseBranchSyncStore.getState().raised.p1).toBe('owner');
    expect(await screen.findByText('Local main not updated')).toBeTruthy();
    expect(githubState.requestBaseSync).not.toHaveBeenCalled();
  });

  it('shows a failure no job stems from (a push straight to main) on the tab itself, once', async () => {
    // Job and PR headers speak only for their own merge, so the Git tab is
    // where a push's or a boot catch-up's refused fast-forward stays visible.
    linkProject([PR({ number: 12, title: 'Ship it', headRef: 'ticket-ship' })]);
    render(<GitView projectId="p1" />);
    await waitFor(() => expect(screen.getByText('Ship it')).toBeTruthy());
    fireEvent.click(screen.getByText('Ship it'));
    act(() => useBaseBranchSyncStore.getState().apply(
      { projectId: 'p1', trigger: 'push', sync: { baseBranch: 'main', outcome: 'dirty' }, branch: null },
      { live: false },
    ));
    expect(screen.getAllByText('Local main not updated')).toHaveLength(1);
  });

  it('Branches sub-tab shows a summary header for the selected branch', async () => {
    fetchBranches.mockResolvedValue({
      current: 'main',
      branches: [
        { name: 'feat/login', updatedAt: Date.now() - 60_000 },
        { name: 'main', updatedAt: Date.now() - 600_000 },
      ],
    });
    fetchBranchSummary.mockImplementation((branch: string) =>
      Promise.resolve(
        branch === 'feat/login'
          ? {
              branch: 'feat/login',
              baseBranch: 'main',
              ahead: 3,
              behind: 1,
              stats: { filesChanged: 5, additions: 42, deletions: 7 },
              createdBy: 'Alice',
              createdAt: Date.now() - 86_400_000,
              updatedAt: Date.now() - 60_000,
              authors: ['Alice'],
              isCurrent: false,
              mergedIntoBase: false,
            }
          : null,
      ),
    );

    render(<GitView projectId="p1" />);
    showSub('Branches');

    // The default selection is the current branch — its summary loads first.
    await waitFor(() => expect(fetchBranchSummary).toHaveBeenCalledWith('main'));

    fireEvent.click(await screen.findByText('feat/login'));

    // The right-pane header surfaces the branch-level rollup: divergence,
    // aggregate diff stats, and the branch's creator.
    await waitFor(() => expect(fetchBranchSummary).toHaveBeenCalledWith('feat/login'));
    expect(await screen.findByText('5 files changed')).toBeTruthy();
    expect(screen.getByText('+42')).toBeTruthy();
    expect(screen.getByText('−7')).toBeTruthy();
    expect(screen.getByText('3 ahead')).toBeTruthy();
    expect(screen.getByText('1 behind')).toBeTruthy();
    expect(screen.getByText('Alice')).toBeTruthy();
  });

  it('Branches sub-tab degrades gracefully when the branch-summary endpoint 404s', async () => {
    // A workspace server image predating the /repo/branch-summary route makes the
    // hook reject. The header must NOT hang on "Loading branch details…" — it
    // resolves to an "unavailable" note while the commit list below stays usable.
    fetchBranches.mockResolvedValue({ current: 'main', branches: [] });
    fetchBranchSummary.mockRejectedValue(new Error('Server responded 404'));
    fetchCommits.mockResolvedValue([COMMIT({ subject: 'feat: add thing' })]);

    render(<GitView projectId="p1" />);
    showSub('Branches');

    // The current branch's summary is requested, then fails.
    await waitFor(() => expect(fetchBranchSummary).toHaveBeenCalledWith('main'));

    // The spinner gives way to the unavailable note — it does not spin forever.
    expect(await screen.findByText('Branch details unavailable.')).toBeTruthy();
    expect(screen.queryByText('Loading branch details…')).toBeNull();
    // The commit list is independent of the summary and still renders.
    expect(screen.getByText('feat: add thing')).toBeTruthy();
  });

  it('PRs sub-tab: the search box filters by title, branch, author and number', async () => {
    linkProject([
      PR({ number: 10, title: 'Add navbar tabs', author: 'Alice', headRef: 'feat/navbar' }),
      PR({ number: 11, title: 'Fix commits endpoint', author: 'Bob', headRef: 'fix/commits' }),
    ]);
    render(<GitView projectId="p1" />);
    await waitFor(() => expect(screen.getByText('Add navbar tabs')).toBeTruthy());

    const search = screen.getByLabelText('Search pull requests…');
    // Match on title — only the matching PR survives.
    fireEvent.change(search, { target: { value: 'navbar' } });
    expect(screen.getByText('Add navbar tabs')).toBeTruthy();
    expect(screen.queryByText('Fix commits endpoint')).toBeNull();

    // Match on branch name.
    fireEvent.change(search, { target: { value: 'fix/commits' } });
    expect(screen.getByText('Fix commits endpoint')).toBeTruthy();
    expect(screen.queryByText('Add navbar tabs')).toBeNull();

    // Match on author.
    fireEvent.change(search, { target: { value: 'Bob' } });
    expect(screen.getByText('Fix commits endpoint')).toBeTruthy();

    // Match on PR number (with or without the leading #).
    fireEvent.change(search, { target: { value: '#10' } });
    expect(screen.getByText('Add navbar tabs')).toBeTruthy();
    expect(screen.queryByText('Fix commits endpoint')).toBeNull();

    // No match → the search-aware empty state, not a status-filter message.
    fireEvent.change(search, { target: { value: 'nothingmatches' } });
    expect(screen.getByText('No pull requests match your search.')).toBeTruthy();
  });

  // A reviewer reading a wide diff wants the list's width back: the sub-tab
  // bar carries a toggle that folds the PR / branch list away and brings it
  // back, and the choice persists (it is a working-style preference).
  it('the list toggle hides the PR list, keeps the open diff, and remembers the choice', async () => {
    linkProject([PR({ number: 10, title: 'Add navbar tabs' })]);
    render(<GitView projectId="p1" />);
    await waitFor(() => expect(screen.getByText('Add navbar tabs')).toBeTruthy());
    fireEvent.click(screen.getByText('Add navbar tabs'));
    await waitFor(() => expect(screen.getByText('DIFF_DETAIL')).toBeTruthy());

    // The title shows twice: the list row and the diff header. Hiding the
    // list leaves exactly the header's.
    expect(screen.getAllByText('Add navbar tabs')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Hide list' }));
    expect(screen.queryByLabelText('Search pull requests…')).toBeNull();
    expect(screen.queryByRole('radio', { name: 'Merged' })).toBeNull();
    expect(screen.getAllByText('Add navbar tabs')).toHaveLength(1);
    // The diff stays open — hiding the list is about reading it, not leaving it.
    expect(screen.getByText('DIFF_DETAIL')).toBeTruthy();
    expect(isPanelCollapsed('git-list')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Show list' }));
    expect(screen.getByLabelText('Search pull requests…')).toBeTruthy();
    expect(screen.getAllByText('Add navbar tabs')).toHaveLength(2);
    expect(isPanelCollapsed('git-list')).toBe(false);
  });

  it('with the list hidden and no PR open, the empty state offers the list back instead of pointing left', async () => {
    linkProject([PR({ number: 10, title: 'Add navbar tabs' })]);
    localStorage.setItem('runhq:panel-collapsed:git-list', '1');
    render(<GitView projectId="p1" />);
    await waitFor(() => expect(screen.getByText('Select a pull request')).toBeTruthy());
    expect(screen.queryByText(/on the left/)).toBeNull();
    // The empty state's own "Show list" — beside the bar's toggle, so two.
    const [, inline] = screen.getAllByRole('button', { name: 'Show list' });
    fireEvent.click(inline);
    expect(screen.getByLabelText('Search pull requests…')).toBeTruthy();
    expect(screen.getByText(/on the left/)).toBeTruthy();
  });

  it('a hidden list stays hidden on the Branches sub-tab and the toggle is absent where there is no list', async () => {
    fetchBranches.mockResolvedValue({
      current: 'main',
      branches: [{ name: 'main', updatedAt: Date.now(), isCurrent: true }],
    });
    // Linked, so the PRs tab has a list to fold away (unlinked, it has none).
    linkProject([]);
    localStorage.setItem('runhq:panel-collapsed:git-list', '1');
    render(<GitView projectId="p1" />);
    expect(screen.getByRole('button', { name: 'Show list' })).toBeTruthy();

    showSub('Branches');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Show list' })).toBeTruthy());
    expect(screen.queryByLabelText('Search branches…')).toBeNull();

    // Worktrees and Code bring their own layout — nothing to hide.
    showSub('Worktrees');
    expect(screen.queryByRole('button', { name: /(Show|Hide) list/ })).toBeNull();
  });

  it('with no repository linked, the PRs tab says so once and offers no list to fold', async () => {
    render(<GitView projectId="p1" />);
    expect(screen.getAllByText(/no github repository linked/i)).toHaveLength(1);
    expect(screen.queryByLabelText('Search pull requests…')).toBeNull();
    expect(screen.queryByRole('button', { name: /(Show|Hide) list/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Integrate GitHub/ })).toBeTruthy();
  });

  it('Branches sub-tab: the search box filters branches by name', async () => {
    fetchBranches.mockResolvedValue({
      current: 'main',
      branches: [
        { name: 'feat/login', updatedAt: Date.now() - 60_000 },
        { name: 'fix/logout', updatedAt: Date.now() - 120_000 },
        { name: 'main', updatedAt: Date.now() - 600_000 },
      ],
    });
    render(<GitView projectId="p1" />);
    showSub('Branches');
    await waitFor(() => expect(screen.getByText('feat/login')).toBeTruthy());

    const search = screen.getByLabelText('Search branches…');
    // Scope assertions to the sidebar — 'main' also renders in the right-pane
    // branch-summary header for the default selection.
    const sidebar = search.closest('aside') as HTMLElement;
    fireEvent.change(search, { target: { value: 'log' } });
    // Both 'feat/login' and 'fix/logout' contain "log"; 'main' is filtered out.
    expect(within(sidebar).getByText('feat/login')).toBeTruthy();
    expect(within(sidebar).getByText('fix/logout')).toBeTruthy();
    expect(within(sidebar).queryByText('main')).toBeNull();

    fireEvent.change(search, { target: { value: 'zzz' } });
    expect(screen.getByText('No branches match your search.')).toBeTruthy();
  });

  it('Worktrees sub-tab: the search box filters by task title and branch', async () => {
    fetchWorktrees.mockResolvedValue({
      worktrees: [
        WORKTREE({ branch: 'ticket-1111', task: { id: 't1', title: 'Build the thing', channelId: 'c1' } }),
        WORKTREE({ branch: 'ticket-2222', task: { id: 't2', title: 'Ship the feature', channelId: 'c2' } }),
      ],
    });
    render(<GitView projectId="p1" />);
    showSub('Worktrees');
    await waitFor(() => expect(screen.getByText('Build the thing')).toBeTruthy());

    const search = screen.getByLabelText('Search worktrees…');
    // Match on task title.
    fireEvent.change(search, { target: { value: 'ship' } });
    expect(screen.getByText('Ship the feature')).toBeTruthy();
    expect(screen.queryByText('Build the thing')).toBeNull();

    // Match on branch.
    fireEvent.change(search, { target: { value: 'ticket-1111' } });
    expect(screen.getByText('Build the thing')).toBeTruthy();
    expect(screen.queryByText('Ship the feature')).toBeNull();

    fireEvent.change(search, { target: { value: 'zzz' } });
    expect(screen.getByText('No worktrees match your search.')).toBeTruthy();
  });

  it('PR header links its head branch into the Branches sub-tab', async () => {
    linkProject([PR({ number: 20, title: 'Add import', headRef: 'ticket-import', baseRef: 'main' })]);
    render(<GitView projectId="p1" />);
    await waitFor(() => expect(screen.getByText('Add import')).toBeTruthy());
    fireEvent.click(screen.getByText('Add import'));
    // The head-ref chip in the PR header is a branch link.
    fireEvent.click(await screen.findByRole('button', { name: 'View branch ticket-import' }));
    // We land on Branches with commits loading for the picked branch.
    await waitFor(() =>
      expect(fetchCommits).toHaveBeenCalledWith(expect.objectContaining({ branch: 'ticket-import' })),
    );
  });

  it('PR header reveals the PR branch worktree in the Worktrees sub-tab', async () => {
    linkProject([PR({ number: 21, title: 'Ship import', headRef: 'ticket-wt' })]);
    fetchWorktrees.mockResolvedValue({
      worktrees: [WORKTREE({ branch: 'ticket-wt', task: { id: 't21', title: 'Ship import', channelId: 'c21' } })],
    });
    render(<GitView projectId="p1" />);
    await waitFor(() => expect(screen.getByText('Ship import')).toBeTruthy());
    fireEvent.click(screen.getByText('Ship import'));
    fireEvent.click(await screen.findByRole('button', { name: 'View worktree' }));
    // The Worktrees table is now showing, with that worktree's branch visible.
    await waitFor(() => expect(screen.getByText('ticket-wt')).toBeTruthy());
  });

  it('PR header omits the "View worktree" link when no worktree backs the branch', async () => {
    // Head branch has no matching worktree (merged & cleaned up, or a fork PR).
    linkProject([PR({ number: 22, title: 'Orphan PR', headRef: 'gone-branch' })]);
    fetchWorktrees.mockResolvedValue({ worktrees: [WORKTREE({ branch: 'other-branch' })] });
    render(<GitView projectId="p1" />);
    await waitFor(() => expect(screen.getByText('Orphan PR')).toBeTruthy());
    fireEvent.click(screen.getByText('Orphan PR'));
    await screen.findByText('DIFF_DETAIL');
    expect(screen.queryByRole('button', { name: 'View worktree' })).toBeNull();
  });

  it('worktree → branch link jumps to the Branches sub-tab for that branch', async () => {
    fetchWorktrees.mockResolvedValue({
      worktrees: [WORKTREE({ branch: 'ticket-xyz', task: null })],
    });
    render(<GitView projectId="p1" />);
    showSub('Worktrees');
    // A task-less worktree shows its branch as both row title and subtitle, so
    // click the first match to select it.
    await waitFor(() => expect(screen.getAllByText('ticket-xyz').length).toBeGreaterThanOrEqual(1));
    fireEvent.click(screen.getAllByText('ticket-xyz')[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'View branch ticket-xyz' }));
    // Now on Branches, commits load for the picked branch.
    await waitFor(() =>
      expect(fetchCommits).toHaveBeenCalledWith(expect.objectContaining({ branch: 'ticket-xyz' })),
    );
  });
});
