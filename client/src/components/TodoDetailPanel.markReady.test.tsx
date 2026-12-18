// @vitest-environment jsdom
/**
 * The task panel's draft-locked Merge button offers the same "Mark ready" way
 * out as the job header — including for a task that is already `done`.
 *
 * Why the panel needs its own: its status dropdown ignores re-picking the
 * current status (`if (newStatus !== todo.status)`), so a task stuck at
 * Done + draft PR had NO in-app action here at all. Both surfaces go through
 * `useMarkPrReady`, so this pins that the panel wires it, not the rule itself
 * (see mergeMethods.test.ts / JobView.markReady.test.tsx for that).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import React from 'react';
import type { Todo } from '@runhq/server-protocol';
import {
  useTodoStore,
  useConnectionStore,
  useProjectStore,
  useAgentEntityStore,
  useJobStore,
  useChannelStore,
  DRAFT_PR_MERGE_DISABLED_REASON_TASK_DONE,
} from '@runhq/ui';
import { ViewTaskModal } from './ViewTaskModal';

vi.mock('./pr/PrPreviewButton', () => ({ PrPreviewButton: () => null }));
vi.mock('../hooks/useProjectGithub', () => ({
  useProjectGithub: () => ({
    link: { id: 'lnk_1', repoFullName: 'acme/app' },
    loading: false,
    mergePullRequest: vi.fn(),
    requestConflictResolution: vi.fn(),
    requestBaseSync: vi.fn(),
    requestAuditFix: vi.fn(),
  }),
}));
vi.mock('../hooks/useProjectGithubLinked', () => ({ useProjectGithubLinked: () => ({ linked: true, loading: false }) }));
vi.mock('../hooks/usePrAudit', () => ({ usePrAudit: () => ({ audit: null, loaded: true, refresh: vi.fn() }) }));
// The task's branch has an open DRAFT pull request — the state that locks Merge.
vi.mock('../hooks/useLiveBranchPr', () => ({
  useLiveBranchPr: ({ gitBranch }: { gitBranch: string | null }) => ({
    pr: { number: 536, state: 'open', isDraft: true, baseRef: 'master', headRef: gitBranch, url: 'https://github.com/acme/app/pull/536' },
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

const updateTodo = vi.fn(async () => undefined);

function setup(status: string) {
  const todo = { id: 't1', title: 'A', channelId: 'c1', status, assignedAgentId: 'a1', jobId: 'job_1', isArchived: false } as unknown as Todo;
  useTodoStore.setState({
    todos: new Map([['t1', todo]]),
    viewTaskRequest: null,
    fetchTodos: vi.fn().mockResolvedValue(undefined),
    updateTodo,
  } as any);
  useConnectionStore.setState({ serverId: 'srv1' } as any);
  useChannelStore.setState({ channels: new Map([['c1', { id: 'c1', projectId: 'p1' }]]) } as any);
  useProjectStore.setState({ projects: new Map([['p1', { id: 'p1', startingFolder: '/repo' }]]) } as any);
  useAgentEntityStore.setState({ entities: new Map([['a1', { id: 'a1', name: 'Coder', projectId: 'p1' }]]) } as any);
  useJobStore.setState({
    createJob: vi.fn(),
    deleteJob: vi.fn(),
    jobs: new Map([['job_1', { id: 'job_1', projectId: 'p1', gitBranch: 'ticket-e0000012' }]]),
  } as any);
  return render(
    <MemoryRouter>
      <ViewTaskModal todoId="t1" isAdmin onClose={vi.fn()} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  updateTodo.mockClear();
  (globalThis as any).window.server = {
    cloud: { getServerMembers: vi.fn().mockResolvedValue({ success: true, members: [] }) },
    todos: { getActivity: vi.fn().mockResolvedValue([]), listComments: vi.fn().mockResolvedValue([]) },
    toProxyUrl: (url: string) => url,
  };
});
afterEach(() => {
  cleanup();
  delete (globalThis as any).window.server;
});

const markReadyBtn = () => screen.queryByRole('button', { name: /Mark ready/i });

describe('task panel — "Mark ready" on a draft pull request', () => {
  it('offers it for a task that is already done and re-asserts done on click', async () => {
    setup('done');
    expect(markReadyBtn()).not.toBeNull();
    fireEvent.click(markReadyBtn()!);
    await waitFor(() => expect(updateTodo).toHaveBeenCalledWith('t1', { status: 'done' }));
  });

  it('explains the draft honestly for a done task instead of "isn’t marked done yet"', () => {
    setup('done');
    // The locked Merge control's explanation is an InstantTooltip on hover.
    const mergeBtn = screen.getAllByRole('button').find((b) => b.textContent?.trim() === 'Merge')!;
    fireEvent.mouseEnter(mergeBtn.closest('span')!);
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip.textContent).toBe(DRAFT_PR_MERGE_DISABLED_REASON_TASK_DONE);
    expect(tooltip.textContent).not.toContain('isn’t marked done yet');
  });

  it('does not offer it for a cancelled task', () => {
    setup('cancelled');
    expect(markReadyBtn()).toBeNull();
  });
});
