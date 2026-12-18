// @vitest-environment jsdom
/**
 * The reported bug was visual: the task modal opened from the Deploy tab's
 * "Ticket created" button had no "Assign Agent" option (now "Start job":
 * agents are built in and nobody chooses one, 80b3207da). ViewTaskModal.test.tsx
 * stubs TodoDetailPanel, so it proves the modal *passes* `onAssign` but not that
 * the button actually renders — and the button is what the user was missing.
 *
 * This test renders the REAL TodoDetailPanel inside ViewTaskModal and asserts the
 * affordance is on screen for an admin viewing an unassigned ticket, which is
 * exactly the state a freshly-filed "fix failing tests" ticket is in.
 */
import { it, expect, beforeEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { Todo } from '@runhq/server-protocol';
import {
  useTodoStore,
  useConnectionStore,
  useProjectStore,
  useAgentEntityStore,
  useJobStore,
} from '@runhq/ui';
import { ViewTaskModal } from './ViewTaskModal';

// The panel reaches for GitHub/PR state over the wire; none of it gates the
// assign button, so keep the network out of the test.
vi.mock('../hooks/useProjectGithub', () => ({ useProjectGithub: () => ({ repo: null, loading: false }) }));
vi.mock('../hooks/useProjectGithubLinked', () => ({ useProjectGithubLinked: () => ({ linked: false, loading: false }) }));
vi.mock('../hooks/useLiveBranchPr', () => ({ useLiveBranchPr: () => ({ pr: null, loading: false }) }));
vi.mock('../hooks/usePrAudit', () => ({ usePrAudit: () => ({ audit: null, loading: false }) }));

const todo = {
  id: 't1',
  title: 'Fix failing tests blocking deploy to beta',
  channelId: 'c1',
  projectId: 'p1',
  status: 'pending',        // freshly filed
  assignedAgentId: null,    // and unassigned — the state with no assign affordance
  isArchived: false,
} as unknown as Todo;

beforeEach(() => {
  (globalThis as any).window.server = {
    cloud: { getServerMembers: vi.fn().mockResolvedValue({ success: true, members: [] }) },
    todos: {
      getActivity: vi.fn().mockResolvedValue({ success: true, activity: [] }),
      listComments: vi.fn().mockResolvedValue({ success: true, comments: [] }),
    },
  };
  useTodoStore.setState({
    todos: new Map([['t1', todo]]),
    viewTaskRequest: null,
    fetchTodos: vi.fn().mockResolvedValue(undefined),
  } as any);
  useConnectionStore.setState({ serverId: 'srv1' } as any);
  useProjectStore.setState({ projects: new Map([['p1', { id: 'p1', startingFolder: '/repo' }]]) } as any);
  useAgentEntityStore.setState({ entities: new Map([['a1', { id: 'a1', name: 'Coder', projectId: 'p1' }]]) } as any);
  useJobStore.setState({ createJob: vi.fn(), deleteJob: vi.fn(), jobs: new Map() } as any);
});

it('renders the real Start job button for an admin on an unassigned ticket', () => {
  render(
    <MemoryRouter>
      <ViewTaskModal todoId="t1" isAdmin onClose={vi.fn()} />
    </MemoryRouter>,
  );
  expect(screen.getByRole('button', { name: /^start job$/i })).toBeTruthy();
});
