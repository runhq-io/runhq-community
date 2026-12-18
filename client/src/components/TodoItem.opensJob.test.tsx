// @vitest-environment jsdom
/**
 * A click on a task whose job can be opened opens the job — that is what a
 * task with a job is clicked for nearly every time — and the row's Ticket
 * button opens the task itself. A task without such a job opens as before.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { useJobStore } from '@runhq/ui';
import { TodoItem } from './TodoItem';
import { taskJobToOpen } from '../hooks/useTaskJobToOpen';

const todo: any = {
  id: 't1', channelId: 'c1', title: 'Fix login', status: 'in_progress', jobId: 'j1',
  upvotes: 0, isArchived: false, createdAt: Date.now(), updatedAt: Date.now(),
};
const noop = () => {};
const rowProps: any = {
  isAdmin: false, isOwner: false,
  stage: { stage: 'working', envId: null }, agent: 'working',
  onUpvote: noop, onAssign: noop, onDelete: noop, onArchive: noop,
};

function holdJob(job: Record<string, unknown> | null) {
  useJobStore.setState({ jobs: new Map(job ? [[job.id as string, job as any]] : []) });
}

beforeEach(() => holdJob(null));

describe('taskJobToOpen', () => {
  it('names the job when the task has one the member can open', () => {
    expect(taskJobToOpen({ jobId: 'j1' }, { id: 'j1', archivedAt: null })).toBe('j1');
  });
  it('names none for a task without a job, a job not held, or an archived job', () => {
    expect(taskJobToOpen({ jobId: null }, undefined)).toBeNull();
    expect(taskJobToOpen({ jobId: 'j1' }, undefined)).toBeNull();
    expect(taskJobToOpen({ jobId: 'j1' }, { id: 'j1', archivedAt: 123 })).toBeNull();
  });
});

describe('TodoItem opens on the job', () => {
  it('opens the job on a row click, and the task from the Ticket button', () => {
    holdJob({ id: 'j1', archivedAt: null, status: 'working' });
    const onClick = vi.fn();
    const onSelectJob = vi.fn();
    render(<TodoItem todo={todo} {...rowProps} onClick={onClick} onSelectJob={onSelectJob} />);

    fireEvent.click(screen.getByTestId('todo-row-open'));
    expect(onSelectJob).toHaveBeenCalledWith('j1');
    expect(onClick).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Open ticket' }));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onSelectJob).toHaveBeenCalledTimes(1);
  });

  it('opens the task when its job is not one the member holds', () => {
    const onClick = vi.fn();
    const onSelectJob = vi.fn();
    render(<TodoItem todo={todo} {...rowProps} onClick={onClick} onSelectJob={onSelectJob} />);

    expect(screen.queryByRole('button', { name: 'Open ticket' })).toBeNull();
    fireEvent.click(screen.getByTestId('todo-row-open'));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onSelectJob).not.toHaveBeenCalled();
  });

  it('opens the task when its job is archived', () => {
    holdJob({ id: 'j1', archivedAt: Date.now(), status: 'completed' });
    const onClick = vi.fn();
    const onSelectJob = vi.fn();
    render(<TodoItem todo={todo} {...rowProps} onClick={onClick} onSelectJob={onSelectJob} />);

    fireEvent.click(screen.getByTestId('todo-row-open'));
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onSelectJob).not.toHaveBeenCalled();
  });
});
