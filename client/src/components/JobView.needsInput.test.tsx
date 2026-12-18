// @vitest-environment jsdom
/**
 * "The agent is blocked and wants an answer" used to reach the user as a chat
 * line in the agent chat pane ("❓ Needs your input — <summary>", posted by the
 * server's agentChatStatusLine). That pane was removed, so the signal moved to
 * the job header — the one surface that is on screen while you are looking at
 * the blocked job. The sidebar job row still carries it for jobs you are not
 * looking at.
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
  name: 'Fix the thing',
  status: 'working',
  createdAt: Date.now(),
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

describe('JobHeader — the blocked-job signal', () => {
  it('says nothing while the job is working', () => {
    renderHeader(baseJob);
    expect(screen.queryByText(/needs your input/i)).toBeNull();
  });

  it('shows "Needs your input" once the job is blocked on the user', () => {
    renderHeader({ ...baseJob, status: 'needs_help' } as Job);
    expect(screen.getByText(/needs your input/i)).toBeTruthy();
  });

  it("carries the agent's own summary of what it is waiting on", () => {
    renderHeader({
      ...baseJob,
      status: 'needs_help',
      statusSummary: 'which database should I migrate?',
    } as Job);
    // The summary is hover text only: the pill reads "Needs your input" and
    // nothing more, so the header keeps its width no matter how long the
    // agent's own description runs.
    const chip = screen.getByTitle('which database should I migrate?');
    expect(chip.textContent).toBe('Needs your input');
  });

  it('falls back to a generic title when the agent gave no summary', () => {
    renderHeader({ ...baseJob, status: 'needs_help' } as Job);
    expect(screen.getByTitle('The agent needs your input')).toBeTruthy();
  });
});
