// @vitest-environment jsdom
/**
 * ViewTaskModal opens a job's source task IN PLACE.
 *
 * Regression for the "View Task redirects to a void page" bug: the job's View
 * Task link used to navigate to the Todo tab (deselecting the job) just to
 * surface the task modal. ViewTaskModal is a page-level modal that renders the
 * requested task over the current view instead — no navigation. These tests
 * pin that it (a) renders the requested todo's detail, (b) renders nothing when
 * the todo is unknown, and (c) routes close back through the caller.
 */
import { it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { Todo } from '@runhq/server-protocol';
import { useTodoStore, useConnectionStore, useProjectStore, useJobStore } from '@runhq/ui';
import { ViewTaskModal } from './ViewTaskModal';

// TodoDetailPanel pulls in the whole task detail surface (comments, PR audits,
// GitHub hooks). Stub it to a probe that surfaces the props ViewTaskModal wires.
vi.mock('./TodoDetailPanel', () => ({
  TodoDetailPanel: ({ todo, onClose, onAssign }: { todo: Todo; onClose: () => void; onAssign?: (id: string) => void }) => (
    <div>
      <span>panel:{todo.title}</span>
      <button onClick={onClose}>close-panel</button>
      {onAssign && <button onClick={() => onAssign(todo.id)}>start-job</button>}
    </div>
  ),
}));

// useServerHomeNav needs a Router; ViewTaskModal only calls onOpenJobById.
vi.mock('../pages/useServerHomeNav', () => ({
  useServerHomeNav: () => ({ onOpenJobById: vi.fn() }),
}));

// The assign flow gates the worktree/GitHub affordances on the project's link
// state; neither is under test here.
vi.mock('../hooks/useProjectGithubLinked', () => ({
  useProjectGithubLinked: () => ({ linked: true, loading: false }),
}));

const todo = { id: 't1', title: 'Fix the widget', channelId: 'c1', projectId: 'p1' } as unknown as Todo;

let createJob: ReturnType<typeof vi.fn>;

beforeEach(() => {
  (globalThis as any).window.server = {
    cloud: { getServerMembers: vi.fn().mockResolvedValue({ success: true, members: [] }) },
  };
  createJob = vi.fn().mockResolvedValue('j1');
  useTodoStore.setState({
    todos: new Map([['t1', todo]]),
    viewTaskRequest: null,
    fetchTodos: vi.fn().mockResolvedValue(undefined),
  } as any);
  useConnectionStore.setState({ serverId: 'srv1' } as any);
  useProjectStore.setState({ projects: new Map([['p1', { id: 'p1', startingFolder: '/repo' }]]) } as any);
  useJobStore.setState({ createJob, deleteJob: vi.fn() } as any);
});

it('renders the requested task detail in place', () => {
  render(<ViewTaskModal todoId="t1" isAdmin={false} onClose={vi.fn()} />);
  expect(screen.getByText('panel:Fix the widget')).toBeTruthy();
});

it('renders nothing when the todo is unknown', () => {
  const { container } = render(<ViewTaskModal todoId="missing" isAdmin={false} onClose={vi.fn()} />);
  expect(container.textContent).toBe('');
});

it('routes the panel close through onClose', () => {
  const onClose = vi.fn();
  render(<ViewTaskModal todoId="t1" isAdmin={false} onClose={onClose} />);
  fireEvent.click(screen.getByText('close-panel'));
  expect(onClose).toHaveBeenCalledTimes(1);
});

/**
 * Regression: the deploy tab's "Ticket created" button opens an UNASSIGNED
 * ticket through this modal, but the modal was built for JobView's link, which
 * only ever opened already-assigned tasks — so it never wired `onAssign` and
 * the task opened with no way to start a job on it. An admin must get the same
 * Start job affordance here as in the Todo tab.
 */
it('offers an admin the Start job affordance for an unassigned task', () => {
  render(<ViewTaskModal todoId="t1" isAdmin onClose={vi.fn()} />);
  expect(screen.getByText('start-job')).toBeTruthy();
});

it('Start job starts the job on the task with no agent chosen, and closes', async () => {
  const onClose = vi.fn();
  render(<ViewTaskModal todoId="t1" isAdmin onClose={onClose} />);
  fireEvent.click(screen.getByText('start-job'));

  await waitFor(() => expect(createJob).toHaveBeenCalledTimes(1));
  const payload = createJob.mock.calls[0][0];
  expect(payload).toEqual({ todoId: 't1', projectId: 'p1', createBranch: true, command: undefined });
  // The server resolves every job to the workspace's job agent.
  expect(payload).not.toHaveProperty('agentId');
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('withholds Start job from non-admins', () => {
  render(<ViewTaskModal todoId="t1" isAdmin={false} onClose={vi.fn()} />);
  expect(screen.queryByText('start-job')).toBeNull();
});
