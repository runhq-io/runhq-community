import { describe, it, expect } from 'vitest';
import { isOpenTodo } from './todoCounts';

describe('isOpenTodo', () => {
  it('counts pending/planned/in_progress/done/reviewed/merged as open (in flight)', () => {
    for (const s of ['pending', 'planned', 'in_progress', 'done', 'reviewed', 'merged']) {
      expect(isOpenTodo({ status: s, isArchived: false } as any)).toBe(true);
    }
  });
  it('excludes terminal statuses (cancelled, any deployed)', () => {
    for (const s of ['cancelled', 'deployed', 'deployed:stg', 'deployed:prod']) {
      expect(isOpenTodo({ status: s, isArchived: false } as any)).toBe(false);
    }
  });
  it('excludes archived todos regardless of status', () => {
    expect(isOpenTodo({ status: 'pending', isArchived: true } as any)).toBe(false);
  });
});
