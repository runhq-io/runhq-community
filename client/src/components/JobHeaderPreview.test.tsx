// @vitest-environment jsdom
/**
 * The job header's preview affordance.
 *
 * A job's preview is served by a process inside the workspace container, so the
 * URL persisted on the job (`http://localhost:<port>`) is meaningless to the
 * browser — following it lands on the viewer's own machine. Every preview link
 * must go through `window.server.toProxyUrl`.
 *
 * For a branch job the preview *is* the branch's PR preview, so the header
 * reuses the Pull Requests tab's `PrPreviewButton` rather than a bare link:
 * same start/stop, same live status, same logs.
 *
 * Since the header collapsed to one row the control lives in its ⋯ menu
 * (JobView.headerOverflow.test.tsx) — hosted there whole, which is the point:
 * these are the same guarantees, asserted against the same component, one
 * click further in.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import type { Job, Todo, ProjectGithubLink } from '@runhq/server-protocol';
import { useConnectionStore } from '@runhq/ui';
import { JobHeader, JobHeaderActions } from './JobView';
import { openJobHeaderMenu, jobHeaderMenuTrigger } from '../test/jobHeaderMenu';

// Stub the real preview control — it fetches server state and subscribes to a
// websocket. Here we only assert the header mounts it with the right identity.
vi.mock('./pr/PrPreviewButton', () => ({
  PrPreviewButton: ({ projectId, branch }: { projectId: string; branch: string }) => (
    <div data-testid="pr-preview-button">{`${projectId}|${branch}`}</div>
  ),
}));
// The GitHub cluster beside it is not under test: it only has to be quiet.
vi.mock('../hooks/useProjectGithub', () => ({
  useProjectGithub: () => ({
    link: { id: 'lnk_1', repoFullName: 'acme/app' } as unknown as ProjectGithubLink,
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
    pr: null,
    markMerged: vi.fn(),
    mergedIntoBase: false,
    mergedIntoBaseAt: null,
    conflictsWithBase: false,
    ahead: 0,
    statusLoading: false,
    mergeControlsReady: true,
    refresh: vi.fn(),
    probeConflicts: vi.fn(),
  }),
}));
vi.mock('../hooks/usePrAudit', () => ({
  usePrAudit: () => ({ audit: null, loaded: true, refresh: vi.fn() }),
}));
vi.mock('../pages/useServerHomeNav', () => ({ useServerHomeNav: () => undefined }));

const baseJob = { id: 'job_1', projectId: 'proj_1', name: 'Ticket work' } as unknown as Job;
const todo = { id: 'todo_1', title: 'Ticket work', channelId: 'chan_1', status: 'in_progress' } as unknown as Todo;

/**
 * Render the header and open the ⋯ menu the preview control lives in — for a
 * job with no task. A task's job sends its preview to Details (the task's own
 * ⋯, pinned in TodoDetailPanel.previewButton.test).
 */
function renderHeaderMenu(job: Job) {
  render(
    <MemoryRouter>
      <JobHeader
        job={job}
        onClose={() => {}}
        actions={<JobHeaderActions job={job} />}
      />
    </MemoryRouter>,
  );
  return openJobHeaderMenu();
}

beforeEach(() => {
  useConnectionStore.setState({ serverId: 'srv_1' } as never);
  // jsdom has no matchMedia; useIsMobile subscribes to one on mount.
  (window as any).matchMedia = (q: string) => ({
    matches: false, media: q, onchange: null,
    addListener: vi.fn(), removeListener: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
  });
  // Mirrors the real helper: the proxied URL carries the session token by default.
  (window as any).server = {
    toProxyUrl: (url: string, opts?: { withToken?: boolean }) =>
      url.replace('http://localhost:', 'https://proxied-') + (opts?.withToken === false ? '' : '?token=s3cret'),
  };
});

afterEach(() => {
  cleanup();
  delete (window as any).server;
});

describe('JobHeader preview affordance', () => {
  it('mounts the shared PR preview control for a branch job', () => {
    renderHeaderMenu({ ...baseJob, gitBranch: 'ticket-e0000001', previewUrl: 'http://localhost:3100' } as Job);

    expect(screen.getByTestId('pr-preview-button').textContent).toBe('proj_1|ticket-e0000001');
    // No raw loopback link alongside it.
    expect(document.querySelector('a[href^="http://localhost"]')).toBeNull();
  });

  it('proxies the legacy job preview when there is no branch to preview', () => {
    const open = vi.fn();
    window.open = open;
    renderHeaderMenu({ ...baseJob, gitBranch: null, previewUrl: 'http://localhost:3100' } as unknown as Job);

    fireEvent.click(screen.getByTitle('Open preview'));
    expect(open).toHaveBeenCalledWith('https://proxied-3100?token=s3cret', '_blank', 'noopener,noreferrer');
    expect(screen.queryByTestId('pr-preview-button')).toBeNull();
  });

  it('keeps the session token out of the DOM (a copied link must not carry credentials)', () => {
    renderHeaderMenu({ ...baseJob, gitBranch: null, previewUrl: 'http://localhost:3100' } as unknown as Job);

    // "Copy Link Address" on an <a href> containing ?token=… hands the workspace
    // session credential to whoever the link is pasted to. The proxied URL is
    // therefore built on click, never rendered into markup.
    expect(document.body.innerHTML).not.toContain('s3cret');
    expect(document.querySelector('a[href*="token"]')).toBeNull();
    expect(document.querySelector('a[href^="http://localhost"]')).toBeNull();
  });

  it('shows no preview affordance for a job with neither a branch nor a preview URL', () => {
    const job = { ...baseJob, gitBranch: null, previewUrl: null } as unknown as Job;
    render(
      <MemoryRouter>
        <JobHeader
          job={job}
          onClose={() => {}}
          actions={<JobHeaderActions job={job} todo={todo} />}
        />
      </MemoryRouter>,
    );

    // The menu is still there for "View task", but it offers no preview row:
    // an empty labelled slot would read as a control that had been taken away.
    openJobHeaderMenu();
    expect(screen.queryByText('Preview')).toBeNull();
    expect(screen.queryByTestId('pr-preview-button')).toBeNull();
    expect(screen.queryByTitle('Open preview')).toBeNull();
    expect(jobHeaderMenuTrigger()).not.toBeNull();
  });
});
