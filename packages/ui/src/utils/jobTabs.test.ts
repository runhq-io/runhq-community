import { describe, expect, it } from 'vitest';
import { archivedTabRows, notStartedTasks, taskJobTab } from './jobTabs';

const task = (over: Record<string, unknown> = {}) => ({
  id: 't1', status: 'pending', isArchived: false, jobId: null, upvotes: 0, createdAt: 1, updatedAt: 1, ...over,
}) as any;
const job = (over: Record<string, unknown> = {}) => ({
  id: 'j1', todoId: null, archivedAt: 5, createdAt: 1, ...over,
}) as any;
const none = new Set<string>();

describe('taskJobTab', () => {
  it('is Started only while a live job stands for it', () => {
    expect(taskJobTab(task({ jobId: 'j1' }), new Set(['j1']))).toBe('started');
    expect(taskJobTab(task({ jobId: 'j1', status: 'done' }), new Set(['j1']))).toBe('started');
  });

  it('does not trust a job id no live job answers to', () => {
    expect(taskJobTab(task({ jobId: 'gone' }), none)).toBe('not_started');
    expect(taskJobTab(task({ jobId: 'gone', status: 'done' }), none)).toBe('archived');
  });

  it('keeps Not started to pending and planned', () => {
    expect(taskJobTab(task({ status: 'pending' }), none)).toBe('not_started');
    expect(taskJobTab(task({ status: 'planned' }), none)).toBe('not_started');
    for (const status of ['in_progress', 'done', 'reviewed', 'merged', 'deployed:env', 'cancelled']) {
      expect(taskJobTab(task({ status }), none)).toBe('archived');
    }
  });

  it('files an archived task under Archived whatever its status', () => {
    expect(taskJobTab(task({ isArchived: true }), none)).toBe('archived');
  });
});

describe('notStartedTasks', () => {
  it('sorts by votes, then newest, and leaves out everything else', () => {
    const rows = notStartedTasks([
      task({ id: 'old', createdAt: 1 }),
      task({ id: 'voted', upvotes: 9 }),
      task({ id: 'new', createdAt: 2 }),
      task({ id: 'done', status: 'done', upvotes: 99 }),
      task({ id: 'running', jobId: 'j1', upvotes: 99 }),
    ], new Set(['j1']));
    expect(rows.map((t) => t.id)).toEqual(['voted', 'new', 'old']);
  });
});

describe('archivedTabRows', () => {
  it('merges jobs and job-less tasks, newest first', () => {
    const rows = archivedTabRows(
      [job({ id: 'j1', archivedAt: 5 })],
      [task({ id: 't9', status: 'cancelled', updatedAt: 9 }), task({ id: 't2', status: 'done', updatedAt: 2 })],
      none,
    );
    expect(rows.map((r) => r.id)).toEqual(['t9', 'j1', 't2']);
  });

  it('shows one row for a finished task and its archived job', () => {
    const byTaskField = archivedTabRows([job()], [task({ status: 'done', jobId: 'j1' })], none);
    const byJobField = archivedTabRows([job({ todoId: 't1' })], [task({ status: 'done' })], none);
    expect(byTaskField.map((r) => r.kind)).toEqual(['job']);
    expect(byJobField.map((r) => r.kind)).toEqual(['job']);
  });

  it('leaves an archived job out when its task went back to waiting', () => {
    expect(archivedTabRows([job()], [task({ jobId: 'j1' })], none)).toEqual([]);
    expect(archivedTabRows([job({ todoId: 't1' })], [task()], none)).toEqual([]);
  });

  it('leaves out tasks a live job stands for', () => {
    expect(archivedTabRows([], [task({ status: 'done', jobId: 'live' })], new Set(['live']))).toEqual([]);
  });
});
