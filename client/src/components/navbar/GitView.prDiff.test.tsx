// @vitest-environment jsdom
/**
 * The PR diff must survive unrelated re-renders.
 *
 * GitView subscribes to live stores (the jobs map, server features, …), so in a
 * running workspace it re-renders whenever anything else in the app ticks — a job
 * status change, a new message, a capability refresh. Those re-renders must NOT
 * disturb the diff the user is reading: no refetch, no loading spinner, no scroll
 * reset. This drives the REAL DiffDetail (unlike GitView.test.tsx, which stubs it)
 * so the whole GitView → PrDetail → DiffDetail chain is exercised.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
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

const fetchPullRequestDiff = vi.fn();
const githubState = {
  link: { installationId: 1, repoOwner: 'o', repoName: 'r' } as unknown,
  loading: false,
  fetchPullRequests: vi.fn(),
  fetchPullRequest: vi.fn(),
  fetchPullRequestDiff,
  mergePullRequest: vi.fn(),
  closePullRequest: vi.fn(),
  fetchPrAudits: vi.fn(),
  runPrAudit: vi.fn(),
  requestAuditFix: vi.fn(),
  requestBaseSync: vi.fn(),
};
vi.mock('../../hooks/useProjectGithub', () => ({ useProjectGithub: () => githubState }));

// The live jobs map GitView subscribes to. Mutating it and re-rendering is exactly
// what a job update does in the running app.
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
  DRAFT_PR_MERGE_DISABLED_REASON: 'Draft PRs cannot be merged',
}));
vi.mock('../pr/PrPreviewButton', () => ({ PrPreviewButton: () => <div>PR_PREVIEW</div> }));
vi.mock('../github/PrAuditBadge', () => ({
  PrAuditBadge: () => <div>AUDIT_BADGE</div>,
  PrAuditStatus: () => <div>AUDIT_STATUS</div>,
}));

import { GitView } from './GitView';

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

const diffFor = (path: string): RepoCommitDiff => ({
  sha: 'abc',
  files: [{ path, added: 1, deleted: 1 }],
  patch: [
    `diff --git a/${path} b/${path}`,
    'index 1..2 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1,2 +1,2 @@',
    ' keep',
    '-old',
    '+new',
  ].join('\n'),
});

describe('GitView — PR diff stability across re-renders', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    jobsMap.clear();
    githubState.loading = false;
    githubState.link = { installationId: 1, repoOwner: 'o', repoName: 'r' };
    githubState.fetchPullRequests = vi.fn().mockResolvedValue([PR({ number: 312 })]);
    // The detail pane resolves the selected PR's description through this
    // single-PR route; these tests are about the diff, so it answers "no PR".
    githubState.fetchPullRequest = vi.fn().mockResolvedValue(null);
    githubState.fetchPrAudits = vi.fn().mockResolvedValue([]);
    fetchWorktrees.mockResolvedValue({ worktrees: [] });
    fetchBranches.mockResolvedValue({ current: 'main', branches: [] });
    fetchCommits.mockResolvedValue([]);
    fetchBranchSummary.mockResolvedValue(null);
    fetchPullRequestDiff.mockResolvedValue(diffFor('src/app.ts'));
  });

  it('does not refetch or flash loading when an unrelated store tick re-renders GitView', async () => {
    const { rerender } = render(<GitView projectId="p1" />);

    fireEvent.click(await screen.findByText('PR title'));
    await waitFor(() => expect(screen.getByText('src/app.ts')).toBeTruthy());
    expect(fetchPullRequestDiff).toHaveBeenCalledTimes(1);

    // A job ticks over in the background — the jobs map GitView subscribes to
    // changes, so React re-renders it. The open diff must be untouched.
    jobsMap.set('j1', { id: 'j1', projectId: 'p1', gitBranch: 'feature', status: 'running' });
    rerender(<GitView projectId="p1" />);

    // No spinner, no re-fetch: the diff the user was reading is still on screen.
    expect(screen.queryByText(/loading the changes|loading…/i)).toBeNull();
    expect(screen.getByText('src/app.ts')).toBeTruthy();
    expect(fetchPullRequestDiff).toHaveBeenCalledTimes(1);
  });

  it('still loads the new diff when the user selects a different PR', async () => {
    githubState.fetchPullRequests = vi.fn().mockResolvedValue([PR({ number: 312 }), PR({ number: 313, title: 'Second PR' })]);
    fetchPullRequestDiff.mockImplementation((n: number) =>
      Promise.resolve(diffFor(n === 312 ? 'src/app.ts' : 'src/other.ts')),
    );

    render(<GitView projectId="p1" />);

    fireEvent.click(await screen.findByText('PR title'));
    await waitFor(() => expect(screen.getByText('src/app.ts')).toBeTruthy());

    fireEvent.click(screen.getByText('Second PR'));
    await waitFor(() => expect(screen.getByText('src/other.ts')).toBeTruthy());
    expect(fetchPullRequestDiff).toHaveBeenCalledTimes(2);
    expect(fetchPullRequestDiff).toHaveBeenLastCalledWith(313);
  });
});
