// @vitest-environment jsdom
/**
 * The job header, for a job the admission queue is holding.
 *
 * A queued job was only recognisable as queued by hovering its icon. The header made that worse than a missing label — it
 * showed "Started 2m ago" for a job that had not started at all. Both halves of
 * that are pinned here.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Job } from '@runhq/server-protocol';
import { useConnectionStore } from '@runhq/ui';
import { JobHeader } from './JobView';

vi.mock('./JobPreviewControl', () => ({
  JobPreviewControl: () => null,
  jobPreviewAvailable: () => false,
}));

const baseJob = {
  id: 'job_1',
  projectId: 'proj_1',
  name: 'end session job worktree cleanup',
  status: 'queued',
  statusSummary: 'Waiting for CPU to free up',
  queuedAt: Date.now() - 4 * 60_000,
  createdAt: Date.now() - 6 * 60_000,
} as unknown as Job;

const renderHeader = (job: Job) =>
  render(
    <MemoryRouter>
      <JobHeader job={job} onClose={() => {}} />
    </MemoryRouter>,
  );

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

describe('JobHeader — a queued job', () => {
  it('says it is queued, and for how long, without a hover', () => {
    renderHeader(baseJob);
    expect(screen.getByText('Queued for 4m')).toBeTruthy();
  });

  it('does not claim the job started, because it has not', () => {
    renderHeader(baseJob);
    expect(screen.queryByText(/Started .* ago/)).toBeNull();
  });

  it('still reports the start time for a job that really did start', () => {
    renderHeader({ ...baseJob, status: 'working', statusSummary: null, queuedAt: null } as Job);
    expect(screen.getByText(/Started 6m ago/)).toBeTruthy();
    expect(screen.queryByText(/Queued/)).toBeNull();
  });
});
