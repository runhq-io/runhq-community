// @vitest-environment jsdom
/**
 * A not-started job opens beside the list from the URL, and its agent starting
 * moves the view onto the job.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';
import type { Job, Todo } from '@runhq/server-protocol';
import { useChannelStore, useConnectionStore, useJobStore, useTodoStore } from '@runhq/ui';
import { JobsToolPane } from './JobsToolPane';

vi.mock('@/hooks/useIsMobile', () => ({ useIsMobile: () => false }));
vi.mock('../../components/JobView', () => ({ JobView: () => <div>job view</div> }));
vi.mock('../../components/TaskDetail', () => ({
  useTaskDetail: ({ todoId }: { todoId: string }) => ({ panel: <div>details of {todoId}</div>, overlays: null }),
}));

const JOBS = '/server/ws/project/p1/jobs';
const task = { id: 't1', projectId: 'p1', channelId: 'c', title: 'Waiting', status: 'pending', upvotes: 0, createdAt: 1, updatedAt: 1, jobId: null, isArchived: false, isDeleted: false } as unknown as Todo;

const Where = () => { const l = useLocation(); return <div data-testid="where">{l.pathname + l.search}</div>; };
const open = (url: string, onSelectJob = vi.fn()) => {
  render(
    <MemoryRouter initialEntries={[url]}>
      <JobsToolPane projectId="p1" job={null} isAdmin onSelectJob={onSelectJob} />
      <Where />
    </MemoryRouter>,
  );
  return onSelectJob;
};

beforeEach(() => {
  localStorage.clear();
  useConnectionStore.setState({ serverId: 'ws' } as never);
  useChannelStore.setState({ channels: new Map() });
  useJobStore.setState({ jobs: new Map(), selectedJobId: null } as never);
  useTodoStore.setState({ todos: new Map([['t1', task]]) } as never);
  (window as unknown as { server: unknown }).server = { todos: { listActivityBatch: async () => ({}) } };
});
afterEach(cleanup);

describe('JobsToolPane — a job not started yet', () => {
  it('opens from ?todo= on the Not started tab', () => {
    open(`${JOBS}?todo=t1`);
    expect(screen.getByText('details of t1')).toBeTruthy();
    expect(screen.getByRole('tab', { name: /^pending/i }).getAttribute('aria-selected')).toBe('true');
  });

  it('shows the empty state without one', () => {
    open(JOBS);
    expect(screen.getByText('Select a job')).toBeTruthy();
  });

  it('puts a clicked row in the URL', () => {
    open(JOBS);
    fireEvent.click(screen.getByRole('tab', { name: /^pending/i }));
    fireEvent.click(screen.getByText('Waiting'));
    expect(screen.getByTestId('where').textContent).toBe(`${JOBS}?todo=t1`);
    expect(screen.getByText('details of t1')).toBeTruthy();
  });

  it('moves to the job when its agent starts', () => {
    const onSelectJob = open(`${JOBS}?todo=t1`);
    act(() => {
      useJobStore.setState({ jobs: new Map([['j1', { id: 'j1', projectId: 'p1', status: 'working', sortOrder: 0, createdAt: 1 } as unknown as Job]]) } as never);
      useTodoStore.setState({ todos: new Map([['t1', { ...task, jobId: 'j1', status: 'in_progress' }]]) } as never);
    });
    expect(onSelectJob).toHaveBeenCalledWith('j1');
  });

  it('stays on the details when a link opens a job already running', () => {
    useJobStore.setState({ jobs: new Map([['j1', { id: 'j1', projectId: 'p1', status: 'working', sortOrder: 0, createdAt: 1 } as unknown as Job]]) } as never);
    useTodoStore.setState({ todos: new Map([['t1', { ...task, jobId: 'j1', status: 'in_progress' }]]) } as never);
    const onSelectJob = open(`${JOBS}?todo=t1`);
    expect(onSelectJob).not.toHaveBeenCalled();
    expect(screen.getByText('details of t1')).toBeTruthy();
  });
});
