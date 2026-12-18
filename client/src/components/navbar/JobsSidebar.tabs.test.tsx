// @vitest-environment jsdom
/**
 * The Jobs tool's tabs: each piece of work is in exactly one, nothing is hidden
 * inside a fold, and the tab follows what you are sent to.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job, Todo } from '@runhq/server-protocol';
import { resetTodoCommentCounts, useChannelStore, useJobStore, useTodoStore } from '@runhq/ui';
import { JobsSidebar } from './JobsSidebar';

const job = (over: Partial<Job>): Job => ({
  id: 'j1', projectId: 'p1', status: 'idle', name: 'Live job', sortOrder: 0, createdAt: 1, updatedAt: 1, ...over,
} as unknown as Job);
const task = (over: Partial<Todo>): Todo => ({
  id: 't1', projectId: 'p1', channelId: 'c1', title: 'A ticket', status: 'pending', upvotes: 0, createdAt: 1, updatedAt: 1,
  isArchived: false, isDeleted: false, jobId: null, ...over,
} as unknown as Todo);

const seed = (jobs: Job[], tasks: Todo[]) => {
  useJobStore.setState({ jobs: new Map(jobs.map((j) => [j.id, j])), selectedJobId: null, loadArchivedJobs: vi.fn(async () => {}) } as never);
  useTodoStore.setState({ todos: new Map(tasks.map((t) => [t.id, t])), fetchSettledPage: vi.fn(async () => ({ total: 0 })) } as never);
};
const tab = (name: RegExp) => screen.getByRole('tab', { name });
/** Archived lives in the list's [⋯]. */
const openArchived = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Filter jobs' }));
  fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /archived/i }));
};
const archivedOn = () => screen.queryByRole('button', { name: 'Leave archived' }) !== null;

beforeEach(() => {
  localStorage.clear();
  resetTodoCommentCounts();
  useChannelStore.setState({ channels: new Map() });
  (window as unknown as { server: unknown }).server = { todos: { listActivityBatch: vi.fn(async () => ({ t1: [{ type: 'comment' }, { type: 'comment' }, { type: 'status' }] })) } };
});
afterEach(cleanup);

