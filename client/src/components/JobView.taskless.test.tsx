// @vitest-environment jsdom
/**
 * A job started WITHOUT a task still gets the header's [⋯] menu.
 *
 * The report: "some jobs show the [...] button on the top right corner, but
 * some others don't". JobView mounted the whole right-hand cluster —
 * JobHeaderActions, the ⋯ menu included — only when the job had a task, so a
 * task-less job (run in the project checkout, no branch) lost its coder switch,
 * preview and API cost along with the merge status it never had. The merge
 * status is the task's (its draft PR un-drafts on the task's `done`); the menu
 * is the job's.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Job, ProjectGithubLink } from '@runhq/server-protocol';
import { useConnectionStore, useAgentStore, useChannelStore, useInstanceStore, useJobStore } from '@runhq/ui';
import { JobView } from './JobView';
import { openJobHeaderMenu } from '../test/jobHeaderMenu';

vi.mock('./ChannelView', () => ({ ChannelView: () => null }));
vi.mock('./JobPreviewControl', () => ({
  JobPreviewControl: () => null,
  jobPreviewAvailable: () => false,
}));
let currentLink: ProjectGithubLink | null = null;
vi.mock('../hooks/useProjectGithub', () => ({
  useProjectGithub: () => ({
    link: currentLink,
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
    pr: null, markMerged: vi.fn(), mergedIntoBase: false, mergedIntoBaseAt: null, conflictsWithBase: false,
    ahead: 0, statusLoading: false, mergeControlsReady: true, refresh: vi.fn(), probeConflicts: vi.fn(),
  }),
}));
vi.mock('../hooks/usePrAudit', () => ({ usePrAudit: () => ({ audit: null, loaded: true, refresh: vi.fn() }) }));
vi.mock('../pages/useServerHomeNav', () => ({ useServerHomeNav: () => undefined }));

const tasklessJob = {
  id: 'job_1',
  projectId: 'proj_1',
  channelId: 'chan_1',
  name: 'Let Ada create and track',
  status: 'idle',
  createdAt: Date.now() - 86_400_000,
} as unknown as Job;

const renderJob = (job: Job = tasklessJob) =>
  render(
    <MemoryRouter>
      <JobView job={job} isAdmin />
    </MemoryRouter>,
  );

beforeEach(() => {
  currentLink = null;
  useConnectionStore.setState({ serverId: 'srv_1' } as never);
  useAgentStore.setState({ conversations: new Map() } as never);
  useJobStore.setState({ jobs: new Map([[tasklessJob.id, tasklessJob]]) } as never);
  useChannelStore.setState({ channels: new Map([['chan_1', { id: 'chan_1', name: 'job' }]]) } as never);
  useInstanceStore.getState().hydrate([], { chan_1: { label: 'terminal_1', kind: 'claude' } });
  (window as unknown as { matchMedia: unknown }).matchMedia = (q: string) => ({
    matches: false, media: q, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  });
});
afterEach(() => { cleanup(); useInstanceStore.getState().clearAll(); });

describe('a job with no task', () => {
  it('still offers the [⋯] menu with what belongs to the job', () => {
    renderJob();
    const menu = openJobHeaderMenu();
    // Its lifecycle rows (it is an admin's view) — and no Details: there is no task to view.
    expect(within(menu).getByRole('button', { name: 'Pin' })).toBeTruthy();
    expect(within(menu).queryByRole('button', { name: /details/i })).toBeNull();
  });

  it('shows no merge status even on a linked repo and a branch — that is the task\'s', () => {
    currentLink = { id: 'lnk_1', repoFullName: 'acme/app' } as unknown as ProjectGithubLink;
    renderJob({ ...tasklessJob, gitBranch: 'feature/x' } as Job);
    expect(screen.queryByText(/not mergeable yet/i)).toBeNull();
    // The branch is the job's own, so its rows stay in the menu.
    const menu = openJobHeaderMenu();
    expect(within(menu).getByRole('button', { name: /view commits on feature\/x/i })).toBeTruthy();
  });
});
