import { describe, it, expect } from 'vitest';
import { countCommentEntries, formatCommentCount } from './TodoView.helpers';

describe('countCommentEntries', () => {
  it('returns 0 for undefined / null / non-arrays', () => {
    expect(countCommentEntries(undefined)).toBe(0);
    expect(countCommentEntries(null)).toBe(0);
    expect(countCommentEntries('x' as unknown)).toBe(0);
    expect(countCommentEntries({} as unknown)).toBe(0);
  });

  it('counts only entries with type === "comment"', () => {
    const entries = [
      { type: 'comment' },
      { type: 'status_change' },
      { type: 'comment' },
      { type: 'agent_assigned' },
      { type: 'comment' },
    ];
    expect(countCommentEntries(entries)).toBe(3);
  });

  it('ignores malformed entries', () => {
    const entries = [null, undefined, 'str', { type: 'comment' }, { notype: true }];
    expect(countCommentEntries(entries)).toBe(1);
  });
});

describe('formatCommentCount', () => {
  it('returns null for 0 or negative', () => {
    expect(formatCommentCount(0)).toBeNull();
    expect(formatCommentCount(-1)).toBeNull();
  });

  it('returns "1 comment" for 1', () => {
    expect(formatCommentCount(1)).toBe('1 comment');
  });

  it('returns "N comments" for >1', () => {
    expect(formatCommentCount(2)).toBe('2 comments');
    expect(formatCommentCount(42)).toBe('42 comments');
  });
});
