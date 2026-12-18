// @vitest-environment jsdom
/**
 * The task modal's preview affordance.
 *
 * The job panel has had a preview control for a while (see JobHeaderPreview.test
 * — a branch job's preview IS its branch's PR preview, so the header mounts the
 * Pull Requests tab's `PrPreviewButton`). The task modal is the surface most
 * people actually work from, and it had no way to run the branch: reviewers had
 * to hunt down the job panel or the Git tab to see the change in a browser.
 *
 * Both surfaces now mount the SAME control (`JobPreviewControl`), so start/stop,
 * live status, logs, single-slot takeover semantics and — critically — opening
 * through the workspace proxy behave identically in both places. On both it is
 * hosted in the header's [⋯] menu.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { buildBranchCommitsPath, buildTabPath } from '../pages/serverPath';
import React from 'react';
import type { Todo } from '@runhq/server-protocol';
import {
  useTodoStore,
  useConnectionStore,
  useProjectStore,
  useAgentEntityStore,
  useJobStore,
  useChannelStore,
} from '@runhq/ui';
import { ViewTaskModal } from './ViewTaskModal';
import { openJobHeaderMenu } from '../test/jobHeaderMenu';

// Stub the real preview control — it fetches server state and subscribes to a
// websocket. Here we only assert the panel mounts it with the right identity.
vi.mock('./pr/PrPreviewButton', () => ({
  PrPreviewButton: ({ projectId, branch }: { projectId: string; branch: string }) => (
    <div data-testid="pr-preview-button">{`${projectId}|${branch}`}</div>
  ),
}));

// The panel reaches for GitHub/PR state over the wire; none of it gates the
// preview control (a preview needs a branch, not a linked repo).
vi.mock('../hooks/useProjectGithub', () => ({ useProjectGithub: () => ({ repo: null, loading: false }) }));
vi.mock('../hooks/useProjectGithubLinked', () => ({ useProjectGithubLinked: () => ({ linked: false, loading: false }) }));
vi.mock('../hooks/useLiveBranchPr', () => ({ useLiveBranchPr: () => ({ pr: null, loading: false }) }));
vi.mock('../hooks/usePrAudit', () => ({ usePrAudit: () => ({ audit: null, loading: false }) }));

const todo = {
  id: 't1',
  title: 'Rename "Scoring Compare" to "Optimization by Tiers"',
  channelId: 'c1',
  status: 'in_progress',
  assignedAgentId: 'a1',
  jobId: 'job_1',
  isArchived: false,
} as unknown as Todo;

/** Seed the stores the panel reads, with the task's coder job shaped by `job`. */
function setup(job: Record<string, unknown> | null) {
  useTodoStore.setState({
    todos: new Map([['t1', todo]]),
    viewTaskRequest: null,
    fetchTodos: vi.fn().mockResolvedValue(undefined),
  } as any);
  useConnectionStore.setState({ serverId: 'srv1' } as any);
  // The panel derives the owning project from the todo's CHANNEL, not from the
  // deprecated todo.projectId.
  useChannelStore.setState({ channels: new Map([['c1', { id: 'c1', projectId: 'p1' }]]) } as any);
  useProjectStore.setState({ projects: new Map([['p1', { id: 'p1', startingFolder: '/repo' }]]) } as any);
  useAgentEntityStore.setState({ entities: new Map([['a1', { id: 'a1', name: 'Coder', projectId: 'p1' }]]) } as any);
  useJobStore.setState({
    createJob: vi.fn(),
    deleteJob: vi.fn(),
    jobs: new Map(job ? [['job_1', { id: 'job_1', projectId: 'p1', ...job }]] : []),
  } as any);

  return render(
    <MemoryRouter>
      <ViewTaskModal todoId="t1" isAdmin onClose={vi.fn()} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  (globalThis as any).window.server = {
    cloud: { getServerMembers: vi.fn().mockResolvedValue({ success: true, members: [] }) },
    todos: {
      // Both resolve to plain arrays, matching the real client API surface — the
      // panel renders them directly.
      getActivity: vi.fn().mockResolvedValue([]),
      listComments: vi.fn().mockResolvedValue([]),
    },
    // Mirrors the real helper: the proxied URL carries the session token by default.
    toProxyUrl: (url: string, opts?: { withToken?: boolean }) =>
      url.replace('http://localhost:', 'https://proxied-') + (opts?.withToken === false ? '' : '?token=s3cret'),
  };
});

afterEach(() => {
  cleanup();
  delete (globalThis as any).window.server;
});

