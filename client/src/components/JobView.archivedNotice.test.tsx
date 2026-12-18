// @vitest-environment jsdom
/**
 * The job header's archived notice.
 *
 * An archived job that is open on screen used to look exactly like any other,
 * while being absent from every list: the user's report was "I have no
 * clue why this job got archived". The header now says it is archived, says
 * what archived it — from the reason the archiver recorded, not a guess — and
 * offers the way back.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Job } from '@runhq/server-protocol';
import { useAuthStore, useConnectionStore, useJobStore } from '@runhq/ui';
import { JobHeader } from './JobView';

vi.mock('../pages/useServerHomeNav', () => ({ useServerHomeNav: () => undefined }));

const baseJob = {
  id: 'job_1',
  projectId: 'proj_1',
  name: 'server sidebar minimize keep header',
  status: 'completed',
  gitBranch: 'ticket-e0000031',
  createdAt: Date.now() - 3600_000,
} as unknown as Job;

const archivedByDeploy = {
  ...baseJob,
  archivedAt: 1789877610960,
  archiveReason: {
    kind: 'deploy_promotion',
    environmentId: 'denv_9afc8fcfda8d4651',
    environmentName: 'production',
    deployId: 'dep_1',
    commitSha: '0123456789abcdef0123456789abcdef01234567',
    gitBranch: 'ticket-e0000031',
    triggeredByUserId: 'u_1',
  },
} as unknown as Job;

/**
 * Rendered as a member with the given server permissions (none: a plain
 * member, whose @everyone role has no `manage_jobs`), signed in as `me`.
 */
const renderHeader = (job: Job, permissions: Record<string, boolean> | null = null, me = 'u_viewer') => {
  useConnectionStore.setState({ isOwner: false, isLocalDev: false, myPermissions: permissions ?? { administrator: true } } as never);
  useAuthStore.setState({ user: { id: me } } as never);
  return render(
    <MemoryRouter>
      <JobHeader job={job} onClose={() => {}} />
    </MemoryRouter>,
  );
};

beforeEach(() => {
  useConnectionStore.setState({ serverId: 'srv_1' } as never);
  (window as unknown as { matchMedia: unknown }).matchMedia = (q: string) => ({
    matches: false, media: q, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  });
});
afterEach(() => cleanup());

describe('JobHeader — archived notice', () => {
  it('says nothing for a job that is not archived', () => {
    renderHeader(baseJob);
    expect(screen.queryByTestId('job-archived-notice')).toBeNull();
  });

  it('names the deploy that archived the job', () => {
    renderHeader(archivedByDeploy);
    const notice = screen.getByTestId('job-archived-notice');
    expect(notice.textContent).toContain('production');
    expect(notice.textContent).toContain('ticket-e0000031');
  });

  it('offers Unarchive, and it calls the store', () => {
    const setJobArchived = vi.fn().mockResolvedValue(true);
    useJobStore.setState({ setJobArchived } as never);
    renderHeader(archivedByDeploy);

    fireEvent.click(screen.getByRole('button', { name: /unarchive/i }));

    expect(setJobArchived).toHaveBeenCalledWith('job_1', false);
  });

  it('still explains a job archived before reasons were recorded', () => {
    renderHeader({ ...baseJob, archivedAt: 1700, archiveReason: null } as unknown as Job);
    expect(screen.getByTestId('job-archived-notice').textContent).toContain('before RunHQ recorded why');
  });

  it('shows the notice to a member who may not act on the job, but not the Unarchive button', () => {
    renderHeader(archivedByDeploy, {});
    expect(screen.getByTestId('job-archived-notice')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /unarchive/i })).toBeNull();
  });

  it('offers Unarchive to the member who started the job, whatever their role', () => {
    // The reported case: her own job, archived, and nothing to bring it back with.
    renderHeader({ ...archivedByDeploy, startedByUserId: 'u_joyce', ownerUserId: 'u_noah' } as unknown as Job, {}, 'u_joyce');
    expect(screen.getByRole('button', { name: /unarchive/i })).toBeTruthy();
  });

  it('offers Unarchive to a member with Manage jobs', () => {
    renderHeader(archivedByDeploy, { manage_jobs: true });
    expect(screen.getByRole('button', { name: /unarchive/i })).toBeTruthy();
  });
});
