// @vitest-environment jsdom
/**
 * The job header says who started the job.
 *
 * Regression: a job a widget ticket started showed only "Started 15h ago" and
 * sat under "System" — the widget user who filed the ticket was never named.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Job } from '@runhq/server-protocol';
import { useAuthStore, useConnectionStore, useUserDirectoryStore } from '@runhq/ui';
import { JobHeader } from './JobView';

vi.mock('./JobPreviewControl', () => ({
  JobPreviewControl: () => null,
  jobPreviewAvailable: () => false,
}));

const baseJob = {
  id: 'job_1',
  serverId: 'srv_1',
  projectId: 'proj_1',
  name: 'Navbar logo vertically misaligned',
  status: 'idle',
  createdAt: Date.now() - 15 * 60 * 60_000,
} as unknown as Job;

const headerText = (job: Job) =>
  render(
    <MemoryRouter>
      <JobHeader job={job} onClose={() => {}} />
    </MemoryRouter>,
  ).container.textContent ?? '';

beforeEach(() => {
  useConnectionStore.setState({ serverId: 'srv_1' } as never);
  useAuthStore.setState({ user: { id: 'u_me', name: 'Me' } as never });
  useUserDirectoryStore.setState({ byServer: new Map([['srv_1', new Map([['u_pat', { name: 'Pat', avatarUrl: null }]])]]) } as never);
  (window as unknown as { matchMedia: unknown }).matchMedia = (q: string) => ({
    matches: false, media: q, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  });
});
afterEach(() => cleanup());

describe('JobHeader — who started the job', () => {
  it('names the widget user whose ticket started it', () => {
    expect(headerText({ ...baseJob, startedByWidgetUser: { id: 'app:42', name: 'Jane Visitor' } })).toContain('Started by Jane Visitor');
  });

  it('names the member who started it', () => {
    expect(headerText({ ...baseJob, startedByUserId: 'u_pat' })).toContain('Started by Pat');
  });

  it('names no one for a system job', () => {
    expect(headerText(baseJob)).not.toContain('Started by');
  });
});

describe('JobHeader — isolated branch marker', () => {
  const marker = (job: Job) =>
    render(
      <MemoryRouter>
        <JobHeader job={job} onClose={() => {}} />
      </MemoryRouter>,
    ).queryByTestId('job-isolated-branch');

  it('marks a job working on its own branch, naming the branch', () => {
    const el = marker({ ...baseJob, gitBranch: 'ticket-e0000045' });
    expect(el?.getAttribute('title')).toBe('Isolated branch ticket-e0000045');
  });

  it('shows nothing for a job working in the project checkout', () => {
    expect(marker({ ...baseJob, gitBranch: null })).toBeNull();
  });
});
