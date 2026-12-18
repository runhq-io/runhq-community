import { describe, it, expect } from 'vitest';
import type { JobStatus, TodoStatus } from './index';
import {
  countProjectFigures, isJobActive, isTodoAwaitingHuman, type CountableJob, type CountableTodo,
} from './projectFigures';

function todo(
  status: TodoStatus,
  extra: Partial<Pick<CountableTodo, 'isArchived' | 'isDeleted' | 'gitBranch'>> = {},
): CountableTodo {
  return { status, gitBranch: null, ...extra };
}
function job(status: JobStatus): CountableJob {
  return { status };
}

describe('isTodoAwaitingHuman', () => {
  it('is done/reviewed WITH a branch to review and merge', () => {
    expect(isTodoAwaitingHuman(todo('done', { gitBranch: 'ticket-1' }))).toBe(true);
    expect(isTodoAwaitingHuman(todo('reviewed', { gitBranch: 'ticket-1' }))).toBe(true);
  });
  it('is not a done ticket without a branch — nothing is waiting on anyone', () => {
    expect(isTodoAwaitingHuman(todo('done'))).toBe(false);
    expect(isTodoAwaitingHuman(todo('done', { gitBranch: '' }))).toBe(false);
  });
  it('is not an archived done ticket even with a branch', () => {
    expect(isTodoAwaitingHuman(todo('done', { gitBranch: 'ticket-1', isArchived: true }))).toBe(false);
  });
  it('is not any other status', () => {
    for (const s of ['pending', 'planned', 'in_progress', 'merged', 'deployed:prod', 'cancelled'] as const) {
      expect(isTodoAwaitingHuman(todo(s, { gitBranch: 'ticket-1' }))).toBe(false);
    }
  });
});

describe('isJobActive', () => {
  it('is everything but completed and closing', () => {
    expect(isJobActive('idle')).toBe(true);
    expect(isJobActive('working')).toBe(true);
    expect(isJobActive('running')).toBe(true);
    expect(isJobActive('queued')).toBe(true);
    expect(isJobActive('needs_help')).toBe(true);
    expect(isJobActive('closing')).toBe(false);
    expect(isJobActive('completed')).toBe(false);
  });
});

describe('countProjectFigures', () => {
  it('returns zeros for nothing', () => {
    expect(countProjectFigures([], [])).toEqual({
      todoOpen: 0, todoTotal: 0, inReview: 0, jobsActive: 0, jobsNeedHelp: 0,
    });
  });

  it('counts open = not terminal; merged is still open, deployed/cancelled are closed', () => {
    const f = countProjectFigures([
      todo('pending'), todo('in_progress'), todo('done'), todo('merged'),
      todo('deployed:prod'), todo('cancelled'),
    ], []);
    expect(f.todoTotal).toBe(6);
    expect(f.todoOpen).toBe(4);
  });

  it('counts inReview with the awaiting-human rule: a done/reviewed ticket with a branch', () => {
    const f = countProjectFigures([
      todo('done', { gitBranch: 'ticket-a' }),
      todo('reviewed', { gitBranch: 'ticket-b' }),
      todo('done'),                                   // no branch — finished, not waiting
      todo('merged', { gitBranch: 'ticket-c' }),      // past review
    ], []);
    expect(f.inReview).toBe(2);
    expect(f.todoTotal).toBe(4);
  });

  it('excludes archived and deleted todos from every todo figure', () => {
    const f = countProjectFigures([
      todo('done', { gitBranch: 'ticket-a', isArchived: true }),
      todo('pending', { isDeleted: true }),
      todo('done', { gitBranch: 'ticket-b', isDeleted: true }),
      todo('pending'),
    ], []);
    expect(f).toMatchObject({ todoTotal: 1, todoOpen: 1, inReview: 0 });
  });

  it('counts a needs_help job as active AND needing help', () => {
    const f = countProjectFigures([], [
      job('working'), job('needs_help'), job('queued'), job('completed'), job('closing'),
    ]);
    expect(f.jobsActive).toBe(3);
    expect(f.jobsNeedHelp).toBe(1);
  });
});
