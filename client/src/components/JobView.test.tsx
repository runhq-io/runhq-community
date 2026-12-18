// @vitest-environment jsdom
/**
 * Onboarding-simplification (design doc §E): the job channel's GitHub/PR action
 * cluster — branch-status/refresh, audit chip, Merge / Open-PR buttons,
 * conflict + base-sync UI (JobHeaderActions) — is meaningful only once the
 * project has a linked GitHub repo. A fresh template project has none, so the
 * whole cluster is hidden until a repo is linked, at which point it reappears.
 *
 * The precondition is a REAL state signal, not a new flag: `link` from
 * useProjectGithub — the same value MergeStatusHint's "GitHub repository linked"
 * checklist row reads. This test drives that hook's `link` between null and a
 * linked repo and asserts the cluster's presence tracks it, while the unrelated
 * "View task" affordance stays put in both states. The refresh lever and
 * "View task" both live in the header's ⋯ menu now, so the assertions open it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Job, Todo, ProjectGithubLink } from '@runhq/server-protocol';
import { useConnectionStore } from '@runhq/ui';
import { JobHeaderActions } from './JobView';
import { openJobHeaderMenu } from '../test/jobHeaderMenu';

// The one signal under test — swapped per render via `currentLink`.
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

// The remaining GitHub/PR hooks are inert here — the cluster's *visibility* is
// gated on the link alone, so a quiet, PR-less branch keeps the test focused.
vi.mock('../hooks/useLiveBranchPr', () => ({
  useLiveBranchPr: () => ({
    pr: null,
    markMerged: vi.fn(),
    mergedIntoBase: false,
    mergedIntoBaseAt: null,
    conflictsWithBase: false,
    ahead: null,
    statusLoading: false,
    mergeControlsReady: true,
    refresh: vi.fn(),
    probeConflicts: vi.fn(),
  }),
}));
vi.mock('../hooks/usePrAudit', () => ({
  usePrAudit: () => ({ audit: null, refresh: vi.fn() }),
}));
vi.mock('../pages/useServerHomeNav', () => ({
  useServerHomeNav: () => undefined,
}));

const job = {
  id: 'job_1',
  projectId: 'proj_1',
  gitBranch: 'feature/x',
} as unknown as Job;

const todo = {
  id: 'todo_1',
  title: 'Add a thing',
  channelId: 'chan_1',
  status: 'in_progress',
} as unknown as Todo;

/**
 * A job with no task: its work rows (refresh among them) stay in the header's
 * ⋯ menu. A task's job sends them to Details — see the last test.
 */
function renderActions({ withTask = false }: { withTask?: boolean } = {}) {
  return render(
    <MemoryRouter>
      <JobHeaderActions job={job} todo={withTask ? todo : undefined} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  currentLink = null;
  // wsId gates both the cluster's refresh row and the Details row of the ⋯
  // menu, so a serverId must be present for either to render.
  useConnectionStore.setState({ serverId: 'srv_1' } as never);
});

afterEach(() => {
  cleanup();
});

describe('JobHeaderActions — GitHub/PR cluster visibility follows the repo link', () => {
  it('hides the whole PR cluster when the project has NO linked GitHub repo', () => {
    currentLink = null;
    renderActions();

    // The refresh control is a cluster-only affordance present for any branch
    // once a repo is linked; its absence proves the cluster is hidden.
    openJobHeaderMenu();
    expect(screen.queryByRole('button', { name: /refresh merge status/i })).toBeNull();
    // The branch's commits are git, not GitHub — still there.
    expect(screen.getByRole('button', { name: 'View commits on feature/x' })).toBeTruthy();
  });

  it('shows the PR cluster the moment a GitHub repo is linked', () => {
    currentLink = { id: 'lnk_1', repoFullName: 'acme/app' } as unknown as ProjectGithubLink;
    renderActions();

    openJobHeaderMenu();
    expect(screen.getByRole('button', { name: /refresh merge status/i })).toBeTruthy();
  });

  it('sends a task job\'s refresh to Details, linked repo or not', () => {
    currentLink = { id: 'lnk_1', repoFullName: 'acme/app' } as unknown as ProjectGithubLink;
    renderActions({ withTask: true });

    openJobHeaderMenu();
    expect(screen.getByRole('button', { name: /details/i })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /refresh merge status/i })).toBeNull();
  });
});
