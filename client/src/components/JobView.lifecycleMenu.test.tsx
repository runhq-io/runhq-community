// @vitest-environment jsdom
/**
 * The open job's [⋯] menu offers the job's lifecycle — the same rows its
 * right-click menu in the job list has.
 *
 * The report: "If I right-click on a job I see way more options, like end
 * session and archive. How come I don't see that when I click the triple dot
 * button on the top right?" The header menu held only GitHub/preview rows;
 * Rename, Pin, Archive and End session / Delete lived on the list row alone.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, within, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Job, ProjectGithubLink } from '@runhq/server-protocol';
import { useAuthStore, useConnectionStore, useAgentStore, useChannelStore, useInstanceStore, useJobStore } from '@runhq/ui';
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
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => ({ endSession: 'End session', thisSession: 'this session', deleteSession: 'Delete session' } as Record<string, string>)[key] ?? key }),
}));

const theJob = {
  id: 'job_1',
  projectId: 'proj_1',
  channelId: 'chan_1',
  name: 'Let Ada create and track',
  status: 'idle',
  createdAt: Date.now() - 86_400_000,
} as unknown as Job;

const renderJob = (job: Job = theJob, isAdmin = true) =>
  render(
    <MemoryRouter>
      <JobView job={job} isAdmin={isAdmin} />
    </MemoryRouter>,
  );

let endJob: ReturnType<typeof vi.fn>;
let deleteJob: ReturnType<typeof vi.fn>;
let setJobPinned: ReturnType<typeof vi.fn>;
let setJobArchived: ReturnType<typeof vi.fn>;

beforeEach(() => {
  currentLink = null;
  useConnectionStore.setState({ serverId: 'srv_1' } as never);
  useAgentStore.setState({ conversations: new Map() } as never);
  endJob = vi.fn().mockResolvedValue({ worktree: null });
  deleteJob = vi.fn().mockResolvedValue(undefined);
  setJobPinned = vi.fn().mockResolvedValue(true);
  setJobArchived = vi.fn().mockResolvedValue(true);
  useJobStore.setState({ jobs: new Map([[theJob.id, theJob]]), endJob, deleteJob, setJobPinned, setJobArchived } as never);
  useChannelStore.setState({ channels: new Map([['chan_1', { id: 'chan_1', name: 'job' }]]) } as never);
  useInstanceStore.getState().hydrate([], { chan_1: { label: 'terminal_1', kind: 'claude' } });
  (window as unknown as { matchMedia: unknown }).matchMedia = (q: string) => ({
    matches: false, media: q, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  });
});
afterEach(() => { cleanup(); useInstanceStore.getState().clearAll(); });


const menuButton = (name: string | RegExp) => within(openJobHeaderMenu()).getByRole('button', { name });

describe('the header [⋯] menu — job lifecycle', () => {
  it('offers Pin, Archive and End session on a live job', () => {
    renderJob();
    const menu = openJobHeaderMenu();
    for (const name of ['Pin', 'Archive', 'End session']) {
      expect(within(menu).getByRole('button', { name }), name).toBeTruthy();
    }
    expect(within(menu).queryByRole('button', { name: 'Delete' })).toBeNull();
    // The title renames on double-click; the menu does not repeat it.
    expect(within(menu).queryByRole('button', { name: 'Rename' })).toBeNull();
  });

  it('offers Delete instead of End session once the job has ended', () => {
    renderJob({ ...theJob, status: 'completed' } as Job);
    const menu = openJobHeaderMenu();
    expect(within(menu).getByRole('button', { name: 'Delete' })).toBeTruthy();
    expect(within(menu).queryByRole('button', { name: 'End session' })).toBeNull();
  });

  it('flips to Unpin / Unarchive on a pinned, archived job', () => {
    renderJob({ ...theJob, pinnedAt: 1, archivedAt: 1 } as Job);
    fireEvent.click(menuButton('Unpin'));
    expect(setJobPinned).toHaveBeenCalledWith('job_1', false);
    fireEvent.click(menuButton('Unarchive'));
    expect(setJobArchived).toHaveBeenCalledWith('job_1', false);
  });

  it('pins and archives', () => {
    renderJob();
    fireEvent.click(menuButton('Pin'));
    expect(setJobPinned).toHaveBeenCalledWith('job_1', true);
    fireEvent.click(menuButton('Archive'));
    expect(setJobArchived).toHaveBeenCalledWith('job_1', true);
  });

  it('double-clicking the title puts it into edit mode', () => {
    renderJob();
    fireEvent.doubleClick(screen.getByText(theJob.name as string));
    expect((screen.getByLabelText('Job name') as HTMLInputElement).value).toBe(theJob.name);
  });

  it('End session confirms through the shared dialog, then ends the job', async () => {
    renderJob();
    fireEvent.click(menuButton('End session'));
    const dialog = screen.getByRole('dialog', { name: 'End session' });
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' })); });
    expect(endJob).toHaveBeenCalledWith('job_1', { cleanupWorktree: false, discardWork: false });
  });

  it('the close button opens the same End session dialog', () => {
    renderJob();
    fireEvent.click(screen.getByRole('button', { name: 'Close job' }));
    expect(screen.getByRole('dialog', { name: 'End session' })).toBeTruthy();
  });

  it('Delete confirms, then deletes', async () => {
    renderJob({ ...theJob, status: 'completed' } as Job);
    fireEvent.click(menuButton('Delete'));
    const dialog = screen.getByRole('dialog', { name: 'Delete session' });
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm' })); });
    expect(deleteJob).toHaveBeenCalledWith('job_1', { cleanupWorktree: false, discardWork: false });
  });

  it('offers none of it to a member whose job it is not and who may not manage jobs', () => {
    useConnectionStore.setState({ isOwner: false, isLocalDev: false, myPermissions: {} } as never);
    useAuthStore.setState({ user: { id: 'u_teammate' } } as never);
    renderJob({ ...theJob, startedByUserId: 'u_joyce', ownerUserId: 'u_joyce' } as unknown as Job, false);
    // Nothing of its lifecycle or coder is theirs to use; its link is anyone's to share.
    const menu = openJobHeaderMenu();
    expect(within(menu).getAllByRole('button').map((b) => b.textContent)).toEqual(['Share link']);
  });

  it('offers its own lifecycle to the member whose job it is — all but Delete, which takes Manage jobs', () => {
    useConnectionStore.setState({ isOwner: false, isLocalDev: false, myPermissions: {} } as never);
    useAuthStore.setState({ user: { id: 'u_joyce' } } as never);
    renderJob({ ...theJob, startedByUserId: 'u_joyce', ownerUserId: 'u_joyce' } as unknown as Job, false);
    const menu = openJobHeaderMenu();
    for (const name of ['Pin', 'Archive', 'End session']) {
      expect(within(menu).getByRole('button', { name }), name).toBeTruthy();
    }
  });
});
