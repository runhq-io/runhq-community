// @vitest-environment jsdom
/**
 * Regression: with auto-merge enabled, a PR
 * read "Done" beside a Merge button for 13 minutes while its audit failed, a
 * fix round ran and a re-audit ran. The header re-derived auto-merge's state
 * from the client's own copies and, with one copy off, said nothing. It now
 * shows what the server's AutoMergeService says, with the action that moves it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { AutoMergeStatus, Job, Todo, ProjectGithubLink, PrAudit } from '@runhq/server-protocol';
import { useConnectionStore } from '@runhq/ui';
import { JobHeaderActions } from './JobView';
import { usePrMergeStore } from '../stores/prMergeStore';
import { autoMergeStatusKey, useAutoMergeStatusStore } from '../stores/autoMergeStatusStore';

let link: ProjectGithubLink;
let audit: Partial<PrAudit> | null;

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
vi.mock('../hooks/useLiveBranchPr', () => ({
  useLiveBranchPr: () => ({
    pr: { number: 40, state: 'open', isDraft: false, baseRef: 'master', headRef: 'feature/x', headSha: 'h2', url: 'https://github.com/acme/app/pull/40' },
    markMerged: vi.fn(),
    mergedIntoBase: false,
    mergedIntoBaseAt: null,
    conflictsWithBase: false,
    ahead: 2,
    statusLoading: false,
    mergeControlsReady: true,
    refresh: vi.fn(),
    probeConflicts: vi.fn(),
  }),
}));
vi.mock('../hooks/usePrAudit', () => ({ usePrAudit: () => ({ audit, loaded: true, refresh: vi.fn() }) }));
vi.mock('../pages/useServerHomeNav', () => ({ useServerHomeNav: () => undefined }));
// The auto-merge store moved to @runhq/ui and calls ITS githubApi module.
vi.mock('../../../packages/ui/src/git/githubApi', async (orig) => ({
  ...(await orig<object>()),
  githubCall: vi.fn(async () => null),
}));

const ME = 'u_me';
const job = {
  id: 'job_a', projectId: 'proj_1', gitBranch: 'feature/x', status: 'completed',
  startedByUserId: ME, ownerUserId: ME,
} as unknown as Job;
const todo = {
  id: 'todo_1', title: 'A', channelId: 'chan_1', status: 'done', sourceType: 'native', createdBy: ME, createdByType: 'member',
} as unknown as Todo;

const serverSays = (over: Partial<AutoMergeStatus>) => useAutoMergeStatusStore.getState().apply({
  projectId: 'proj_1', branch: 'feature/x', jobId: 'job_a', decision: 'audit_pending', prNumber: 40, headSha: 'h2',
  since: Date.now() - 4 * 60_000, trustGap: null, refusal: null, ...over,
});

const view = () => render(<MemoryRouter><JobHeaderActions job={job} todo={todo} /></MemoryRouter>);

beforeEach(() => {
  link = {
    id: 'lnk_1', repoFullName: 'acme/app', autoMergeEnabled: true, autoMergeUserIds: [ME], autoAuditEnabled: true, autoFixEnabled: true,
  } as unknown as ProjectGithubLink;
  audit = { status: 'running', verdict: null, headSha: 'h2', issues: [] };
  usePrMergeStore.setState({ merges: new Map() });
  useAutoMergeStatusStore.getState().clearAll();
  useConnectionStore.setState({ serverId: 'srv_1' } as never);
});
afterEach(() => cleanup());

describe('JobHeaderActions — what "Merge when ready" is doing, in the server’s words', () => {
  it('asks the server about the branch', async () => {
    const { githubCall } = await import('../api/githubApi');
    view();
    expect(githubCall).toHaveBeenCalledWith('GET', '/api/projects/proj_1/github/auto-merge?branch=feature%2Fx');
  });

  it('says it is auditing, and opens the whole story on click', () => {
    serverSays({ decision: 'audit_pending' });
    view();
    fireEvent.click(screen.getByText('Auditing'));
    expect(screen.getByText('Merges itself if the audit passes.')).toBeTruthy();
    expect(screen.getByText('Like this for 4m.')).toBeTruthy();
    expect(screen.getByText('See the audit')).toBeTruthy();
  });

  it('says the coder is fixing the audit’s findings during the fix round', () => {
    audit = { status: 'fixing', verdict: 'fail', headSha: 'h2', issues: [{}, {}] as never };
    serverSays({ decision: 'job_busy', prNumber: null, headSha: null });
    view();
    expect(screen.getByText('Fixing audit findings')).toBeTruthy();
  });

  it('shows the server’s word even when the client’s copy of the link says auto-merge is off', () => {
    link = { ...link, autoMergeEnabled: false };
    serverSays({ decision: 'refused', refusal: { reason: 'Review required.', attempt: 5, maxAttempts: 5, retryAt: null } });
    view();
    fireEvent.click(screen.getByText('GitHub refused'));
    expect(screen.getByText('Try again now')).toBeTruthy();
  });

  it('says nothing when the server says auto-merge is off', () => {
    serverSays({ decision: 'off', prNumber: null, headSha: null });
    view();
    expect(screen.queryByRole('button', { name: /Auditing|Manual merge|Merging/ })).toBeNull();
  });

  it('keys statuses by project and branch', () => {
    serverSays({ decision: 'in_flight' });
    expect(useAutoMergeStatusStore.getState().byBranch.get(autoMergeStatusKey('proj_1', 'feature/x'))?.status?.decision).toBe('in_flight');
  });
});
