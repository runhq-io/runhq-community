// @vitest-environment jsdom
/**
 * A job with no agent run (Pending, or a task row in Archived) has a right-click
 * menu like every other row. The report: "I can't even delete these or
 * right-click on these" — TaskRow had no context menu at all.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Todo } from '@runhq/server-protocol';
import { resetTodoCommentCounts, useAuthStore, useChannelStore, useConnectionStore, useJobStore, useTodoStore } from '@runhq/ui';
import { JobsSidebar } from './JobsSidebar';

const task = (over: Partial<Todo>): Todo => ({
  id: 't1', projectId: 'p1', channelId: 'c1', title: 'A ticket', status: 'pending', upvotes: 0, createdAt: 1, updatedAt: 1,
  isArchived: false, isDeleted: false, jobId: null, createdBy: 'someone-else', ...over,
} as unknown as Todo);

let serverDelete: ReturnType<typeof vi.fn>;
let serverUpdate: ReturnType<typeof vi.fn>;

const seed = (tasks: Todo[]) => {
  useJobStore.setState({ jobs: new Map(), selectedJobId: null, loadArchivedJobs: vi.fn(async () => {}) } as never);
  useTodoStore.setState({ todos: new Map(tasks.map((t) => [t.id, t])), fetchSettledPage: vi.fn(async () => ({ total: 0 })) } as never);
};
const as = (rights: { admin?: boolean; manageTodos?: boolean }) => {
  useConnectionStore.setState({
    isOwner: false,
    myPermissions: { administrator: !!rights.admin, manage_todos: !!rights.manageTodos },
  } as never);
};
const pendingRow = async (title: string) => {
  fireEvent.click(screen.getByRole('tab', { name: /^pending/i }));
  const list = await screen.findByTestId('jobs-not-started');
  return within(list).getByText(title).closest('a')!;
};

beforeEach(() => {
  localStorage.clear();
  resetTodoCommentCounts();
  useChannelStore.setState({ channels: new Map() });
  useAuthStore.setState({ user: { id: 'me', name: 'Me' } } as never);
  serverDelete = vi.fn(async () => true);
  serverUpdate = vi.fn(async (id: string, patch: Partial<Todo>) => ({ ...useTodoStore.getState().todos.get(id)!, ...patch }));
  (window as unknown as { server: unknown }).server = {
    todos: { listActivityBatch: vi.fn(async () => ({})), delete: serverDelete, update: serverUpdate },
  };
});
afterEach(cleanup);

describe('JobsSidebar — a pending job\'s right-click menu', () => {
  it('offers Delete to an admin, confirms, and removes the row', async () => {
    as({ admin: true });
    seed([task({ title: 'Delete me' })]);
    render(<JobsSidebar projectId="p1" onSelectJob={vi.fn()} />);
    const row = await pendingRow('Delete me');

    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
    act(() => { row.dispatchEvent(event); });
    expect(event.defaultPrevented, 'the browser menu gives way to ours').toBe(true);
    const menu = screen.getByRole('menu');
    expect(within(menu).getByText('Archive')).toBeTruthy();

    fireEvent.click(within(menu).getByText('Delete'));
    const dialog = screen.getByRole('dialog');
    await act(async () => { fireEvent.click(within(dialog).getByText('Confirm')); });

    expect(serverDelete).toHaveBeenCalledWith('t1');
    expect(screen.queryByText('Delete me')).toBeNull();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('archives from the menu', async () => {
    as({ admin: true });
    seed([task({ title: 'Archive me' })]);
    render(<JobsSidebar projectId="p1" onSelectJob={vi.fn()} />);
    fireEvent.contextMenu(await pendingRow('Archive me'));
    await act(async () => { fireEvent.click(within(screen.getByRole('menu')).getByText('Archive')); });
    expect(serverUpdate).toHaveBeenCalledWith('t1', { isArchived: true });
  });

  it('lets the task\'s creator delete it without admin, but not archive it', async () => {
    as({});
    seed([task({ title: 'Mine', createdBy: 'me' })]);
    render(<JobsSidebar projectId="p1" onSelectJob={vi.fn()} />);
    fireEvent.contextMenu(await pendingRow('Mine'));
    const menu = screen.getByRole('menu');
    expect(within(menu).getByText('Delete')).toBeTruthy();
    expect(within(menu).queryByText('Archive')).toBeNull();
  });

  it('leaves the right-click alone when the viewer may do nothing to the task', async () => {
    as({});
    seed([task({ title: 'Not mine' })]);
    render(<JobsSidebar projectId="p1" onSelectJob={vi.fn()} />);
    const row = await pendingRow('Not mine');
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    act(() => { row.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(false);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('says so when the server refuses the delete, and keeps the row', async () => {
    as({ manageTodos: true });
    serverDelete.mockResolvedValue(false);
    seed([task({ title: 'Refused' })]);
    render(<JobsSidebar projectId="p1" onSelectJob={vi.fn()} />);
    fireEvent.contextMenu(await pendingRow('Refused'));
    fireEvent.click(within(screen.getByRole('menu')).getByText('Delete'));
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByText('Confirm')); });
    expect(serverDelete).toHaveBeenCalled();
    expect(screen.getByText('Refused')).toBeTruthy();
  });
});
