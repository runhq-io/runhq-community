// @vitest-environment jsdom
/**
 * A job that uses a member's own browser (Job.browserOf) is the team's to read, but only that
 * member's to instruct. Its header says whose browser it is; to everyone else it offers nothing that instructs or
 * changes it — no rename, pin, archive, delete, coder switch — but End session stays, as the server allows it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, within, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Job, ProjectGithubLink } from '@runhq/server-protocol';
import { useAuthStore, useConnectionStore, useAgentStore, useChannelStore, useInstanceStore, useJobStore, useUserDirectoryStore } from '@runhq/ui';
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
  useTranslation: () => ({
    t: (key: string, fallback?: unknown, vars?: Record<string, string>) =>
      ({ endSession: 'End session', thisSession: 'this session', deleteSession: 'Delete session' } as Record<string, string>)[key] ??
      (typeof fallback === 'string' ? fallback.replace(/\{\{(\w+)\}\}/g, (_m, k: string) => vars?.[k] ?? '') : key),
  }),
}));
const prefs = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock('../api/userPreferences', () => ({ getUiPreferences: prefs.get, putUiPreference: prefs.put }));

const ME = 'u_me';
const CHARLIE = 'u_charlie';
const browserJob = {
  id: 'job_1',
  serverId: 'srv_1',
  projectId: 'proj_1',
  channelId: 'chan_1',
  name: 'Export invoices',
  status: 'idle',
  browserOf: CHARLIE,
  createdAt: Date.now() - 86_400_000,
} as unknown as Job;

const renderJob = (job: Job) =>
  render(
    <MemoryRouter>
      <JobView job={job} isAdmin />
    </MemoryRouter>,
  );

beforeEach(() => {
  localStorage.clear();
  prefs.get.mockReset().mockResolvedValue({ preferences: {} });
  prefs.put.mockReset().mockResolvedValue(null);
  useAuthStore.setState({ user: { id: ME } } as never);
  useUserDirectoryStore.setState({ byServer: new Map([['srv_1', new Map([[CHARLIE, { id: CHARLIE, name: 'Charlie' }]])]]) } as never);
  useConnectionStore.setState({ serverId: 'srv_1', connected: true } as never);
  useAgentStore.setState({ conversations: new Map() } as never);
  useJobStore.setState({ jobs: new Map([[browserJob.id, browserJob]]), endJob: vi.fn().mockResolvedValue({ worktree: null }) } as never);
  useChannelStore.setState({ channels: new Map([['chan_1', { id: 'chan_1', name: 'job' }]]) } as never);
  useInstanceStore.getState().hydrate([], { chan_1: { label: 'terminal_1', kind: 'claude' } });
  (window as unknown as { matchMedia: unknown }).matchMedia = (q: string) => ({
    matches: false, media: q, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  });
});
afterEach(() => { cleanup(); useInstanceStore.getState().clearAll(); });

describe('a job that uses a member’s own browser', () => {
  it('to a teammate: says whose browser it is; only End session is offered (and the close button), nothing that instructs it', () => {
    renderJob(browserJob);
    expect(screen.getByTestId('job-browser-badge').textContent).toBe('Using Charlie’s browser');
    const menu = openJobHeaderMenu();
    for (const name of ['Rename', 'Pin', 'Archive', 'Delete']) {
      expect(within(menu).queryByRole('button', { name }), name).toBeNull();
    }
    expect(within(menu).queryByRole('button', { name: /Switch coder/ })).toBeNull();
    expect(within(menu).getByRole('button', { name: 'End session' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Close job' })).toBeTruthy();
    // Double-clicking the title renames nothing.
    fireEvent.doubleClick(screen.getByText('Export invoices'));
    expect(screen.queryByLabelText('Job name')).toBeNull();
    // Not theirs: nothing to tell them about instructing it.
    expect(screen.queryByTestId('browser-team-note')).toBeNull();
  });

  it('to a teammate, once it ended: no Delete', () => {
    renderJob({ ...browserJob, status: 'completed' } as Job);
    const trigger = screen.queryByTestId('job-header-menu-trigger');
    if (trigger) expect(within(openJobHeaderMenu()).queryByRole('button', { name: 'Delete' })).toBeNull();
  });

  it('a job with no browser has no badge', () => {
    renderJob({ ...browserJob, browserOf: null } as Job);
    expect(screen.queryByTestId('job-browser-badge')).toBeNull();
  });
});
