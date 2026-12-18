// @vitest-environment jsdom
/**
 * The "Mark ready" action beside a draft-locked Merge button must be offered
 * whenever the pull request is a draft — including when the task is already
 * `done`.
 *
 * Regression: the header showed the task
 * as Done, the Merge button locked as a draft, and NO "Mark ready" button — the
 * user had no way out short of un-drafting on GitHub. The task had reached
 * `done` (heuristic job completion at a turn end) BEFORE the branch was pushed;
 * the push then opened the PR as a draft, and the BE — by design — only un-drafts
 * on a `done` signal that arrives while a PR already exists. So `done` + draft is
 * a reachable, stable state, and the old gate (`todo.status < done`) hid the
 * recovery action in exactly that state.
 *
 * Re-asserting `status: 'done'` on an already-done task is idempotent on the task
 * and is precisely the BE's "promote an existing draft" signal, so the action
 * keeps its single implementation (`useMarkPrReady`, shared with the task panel).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Job, Todo, ProjectGithubLink } from '@runhq/server-protocol';
import { useConnectionStore, useTodoStore } from '@runhq/ui';
import { JobHeaderActions } from './JobView';
import { usePrMergeStore } from '../stores/prMergeStore';

const link = { id: 'lnk_1', repoFullName: 'acme/app' } as unknown as ProjectGithubLink;

vi.mock('../hooks/useProjectGithub', () => ({
  useProjectGithub: () => ({
    link,
    loading: false,
    fetchPrAudits: vi.fn(),
    mergePullRequest: vi.fn(),
    requestConflictResolution: vi.fn(),
    requestBaseSync: vi.fn(),
    requestAuditFix: vi.fn(),
  }),
}));

// The branch's PR is an open DRAFT: the state that locks Merge.
let isDraft = true;
vi.mock('../hooks/useLiveBranchPr', () => ({
  useLiveBranchPr: ({ gitBranch }: { gitBranch: string | null }) => ({
    pr: {
      number: 536,
      state: 'open',
      isDraft,
      baseRef: 'master',
      headRef: gitBranch,
      url: 'https://github.com/acme/app/pull/536',
    },
    markMerged: vi.fn(),
    mergedIntoBase: false,
    mergedIntoBaseAt: null,
    conflictsWithBase: false,
    ahead: 6,
    statusLoading: false,
    mergeControlsReady: true,
    refresh: vi.fn(),
    probeConflicts: vi.fn(),
  }),
}));
vi.mock('../hooks/usePrAudit', () => ({ usePrAudit: () => ({ audit: null, refresh: vi.fn() }) }));
vi.mock('../pages/useServerHomeNav', () => ({ useServerHomeNav: () => undefined }));

const job = { id: 'job_1', projectId: 'proj_1', gitBranch: 'ticket-e0000012' } as unknown as Job;
const todoWith = (status: string) =>
  ({ id: 'todo_1', title: 'A', channelId: 'chan_1', status } as unknown as Todo);

const view = (todo: Todo) => <MemoryRouter><JobHeaderActions job={job} todo={todo} /></MemoryRouter>;
const markReadyBtn = () => screen.queryByRole('button', { name: /Mark ready/i });

const updateTodo = vi.fn(async () => undefined);

beforeEach(() => {
  isDraft = true;
  updateTodo.mockClear();
  useTodoStore.setState({ updateTodo } as never);
  usePrMergeStore.setState({ merges: new Map() });
  useConnectionStore.setState({ serverId: 'srv_1' } as never);
});
afterEach(() => cleanup());

describe('JobHeaderActions — "Mark ready" on a draft pull request', () => {
  it('is offered while the task is still below done', () => {
    render(view(todoWith('in_progress')));
    expect(markReadyBtn()).not.toBeNull();
  });

  it('is STILL offered when the task is already done (the reported stuck state)', () => {
    render(view(todoWith('done')));
    expect(markReadyBtn()).not.toBeNull();
  });

  it('re-asserts done on click for an already-done task — the BE promote signal', async () => {
    render(view(todoWith('done')));
    fireEvent.click(markReadyBtn()!);
    await waitFor(() => expect(updateTodo).toHaveBeenCalledTimes(1));
    expect(updateTodo).toHaveBeenCalledWith('todo_1', { status: 'done' });
  });

  it('is not offered past done — re-sending done would regress a reviewed task, and the BE only promotes on done', () => {
    render(view(todoWith('reviewed')));
    expect(markReadyBtn()).toBeNull();
  });

  it('is not offered for a cancelled task — it ranks below done, but "Mark ready" must not resurrect it', () => {
    render(view(todoWith('cancelled')));
    expect(markReadyBtn()).toBeNull();
  });

  it('is not offered at all once the pull request is no longer a draft', () => {
    isDraft = false;
    render(view(todoWith('done')));
    expect(markReadyBtn()).toBeNull();
  });
});