describe('task modal preview affordance', () => {
  it('mounts the shared PR preview control for a task whose job has a branch', () => {
    setup({ gitBranch: 'ticket-e0000023' });
    openJobHeaderMenu();

    expect(screen.getByTestId('pr-preview-button').textContent).toBe('p1|ticket-e0000023');
    // No raw loopback link alongside it.
    expect(document.querySelector('a[href^="http://localhost"]')).toBeNull();
  });

  it('proxies the legacy job preview when there is no branch to preview', () => {
    const open = vi.fn();
    window.open = open;
    setup({ gitBranch: null, previewUrl: 'http://localhost:3100' });
    openJobHeaderMenu();

    fireEvent.click(screen.getByTitle('Open preview'));
    expect(open).toHaveBeenCalledWith('https://proxied-3100?token=s3cret', '_blank', 'noopener,noreferrer');
    expect(screen.queryByTestId('pr-preview-button')).toBeNull();
  });

  it('keeps the session token out of the DOM (a copied link must not carry credentials)', () => {
    setup({ gitBranch: null, previewUrl: 'http://localhost:3100' });
    openJobHeaderMenu();

    expect(document.body.innerHTML).not.toContain('s3cret');
    expect(document.querySelector('a[href*="token"]')).toBeNull();
    expect(document.querySelector('a[href^="http://localhost"]')).toBeNull();
  });

  it('shows no preview affordance for a task with neither a branch nor a preview URL', () => {
    setup({ gitBranch: null, previewUrl: null });
    openJobHeaderMenu();

    expect(screen.queryByTestId('pr-preview-button')).toBeNull();
    expect(screen.queryByTitle('Open preview')).toBeNull();
  });

  it('shows no preview affordance for a task that has no job yet', () => {
    setup(null);
    openJobHeaderMenu();

    expect(screen.queryByTestId('pr-preview-button')).toBeNull();
    expect(screen.queryByTitle('Open preview')).toBeNull();
  });
});

describe('task modal header sub-bar', () => {
  // Merge status and job status are what the header is for: it is
  // the title, then View process (when there is a job), the merge status, the
  // task status and [⋯] — nothing else.
  it('keeps only the task status and the [⋯] trigger beside the title on a task with no branch', () => {
    setup(null);

    const trigger = screen.getByTestId('job-header-menu-trigger');
    const row = trigger.parentElement!;
    expect(row.classList.contains('ml-auto')).toBe(true);
    // On the title's line — no second header row.
    expect(row.parentElement!.textContent).toContain(todo.title);
    // View process, the status dropdown and the trigger, and nothing else.
    expect(row.children).toHaveLength(3);
    expect(row.firstElementChild!.textContent).toBe('View process');
    expect(row.lastElementChild).toBe(trigger);
    // Assignment and visibility are off the row…
    expect(screen.queryByText('Assigned to')).toBeNull();
    expect(screen.queryByTitle(/click to make public/)).toBeNull();
  });

  it('puts View process on the row, outside [⋯], only when the task has a job', () => {
    setup(null);
    expect(screen.getByRole('button', { name: 'View process' })).toBeTruthy();
    cleanup();

    useTodoStore.setState({ todos: new Map([['t1', { ...todo, jobId: null }]]) } as any);
    render(
      <MemoryRouter>
        <ViewTaskModal todoId="t1" isAdmin onClose={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('button', { name: 'View process' })).toBeNull();
  });

  it('keeps the agent and visibility one click away in [⋯]', () => {
    setup({ gitBranch: null });

    const menu = openJobHeaderMenu();
    expect(menu.textContent).not.toContain('View process');
    expect(menu.textContent).toContain('Make public');
    expect(menu.textContent).toContain('Unassign Coder');
    expect(menu.textContent).toContain('Assigned to');
    expect(menu.textContent).toContain('Coder');
  });

  it('turns visibility from the menu', () => {
    const updateTodo = vi.fn();
    setup(null);
    useTodoStore.setState({ updateTodo } as any);

    fireEvent.click(within(openJobHeaderMenu()).getByText('Make public'));
    expect(updateTodo).toHaveBeenCalledWith('t1', { visibility: 'public' });
    // An action closes the menu.
    expect(screen.queryByTestId('job-header-menu')).toBeNull();
  });
});

describe('task modal — the job\'s work rows', () => {
  // The job header's [⋯] sends its work rows here ("view pull request or view
  // commits … can just go inside the details"), so Details must have them all.
  it('offers the branch\'s commits, in the in-app Git tab with that branch selected', () => {
    let where = '';
    function Where() {
      const loc = useLocation();
      where = `${loc.pathname}${loc.search}`;
      return null;
    }
    setup({ gitBranch: 'ticket-e0000023' });
    cleanup();
    render(
      <MemoryRouter>
        <Where />
        <ViewTaskModal todoId="t1" isAdmin onClose={vi.fn()} />
      </MemoryRouter>,
    );

    fireEvent.click(within(openJobHeaderMenu()).getByRole('button', { name: 'View commits on ticket-e0000023' }));
    expect(where).toBe(buildBranchCommitsPath('srv1', 'p1', 'ticket-e0000023'));
    expect(where).toBe(`${buildTabPath('srv1', 'p1', 'commits')}?branch=ticket-e0000023`);
  });

  it('offers no commits row for a task whose job has no branch', () => {
    setup({ gitBranch: null });
    expect(within(openJobHeaderMenu()).queryByRole('button', { name: /view commits on/i })).toBeNull();
  });
});
