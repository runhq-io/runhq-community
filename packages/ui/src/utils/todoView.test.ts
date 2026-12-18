import { describe, it, expect } from 'vitest';
import {
  sortTodos, applyStatusFilter, parseSortPref, parseFilterPref, parseCreatorPref,
  getSortPrefKey, getFilterPrefKey, getCreatorPrefKey,
  countCommentEntries, formatCommentCount, TODO_STATUSES, TODO_STATUS_LABELS,
} from './todoView';

type T = Parameters<typeof sortTodos>[0][number];
const mk = (over: Partial<T>): T => ({
  createdAt: 0, updatedAt: 0, upvotes: 0, sortOrder: 0, isPinned: false, ...over,
} as T);

describe('sortTodos', () => {
  it('pins first, then applies the mode', () => {
    const a = mk({ createdAt: 1, sortOrder: 2 });
    const b = mk({ createdAt: 2, sortOrder: 1 });
    const p = mk({ createdAt: 0, isPinned: true });
    expect(sortTodos([a, b, p], 'created')).toEqual([p, b, a]);
    expect(sortTodos([a, b, p], 'manual')).toEqual([p, b, a]);
    expect(sortTodos([mk({ upvotes: 1 }), mk({ upvotes: 5 })], 'votes')[0].upvotes).toBe(5);
  });
});

describe('applyStatusFilter', () => {
  const rows = [
    { status: 'pending', isArchived: false, isDeleted: false },
    { status: 'done', isArchived: false, isDeleted: false },
    { status: 'in_progress', isArchived: true, isDeleted: false },
  ] as any[];
  it('in_review is done/reviewed on a branch — a done ticket with none is finished, not waiting', () => {
    const withBranch = [
      ...rows,
      { id: 'r', status: 'reviewed', isArchived: false, isDeleted: false, gitBranch: 'ticket-r' },
      { id: 'd', status: 'done', isArchived: false, isDeleted: false, gitBranch: 'ticket-d' },
      { id: 'a', status: 'done', isArchived: true, isDeleted: false, gitBranch: 'ticket-a' },
      { id: 'x', status: 'done', isArchived: false, isDeleted: true, gitBranch: 'ticket-x' },
    ] as any[];
    expect(applyStatusFilter(withBranch, 'in_review').map(r => r.id)).toEqual(['r', 'd']);
  });
  it('not_done excludes terminal + archived', () => {
    expect(applyStatusFilter(rows, 'not_done').map(r => r.status)).toEqual(['pending']);
  });
  it('archived returns only archived', () => {
    expect(applyStatusFilter(rows, 'archived').map(r => r.status)).toEqual(['in_progress']);
  });
  it('specific status excludes archived/deleted', () => {
    expect(applyStatusFilter(rows, 'done').map(r => r.status)).toEqual(['done']);
  });
  it('all excludes archived + deleted', () => {
    expect(applyStatusFilter(rows, 'all').map(r => r.status)).toEqual(['pending', 'done']);
  });
});

describe('prefs parsing', () => {
  it('parseSortPref maps legacy newest→created and validates', () => {
    expect(parseSortPref('newest')).toBe('created');
    expect(parseSortPref('votes')).toBe('votes');
    expect(parseSortPref('garbage')).toBe('created');
    expect(parseSortPref(null)).toBe('created');
  });
  it('parseFilterPref validates with not_done default', () => {
    expect(parseFilterPref('done')).toBe('done');
    expect(parseFilterPref('garbage')).toBe('not_done');
  });
  it('parseCreatorPref returns all for null and the value otherwise', () => {
    expect(parseCreatorPref(null)).toBe('all');
    expect(parseCreatorPref('u9')).toBe('u9');
  });
  it('key builders are stable + namespaced', () => {
    expect(getSortPrefKey('u1', 'c1')).toBe('runhq:todoSort:u1:c1');
    expect(getFilterPrefKey('u1', 'c1')).toBe('runhq:todoFilter:u1:c1');
    expect(getCreatorPrefKey('u1', 'c1')).toBe('runhq:todoCreator:u1:c1');
  });
});

describe('comment helpers', () => {
  it('counts comment-typed entries safely', () => {
    expect(countCommentEntries([{ type: 'comment' }, { type: 'status_change' }])).toBe(1);
    expect(countCommentEntries(undefined)).toBe(0);
  });
  it('formats count label', () => {
    expect(formatCommentCount(0)).toBeNull();
    expect(formatCommentCount(1)).toBe('1 comment');
    expect(formatCommentCount(3)).toBe('3 comments');
  });
  it('exposes 8 statuses with labels', () => {
    expect(TODO_STATUSES).toHaveLength(8);
    expect(TODO_STATUS_LABELS.in_progress).toBe('In Progress');
    expect(TODO_STATUS_LABELS.reviewed).toBe('Reviewed');
    expect(TODO_STATUS_LABELS.merged).toBe('Merged');
  });
});