describe('JobsSidebar tabs', () => {
  it('opens on Started with two tabs and their counts; Archived is not a tab', () => {
    seed([job({})], [task({})]);
    render(<JobsSidebar projectId="p1" onSelectJob={vi.fn()} />);
    expect(tab(/^active/i).getAttribute('aria-selected')).toBe('true');
    expect(tab(/^active\s*1$/i)).toBeTruthy();
    expect(tab(/^pending\s*1$/i)).toBeTruthy();
    expect(screen.queryByRole('tab', { name: /archived/i })).toBeNull();
    expect(screen.getByText('Live job')).toBeTruthy();
    expect(screen.queryByText('A ticket')).toBeNull();
  });

  it('lists not-started jobs by votes and opens one through the host', async () => {
    seed([], [task({ id: 'a', title: 'Few', upvotes: 1 }), task({ id: 'b', title: 'Many', upvotes: 9 })]);
    const onSelectTask = vi.fn();
    render(<JobsSidebar projectId="p1" onSelectJob={vi.fn()} onSelectTask={onSelectTask} />);
    fireEvent.click(tab(/^pending/i));
    const list = await screen.findByTestId('jobs-not-started');
    const rows = within(list).getAllByRole('link');
    expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining('Many'), expect.stringContaining('Few')]);
    fireEvent.click(rows[0]!);
    expect(onSelectTask).toHaveBeenCalledWith('b');
  });

  it('shows votes and comments on a row, each only when there are any', async () => {
    seed([], [task({ upvotes: 12 })]);
    render(<JobsSidebar projectId="p1" onSelectJob={vi.fn()} />);
    await act(async () => { fireEvent.click(tab(/^pending/i)); });
    expect(await screen.findByTitle('12 votes')).toBeTruthy();
    expect(await screen.findByTitle('2 comments')).toBeTruthy();
  });

  it('remembers the tab per project', () => {
    seed([], []);
    const first = render(<JobsSidebar projectId="p1" onSelectJob={vi.fn()} />);
    fireEvent.click(tab(/^pending/i));
    first.unmount();
    render(<JobsSidebar projectId="p1" onSelectJob={vi.fn()} />);
    expect(tab(/^pending/i).getAttribute('aria-selected')).toBe('true');
    cleanup();
    render(<JobsSidebar projectId="p2" onSelectJob={vi.fn()} />);
    expect(tab(/^active/i).getAttribute('aria-selected')).toBe('true');
  });

  it('shows Archived from [⋯], named with its way out, and a tab leaves it', async () => {
    seed([job({ id: 'gone', name: 'Gone job', archivedAt: 5 })], []);
    render(<JobsSidebar projectId="p1" onSelectJob={vi.fn()} />);
    openArchived();
    await act(async () => {});
    expect(archivedOn()).toBe(true);
    expect(await screen.findByText('Gone job')).toBeTruthy();
    fireEvent.click(tab(/^active/i));
    expect(archivedOn()).toBe(false);
    expect(screen.queryByText('Gone job')).toBeNull();
  });

  it('moves to the tab of a job it is sent to, without rewriting the memory', () => {
    seed([job({ id: 'gone', name: 'Gone', archivedAt: 5 })], []);
    useJobStore.setState({ selectedJobId: 'gone' });
    render(<JobsSidebar projectId="p1" onSelectJob={vi.fn()} />);
    expect(archivedOn()).toBe(true);
    expect(tab(/^active/i).getAttribute('aria-selected')).toBe('false');
    expect(localStorage.getItem('runhq:jobs-tab:p1')).toBeNull();
  });

  it('stays where you were when the job you are on is ended and archived', async () => {
    seed([job({ id: 'live', name: 'Live' })], []);
    useJobStore.setState({ selectedJobId: 'live' });
    render(<JobsSidebar projectId="p1" onSelectJob={vi.fn()} />);
    expect(tab(/^active/i).getAttribute('aria-selected')).toBe('true');
    await act(async () => {
      const jobs = new Map(useJobStore.getState().jobs);
      jobs.set('live', job({ id: 'live', name: 'Live', status: 'completed', archivedAt: 9 } as Partial<Job>));
      useJobStore.setState({ jobs });
    });
    expect(archivedOn()).toBe(false);
    expect(tab(/^active/i).getAttribute('aria-selected')).toBe('true');
  });

  it('stays where you were when the task you are on loses its job', async () => {
    seed([job({ id: 'live', name: 'Live', todoId: 't1' } as Partial<Job>)], [task({ id: 't1', status: 'done', jobId: 'live' })]);
    render(<JobsSidebar projectId="p1" onSelectJob={vi.fn()} selectedTaskId="t1" />);
    expect(tab(/^active/i).getAttribute('aria-selected')).toBe('true');
    await act(async () => {
      useJobStore.setState({ jobs: new Map([['live', job({ id: 'live', name: 'Live', todoId: 't1', archivedAt: 9 } as Partial<Job>)]]) });
    });
    expect(archivedOn()).toBe(false);
    expect(tab(/^active/i).getAttribute('aria-selected')).toBe('true');
  });

  it('still follows a newly selected job to its tab', async () => {
    seed([job({ id: 'live', name: 'Live' }), job({ id: 'gone', name: 'Gone', archivedAt: 5 })], []);
    useJobStore.setState({ selectedJobId: 'live' });
    render(<JobsSidebar projectId="p1" onSelectJob={vi.fn()} />);
    expect(archivedOn()).toBe(false);
    await act(async () => { useJobStore.setState({ selectedJobId: 'gone' }); });
    expect(archivedOn()).toBe(true);
  });

  it('files a finished job with no run under Archived, and an open one never there', async () => {
    seed([], [task({ id: 'done', title: 'Finished', status: 'done' }), task({ id: 'open', title: 'Waiting' })]);
    render(<JobsSidebar projectId="p1" onSelectJob={vi.fn()} />);
    openArchived();
    await act(async () => {});
    const list = await screen.findByTestId('jobs-archived');
    expect(within(list).getByText('Finished')).toBeTruthy();
    expect(within(list).queryByText('Waiting')).toBeNull();
  });
});

